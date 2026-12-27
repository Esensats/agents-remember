import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { discoverNestedStores, formatNestedStores, invalidateNestedScan } from "../src/discover.ts";

async function root(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-remember-discover-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Create `<workspace>/.agents/memory/MEMORY.md` with `facts` fact lines. */
async function bank(workspace: string, facts: string[] = [], notes: string[] = []): Promise<void> {
  const memory = join(workspace, ".agents", "memory");
  await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "MEMORY.md"), facts.map((fact) => `${fact}\n`).join(""));
  await writeFile(join(memory, "remember.json"), JSON.stringify({ version: 1 }) + "\n");
  if (notes.length > 0) {
    await mkdir(join(memory, "notes"), { recursive: true });
    for (const [index, note] of notes.entries()) {
      await writeFile(join(memory, "notes", note), [
        "---",
        "description: \"Test note\"",
        `memory-id: "bbbb${String(index + 1).padStart(4, "0")}"`,
        "created-date: 2026-11-01T10:00Z",
        "last-modified-date: 2026-11-01T10:00Z",
        "---",
        "# note",
        "",
      ].join("\n"));
    }
  }
}

const scan = (at: string, options: { cacheTtlMs?: number; now?: () => number } = {}) =>
  discoverNestedStores(at, { dirName: ".agents", cacheTtlMs: 0, ...options });

test("discover: finds children and grandchildren with an initialized bank", async (t) => {
  const at = await root(t);
  await bank(join(at, "one"), ["fact one"]);
  await mkdir(join(at, "repos"), { recursive: true });
  await bank(join(at, "repos", "two"), ["a", "b"], ["2026-11-01-x.md"]);

  const found = await scan(at);
  assert.deepEqual(found.stores.map((store) => store.rel), ["one", "repos/two"]);
  assert.deepEqual(found.stores.map((store) => [store.facts, store.notes]), [[1, 0], [2, 1]]);
  assert.equal(found.truncated, false);
  assert.equal(found.visited, 3);
  assert.equal(found.stores[0].memoryFile, join(at, "one", ".agents", "memory", "MEMORY.md"));
});

test("discover: the session's own bank is not a result", async (t) => {
  const at = await root(t);
  await bank(at, ["own fact"]);
  await bank(join(at, "child"), ["child fact"]);
  const found = await scan(at);
  assert.deepEqual(found.stores.map((store) => store.rel), ["child"]);
});

test("discover: depth 1 does not see a grandchild, depth 2 does", async (t) => {
  const at = await root(t);
  await mkdir(join(at, "repos", "deep"), { recursive: true });
  await bank(join(at, "repos", "deep"), ["deep fact"]);
  assert.deepEqual((await discoverNestedStores(at, { dirName: ".agents", depth: 1, cacheTtlMs: 0 })).stores, []);
  assert.deepEqual((await discoverNestedStores(at, { dirName: ".agents", depth: 2, cacheTtlMs: 0 }))
    .stores.map((store) => store.rel), ["repos/deep"]);
});

test("discover: a bank is a leaf, so its own sub-banks are not separate results", async (t) => {
  const at = await root(t);
  await bank(join(at, "outer"), ["outer fact"]);
  await bank(join(at, "outer", "inner"), ["inner fact"]);
  assert.deepEqual((await scan(at)).stores.map((store) => store.rel), ["outer"]);
});

test("discover: skip list, dot directories, and a custom skip name", async (t) => {
  const at = await root(t);
  for (const name of ["node_modules", "dist", "vendor", ".hidden", "scratch"]) {
    await bank(join(at, name), ["hidden fact"]);
  }
  const found = await discoverNestedStores(at, { dirName: ".agents", skip: ["scratch"], cacheTtlMs: 0 });
  assert.deepEqual(found.stores, []);
});

