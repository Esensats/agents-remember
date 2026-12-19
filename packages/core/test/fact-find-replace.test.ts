import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  appendEntry,
  factTooLong,
  isPinned,
  parseEntries,
  readMemoryText,
  resolveStores,
  resolveUpdate,
  restoreEntry,
  updateMemo,
  writeNote,
  type FactEdit,
} from "../src/index.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-find-replace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores = resolveStores(join(root, "project"), join(root, "global"), ".pi");
  await mkdir(stores.local.dir, { recursive: true });
  return { root, stores, store: stores.local, global: stores.global };
}

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}

test("find/replace changes one span, keeps id/timestamp/pin, and recovery restores exact before", async (t) => {
  const { stores, store } = await fixture(t);
  const pinned = "<!-- 2026-12-11T19:32Z [037433a2] pin -->";
  const originalLine = "Host is git.seangles.top with port 22.\t  ";
  const otherMeta = "<!-- 2026-12-12T08:00Z [abcdef01] -->";
  const original = `${pinned}\n${originalLine}\n\n${otherMeta}\nAnother fact\n`;
  await put(store.memoryFile, original);

  const result = await updateMemo(store, "037433A2", { find: "git.seangles.top", replace: "git.example.test" });
  assert.equal(result.status, "updated");
  if (result.status !== "updated") return;
  assert.deepEqual(result.entry, { meta: pinned, line: "Host is git.example.test with port 22." });
  assert.equal(isPinned(result.entry), true);
  const records = parseEntries(await readMemoryText(store));
  assert.equal(records[0].meta, pinned);
  assert.match(records[0].meta!, /2026-12-11T19:32Z/);
  assert.match(records[0].meta!, /\[037433a2\]/);
  assert.equal(isPinned(records[0]), true);
  assert.equal(records[1].line, "Another fact");

  const recoveryBytes = await readFile(join(store.recoveryDir, `${result.recoveryId}.json`), "utf8");
  const record = JSON.parse(recoveryBytes);
  assert.equal(record.kind, "update");
  assert.equal(record.memoId, "037433a2");
  assert.equal(record.before, originalLine);
  assert.equal(record.after, "Host is git.example.test with port 22.");
  assert.equal(record.meta, pinned);

  const restored = await restoreEntry(stores, result.recoveryId, undefined, ["local"]);
  assert.equal(restored?.status, "restored");
  assert.equal(await readMemoryText(store), original);
  assert.deepEqual(await readdir(store.recoveryDir), [".gitignore"]);
});

test("find/replace matches literally, including regex characters and empty replace", async (t) => {
  const { store } = await fixture(t);
  const line = "Regex-ish a+b*c? [x] $1 (y) \\d and tail";
  await put(store.memoryFile, `<!-- 2026-01-01T00:00Z [1111aaaa] -->\n${line}\n`);

  const literal = await updateMemo(store, "1111aaaa", { find: "a+b*c? [x] $1", replace: "$& <literal>" });
  assert.equal(literal.status, "updated");
  if (literal.status === "updated") {
    assert.equal(literal.entry.line, "Regex-ish $& <literal> (y) \\d and tail");
  }
  assert.match(await readMemoryText(store), /Regex-ish \$& <literal> \(y\) \\d and tail/);

  const empty = await updateMemo(store, "1111aaaa", { find: "Regex-ish ", replace: "" });
  assert.equal(empty.status, "updated");
  if (empty.status === "updated") assert.equal(empty.entry.line, "$& <literal> (y) \\d and tail");

  const noOp = await updateMemo(store, "1111aaaa", { find: "tail", replace: "tail" });
  assert.equal(noOp.status, "unchanged");
});

test("zero and multiple matches refuse with clear messages and change nothing", async (t) => {
  const { store } = await fixture(t);
  const original = "<!-- 2026-01-01T00:00Z [2222bbbb] -->\nCache key includes cache directory and cache path.\n";
  await put(store.memoryFile, original);

  const missing = await updateMemo(store, "2222bbbb", { find: "missing", replace: "x" });
  assert.equal(missing.status, "error");
  if (missing.status === "error") {
    assert.match(missing.message, /No match/);
    assert.match(missing.message, /nothing changed/i);
  }
  assert.equal(await readMemoryText(store), original);
  assert.equal(existsSync(store.recoveryDir), false);

  const multiple = await updateMemo(store, "2222bbbb", { find: "cache", replace: "key" });
  assert.equal(multiple.status, "error");
  if (multiple.status === "error") {
    assert.match(multiple.message, /2 times/);
    assert.match(multiple.message, /context/i);
    assert.match(multiple.message, /nothing changed/i);
  }
  assert.equal(await readMemoryText(store), original);
  assert.equal(existsSync(store.recoveryDir), false);

  // Overlapping occurrences are still ambiguous.
  await put(store.memoryFile, "<!-- 2026-01-01T00:00Z [2222bbbb] -->\naaaa\n");
  const overlap = await updateMemo(store, "2222bbbb", { find: "aa", replace: "b" });
  assert.equal(overlap.status, "error");
  if (overlap.status === "error") assert.match(overlap.message, /3 times/);
});