test("discover: a child bank without a current version marker is not advertised", async (t) => {
  const at = await root(t);
  const unmarked = join(at, "unmarked", ".agents", "memory");
  await mkdir(unmarked, { recursive: true });
  await writeFile(join(unmarked, "MEMORY.md"), "<!-- 2026-10-18T16:10:33Z [aaaa1111] -->\nLegacy fact.\n");
  const future = join(at, "future", ".agents", "memory");
  await mkdir(future, { recursive: true });
  await writeFile(join(future, "MEMORY.md"), "<!-- 2026-10-18T16:10:33Z [bbbb2222] -->\nFuture fact.\n");
  await writeFile(join(future, "remember.json"), '{"version":2}\n');
  const malformed = join(at, "malformed", ".agents", "memory");
  await mkdir(malformed, { recursive: true });
  await writeFile(join(malformed, "MEMORY.md"), "<!-- 2026-10-18T16:10:33Z [cccc3333] -->\nMalformed marker fact.\n");
  await writeFile(join(malformed, "remember.json"), "not json\n");
  await bank(join(at, "valid"), ["Valid fact."]);

  const found = await scan(at);
  assert.deepEqual(found.stores.map((store) => store.rel), ["valid"]);
});

test("discover: a directory with content but no MEMORY.md is not a bank", async (t) => {
  const at = await root(t);
  await mkdir(join(at, "marked", ".agents", "memory"), { recursive: true });
  await writeFile(join(at, "marked", ".agents", "memory", "remember.json"), "{\"version\":1}\n");
  assert.deepEqual((await scan(at)).stores, []);
});

test("discover: initialized banks with no facts or notes are not advertised", async (t) => {
  const at = await root(t);
  await bank(join(at, "empty"));
  await bank(join(at, "notes-only"), [], ["2026-11-01-note.md"]);
  const found = await scan(at);
  assert.deepEqual(found.stores.map((store) => [store.rel, store.facts, store.notes]), [["notes-only", 0, 1]]);
});

test("discover: symlinked directories are neither followed nor probed", async (t) => {
  const at = await root(t);
  const outside = await root(t);
  await bank(outside, ["outside fact"]);
  await symlink(outside, join(at, "link"));
  await symlink(join(at, "loop"), join(at, "loop")).catch(() => undefined);
  const found = await scan(at);
  assert.deepEqual(found.stores, []);
});

test("discover: deterministic order and byte-stable multiset across calls", async (t) => {
  const at = await root(t);
  for (const name of ["zulu", "alpha", "mike"]) await bank(join(at, name), ["fact"]);
  const first = await scan(at);
  const second = await scan(at);
  assert.deepEqual(first.stores.map((store) => store.rel), ["alpha", "mike", "zulu"]);
  assert.deepEqual(second.stores, first.stores);
  assert.equal(second.visited, first.visited);
  assert.equal(second.truncated, first.truncated);
});

test("discover: maxStores and maxDirectories bound the walk and report truncation", async (t) => {
  const at = await root(t);
  for (const name of ["a", "b", "c"]) await bank(join(at, name), ["fact"]);
  const limited = await discoverNestedStores(at, { dirName: ".agents", maxStores: 2, cacheTtlMs: 0 });
  assert.equal(limited.stores.length, 2);
  assert.equal(limited.truncated, true);

  const narrow = await discoverNestedStores(at, { dirName: ".agents", maxDirectories: 1, cacheTtlMs: 0 });
  assert.equal(narrow.visited, 1);
  assert.equal(narrow.truncated, true);
});

test("discover: a reached time budget returns a partial scan, not an error", async (t) => {
  const at = await root(t);
  for (const name of ["a", "b", "c"]) await bank(join(at, name), ["fact"]);
  let clock = 0;
  const limited = await discoverNestedStores(at, {
    dirName: ".agents", budgetMs: 1, now: () => (clock += 10), cacheTtlMs: 0,
  });
  assert.equal(limited.truncated, true);
  assert.ok(limited.visited <= 3);
});

test("discover: an aborted signal stops the walk without throwing", async (t) => {
  const at = await root(t);
  for (const name of ["a", "b"]) await bank(join(at, name), ["fact"]);
  const controller = new AbortController();
  controller.abort();
  const found = await discoverNestedStores(at, { dirName: ".agents", signal: controller.signal, cacheTtlMs: 0 });
  assert.deepEqual(found.stores, []);
});

test("discover: a root that is missing or is a file gives an empty scan", async (t) => {
  const at = await root(t);
  assert.deepEqual((await scan(join(at, "missing"))).stores, []);
  await writeFile(join(at, "file"), "not a directory\n");
  assert.deepEqual((await scan(join(at, "file"))).stores, []);
});

test("discover: a large MEMORY.md is read up to the byte cap only", async (t) => {
  const at = await root(t);
  await bank(join(at, "big"), Array.from({ length: 5000 }, (_, index) => `fact ${index}`));
  const capped = await discoverNestedStores(at, { dirName: ".agents", maxMemoryBytes: 200, cacheTtlMs: 0 });
  assert.equal(capped.stores.length, 1);
  assert.ok(capped.stores[0].facts < 5000);
  const full = await discoverNestedStores(at, { dirName: ".agents", maxMemoryBytes: 1024 * 1024, cacheTtlMs: 0 });
  assert.equal(full.stores[0].facts, 5000);
});

test("discover: the cache serves the same result inside the TTL and rescans after it", async (t) => {
  const at = await root(t);
  await bank(join(at, "first"), ["first fact"]);
  let clock = 1_000;
  const options = { dirName: ".agents", cacheTtlMs: 30_000, now: () => clock };
  const before = await discoverNestedStores(at, options);
  assert.deepEqual(before.stores.map((store) => store.rel), ["first"]);

  await bank(join(at, "second"), ["second fact"]);
  clock += 10_000;
  const cached = await discoverNestedStores(at, options);
  assert.equal(cached, before, "one walk is shared inside the TTL");

  clock += 30_000;
  const rescanned = await discoverNestedStores(at, options);
  assert.deepEqual(rescanned.stores.map((store) => store.rel), ["first", "second"]);

  invalidateNestedScan(at);
  clock += 1;
  const afterInvalidation = await discoverNestedStores(at, options);
  assert.notEqual(afterInvalidation, rescanned);
});

test("discover: concurrent callers share one walk", async (t) => {
  const at = await root(t);
  await bank(join(at, "one"), ["one fact"]);
  const options = { dirName: ".agents", cacheTtlMs: 30_000 };
  const [a, b] = await Promise.all([
    discoverNestedStores(at, options),
    discoverNestedStores(at, options),
  ]);
  assert.equal(a, b);
});

test("discover: reading never creates a file", async (t) => {
  const at = await root(t);
  await bank(join(at, "one"), ["one fact"]);
  const before = await readdir(at, { recursive: true });
  await scan(at);
  assert.deepEqual(await readdir(at, { recursive: true }), before);
});

test("format: empty scan renders nothing", () => {
  assert.equal(formatNestedStores({ stores: [], visited: 3, truncated: false, ms: 1 }, { maxChars: 600 }), "");
});