test("empty replace refuses an empty fact; note reference and metadata comment results are refused", async (t) => {
  const { store } = await fixture(t);
  const original = "<!-- 2026-01-01T00:00Z [3333cccc] -->\nPlain fact\n";
  await put(store.memoryFile, original);
  for (const edit of [
    { find: "Plain fact", replace: "" },
    { find: "Plain fact", replace: "#note [[notes/fake.md]] Title" },
    { find: "Plain fact", replace: "<!-- 2026-01-01T00:00Z [4444dddd] -->" },
  ]) {
    const result = await updateMemo(store, "3333cccc", edit);
    assert.equal(result.status, "error", JSON.stringify(edit));
    if (result.status === "error") assert.ok(result.message.length > 0);
    assert.equal(await readMemoryText(store), original);
    assert.equal(existsSync(store.recoveryDir), false);
  }
});

test("newline in replace and invalid, mixed or incomplete arguments are refused", async (t) => {
  const { store } = await fixture(t);
  const original = "<!-- 2026-01-01T00:00Z [4444dddd] -->\nOne line\n";
  await put(store.memoryFile, original);

  for (const replace of ["two\nlines", "two\rlines"]) {
    const result = await updateMemo(store, "4444dddd", { find: "One", replace });
    assert.equal(result.status, "error");
    if (result.status === "error") assert.match(result.message, /single line|newline/i);
  }

  for (const args of [
    {},
    { find: "One" },
    { replace: "Two" },
    { content: "Two", find: "One" },
    { content: "Two", replace: "Two" },
    { content: "Two", find: "One", replace: "Two" },
  ]) {
    const resolved = resolveUpdate(args);
    assert.equal(resolved.status, "error", JSON.stringify(args));
    if (resolved.status === "error") assert.equal(resolved.message, "Give either content or both find and replace.");
  }

  for (const args of [
    { find: "", replace: "x" },
    { find: "One", replace: "two\nlines" },
  ]) {
    const resolved = resolveUpdate(args);
    assert.equal(resolved.status, "error", JSON.stringify(args));
  }
  assert.deepEqual(resolveUpdate({ find: "", replace: "" }), { status: "error", message: "find must not be empty." });
  assert.deepEqual(resolveUpdate({ find: "One", replace: "" }), { status: "ok", update: { find: "One", replace: "" } });

  for (const malformed of [{ find: "One" }, { content: "Two", find: "One", replace: "Two" }, { find: 1, replace: "x" }]) {
    const result = await updateMemo(store, "4444dddd", malformed as unknown as FactEdit);
    assert.equal(result.status, "error");
  }
  assert.equal(await readMemoryText(store), original);
  assert.equal(existsSync(store.recoveryDir), false);
});

test("find/replace refuses notes and keeps content updates for note bodies", async (t) => {
  const { store } = await fixture(t);
  const written = await writeNote(store, "Topic note", "Original body");
  const notePath = written.notePath!;
  const before = await readFile(notePath, "utf8");

  const refused = await updateMemo(store, written.id!, { find: "Original", replace: "Changed" });
  assert.equal(refused.status, "error");
  if (refused.status === "error") {
    assert.match(refused.message, /facts only/i);
    assert.match(refused.message, /content/i);
  }
  assert.equal(await readFile(notePath, "utf8"), before);

  const updated = await updateMemo(store, written.id!, "Changed body");
  assert.equal(updated.status, "updated");
  assert.match(await readFile(notePath, "utf8"), /Changed body/);
});

test("find/replace overflow uses the shared draft message and records no recovery", async (t) => {
  const { store } = await fixture(t);
  const line = `prefix ${"x".repeat(100)}`;
  await put(store.memoryFile, `<!-- 2026-01-01T00:00Z [5555eeee] -->\n${line}\n`);
  const replacement = "y".repeat(250);
  const expectedAfter = `${replacement} ${"x".repeat(100)}`;
  const result = await updateMemo(store, "5555eeee", { find: "prefix", replace: replacement });
  assert.equal(result.status, "error");
  if (result.status === "error") {
    assert.equal(result.message, factTooLong(expectedAfter));
    assert.match(result.message, /memory_store/);
  }
  assert.equal(parseEntries(await readMemoryText(store))[0].line, line);
  assert.equal(existsSync(store.recoveryDir), false);

  // The existing content path still works unchanged.
  const content = await updateMemo(store, "5555eeee", "Short content fact");
  assert.equal(content.status, "updated");
  if (content.status === "updated") assert.equal(content.entry.line, "Short content fact");
});

test("find/replace does not require an already-created recovery directory and no-op creates nothing", async (t) => {
  const { store } = await fixture(t);
  const appended = await appendEntry(store, "Keep this fact line");
  const id = appended.id!;
  await assert.rejects(lstat(store.recoveryDir), { code: "ENOENT" });
  const unchanged = await updateMemo(store, id, { find: "Keep", replace: "Keep" });
  assert.equal(unchanged.status, "unchanged");
  await assert.rejects(lstat(store.recoveryDir), { code: "ENOENT" });
});