test("format: one line per bank under a header that says when to read one", () => {
  const text = formatNestedStores({
    stores: [
      { root: "/w/repos/a", rel: "repos/a", memoryFile: "/w/repos/a/.agents/memory/MEMORY.md", facts: 52, notes: 23, bytes: 6825 },
      { root: "/w/repos/b", rel: "repos/b", memoryFile: "/w/repos/b/.agents/memory/MEMORY.md", facts: 1, notes: 0, bytes: 30 },
    ],
    visited: 18,
    truncated: false,
    ms: 3,
  }, { maxChars: 600 });
  assert.match(text, /^## Nested workspace memory/);
  // The header is an instruction, not a syntax note: it names the trigger and
  // the exact call. Every adapter registers the same tool names, so one example
  // serves all hosts.
  assert.match(text, /read its bank with memory_read\(\{root: "<path>"\}\)/);
  assert.match(text, /- repos\/a — 52 facts, 23 notes/);
  assert.match(text, /- repos\/b — 1 fact, 0 notes/);
  assert.doesNotMatch(text, /ms/);
});

test("format: whole lines only, and the omitted count is reported", () => {
  const stores = Array.from({ length: 8 }, (_, index) => ({
    root: `/w/repos/repository-${index}`,
    rel: `repos/repository-${index}`,
    memoryFile: `/w/repos/repository-${index}/.agents/memory/MEMORY.md`,
    facts: 3,
    notes: 1,
    bytes: 100,
  }));
  // The header is an instruction now, so a realistic budget is larger; what the
  // test guards is that a path is never cut in half and the rest is counted.
  const text = formatNestedStores({ stores, visited: 20, truncated: false, ms: 4 }, { maxChars: 420 });
  assert.ok(text.length <= 420);
  for (const line of text.split("\n").slice(2)) {
    assert.match(line, /^- /, "no line is cut in half");
  }
  assert.match(text, /\+[1-9]\d* more \(memory_status\)$/);
});

test("format: truncation is named, and an unusable budget renders nothing", () => {
  const stores = [{
    root: "/w/a", rel: "a", memoryFile: "/w/a/.agents/memory/MEMORY.md", facts: 2, notes: 0, bytes: 40,
  }];
  const text = formatNestedStores({ stores, visited: 5, truncated: true, ms: 50 }, { maxChars: 600 });
  assert.match(text, /\[scan incomplete\]/);
  assert.equal(formatNestedStores({ stores, visited: 5, truncated: false, ms: 1 }, { maxChars: 10 }), "");
});

test("format: maxStores limits the listed lines", () => {
  const stores = ["a", "b", "c"].map((rel) => ({
    root: `/w/${rel}`, rel, memoryFile: `/w/${rel}/.agents/memory/MEMORY.md`, facts: 1, notes: 0, bytes: 10,
  }));
  const text = formatNestedStores({ stores, visited: 3, truncated: false, ms: 1 }, { maxChars: 600, maxStores: 2 });
  assert.equal(text.split("\n").filter((line) => line.startsWith("- ")).length, 2);
});

test("discover: a linked .agents directory shares one physical bank with its target", async (t) => {
  const at = await root(t);
  await bank(join(at, "a"), ["linked fact"], ["2026-11-01-note.md"]);
  await bank(join(at, "b"), ["target fact"], ["2026-11-01-note.md"]);
  await rm(join(at, "a", ".agents"), { recursive: true, force: true });
  await symlink(join(at, "b", ".agents"), join(at, "a", ".agents"), "dir");
  const found = await scan(at);
  assert.equal(found.stores.length, 1, JSON.stringify(found.stores));
  assert.equal(found.stores[0].rel, "a");
  assert.equal(found.stores[0].memoryFile, join(at, "b", ".agents", "memory", "MEMORY.md"));
  assert.equal(found.stores[0].facts, 1);
  assert.equal(found.stores[0].notes, 1);
});


test("discover: notes match the catalogue: invalid markdown, directories and links are not counted", async (t) => {
  const at = await root(t);
  await bank(join(at, "child"), ["one fact"]);
  const memory = join(at, "child", ".agents", "memory");
  await mkdir(join(memory, "notes", "looks-like.md"), { recursive: true });
  await writeFile(join(memory, "notes", "oops.md"), "not frontmatter\n");
  await symlink(join(at, "outside.md"), join(memory, "notes", "linked.md"));

  const before = await scan(at);
  assert.equal(before.stores.length, 1);
  assert.deepEqual([before.stores[0].facts, before.stores[0].notes], [1, 0]);

  await writeFile(join(memory, "notes", "real.md"), [
    "---",
    "description: \"Real note\"",
    "memory-id: abcd1234",
    "created-date: 2026-11-01T10:00Z",
    "last-modified-date: 2026-11-01T10:00Z",
    "---",
    "Body.",
    "",
  ].join("\n"));
  const after = await scan(at);
  assert.deepEqual([after.stores[0].facts, after.stores[0].notes], [1, 1]);
});

test("discover: a notes-only bank without MEMORY.md is found and readable", async (t) => {
  const at = await root(t);
  const memory = join(at, "notes-only", ".agents", "memory");
  await mkdir(join(memory, "notes"), { recursive: true });
  await writeFile(join(memory, "remember.json"), JSON.stringify({ version: 1 }) + "\n");
  await writeFile(join(memory, "notes", "migrated.md"), [
    "---",
    "description: \"Migrated note\"",
    "memory-id: feedbeef",
    "created-date: 2026-11-01T10:00Z",
    "last-modified-date: 2026-11-01T10:00Z",
    "---",
    "Notes-only migration.",
    "",
  ].join("\n"));

  const found = await scan(at);
  assert.deepEqual(found.stores.map((store) => [store.rel, store.facts, store.notes, store.bytes]), [
    ["notes-only", 0, 1, 0],
  ]);
});

test("discover: marker whitespace padding does not hide a valid bank", async (t) => {
  const at = await root(t);
  await bank(join(at, "padded"), ["padded fact"]);
  const marker = join(at, "padded", ".agents", "memory", "remember.json");
  await writeFile(marker, `${" \n\t".repeat(4096)}${JSON.stringify({ version: 1 })}\n${" ".repeat(8192)}`);
  const found = await scan(at);
  assert.deepEqual(found.stores.map((store) => [store.rel, store.facts]), [["padded", 1]]);
});

test("discover: a capped MEMORY.md scan is marked truncated", async (t) => {
  const at = await root(t);
  await bank(join(at, "large"), Array.from({ length: 20 }, (_, index) => `fact ${index}`));
  const found = await discoverNestedStores(at, { dirName: ".agents", maxMemoryBytes: 20, cacheTtlMs: 0 });
  assert.equal(found.truncated, true);
  assert.equal(found.stores.length, 1);
  assert.ok(found.stores[0].facts < 20);
});

test("discover: skip options are part of the cache key and cancelled scans are not shared", async (t) => {
  const at = await root(t);
  await bank(join(at, "api"), ["api fact"]);
  await bank(join(at, "beta"), ["beta fact"]);
  const skipped = await discoverNestedStores(at, {
    dirName: ".agents", skip: ["api"], cacheTtlMs: 30_000,
  });
  assert.deepEqual(skipped.stores.map((store) => store.rel), ["beta"]);
  const full = await discoverNestedStores(at, { dirName: ".agents", cacheTtlMs: 30_000 });
  assert.deepEqual(full.stores.map((store) => store.rel), ["api", "beta"]);

  const controller = new AbortController();
  controller.abort();
  const aborted = await discoverNestedStores(at, {
    dirName: ".agents", signal: controller.signal, cacheTtlMs: 30_000,
  });
  assert.deepEqual(aborted.stores, []);
  const recovered = await discoverNestedStores(at, { dirName: ".agents", cacheTtlMs: 30_000 });
  assert.deepEqual(recovered.stores.map((store) => store.rel), ["api", "beta"]);
});

test("discover: partial scans are never cached", async (t) => {
  const at = await root(t);
  await bank(join(at, "a"));
  await bank(join(at, "b"));
  const options = { dirName: ".agents", maxDirectories: 1, cacheTtlMs: 30_000 };
  const first = await discoverNestedStores(at, options);
  assert.equal(first.truncated, true);
  const second = await discoverNestedStores(at, options);
  assert.notEqual(second, first, "a truncated scan is recomputed instead of shared from cache");
});


test("discover: an invalid note header makes the scan incomplete instead of a definitive zero", async (t) => {
  const at = await root(t);
  await bank(join(at, "indexed"), ["fact"]);
  const memory = join(at, "indexed", ".agents", "memory");
  await mkdir(join(memory, "notes"), { recursive: true });
  const validNote = [
    "---",
    "description: \"Valid note\"",
    "memory-id: abcdef01",
    "created-date: 2026-11-01T10:00Z",
    "last-modified-date: 2026-11-01T10:00Z",
    "---",
    "Body.",
    "",
  ].join("\n");
  const notePath = join(memory, "notes", "valid.md");
  await writeFile(notePath, validNote);
  const complete = await scan(at);
  assert.deepEqual([complete.stores[0].notes, complete.truncated], [1, false]);

  await writeFile(notePath, "---\nbroken\n---\n");
  const invalid = await scan(at);
  assert.deepEqual([invalid.stores[0].notes, invalid.truncated], [0, true]);

  const only = await root(t);
  const notesOnly = join(only, "only", ".agents", "memory");
  await mkdir(join(notesOnly, "notes"), { recursive: true });
  await writeFile(join(notesOnly, "remember.json"), JSON.stringify({ version: 1 }) + "\n");
  const onlyNote = join(notesOnly, "notes", "note.md");
  await writeFile(onlyNote, "not frontmatter\n");
  const missing = await scan(only);
  assert.deepEqual(missing.stores, []);
  assert.equal(missing.truncated, true);
  await writeFile(onlyNote, validNote);
  const restored = await scan(only);
  assert.deepEqual(restored.stores.map((store) => [store.rel, store.facts, store.notes]), [["only", 0, 1]]);
  assert.equal(restored.truncated, false);
});
