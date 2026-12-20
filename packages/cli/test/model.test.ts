import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CliError, createContext, globalCandidates, loadBodies, loadListing, readItem, readRecovery,
  runSearch, scopesFor, snapshotFor, summarize,
} from "../src/model.ts";
import { FACT_ONE, NOTE_ID, NOTE_REL, makeFixture, writeStore } from "./fixtures.ts";
import { createStyle, renderListing, renderShow, renderSummary, listingJson, showJson, snapshotJson, summaryJson } from "../src/render.ts";

test("single discovered global store is selected", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  assert.equal(ctx.globalLabel, "pi");
  assert.equal(ctx.global?.dir, fixture.global);
  assert.equal(ctx.ambiguousGlobal, false);
  assert.deepEqual(scopesFor(ctx, "both"), ["local", "global"]);
});

test("several global stores are ambiguous until --global-dir picks one", async () => {
  const fixture = await makeFixture();
  await writeStore(join(fixture.home, ".agents", "memory"), { notes: [] });
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  assert.equal(ctx.ambiguousGlobal, true);
  assert.equal(ctx.global, null);
  assert.deepEqual(scopesFor(ctx, "both"), ["local"]);
  assert.throws(() => scopesFor(ctx, "global"), /--global-dir/);

  const explicit = await createContext(
    fixture.root,
    { dirName: ".agents", globalDir: join(fixture.home, ".pi", "agent", "memory") },
    fixture.env, fixture.home,
  );
  assert.equal(explicit.globalLabel, "global");
  assert.equal(explicit.ambiguousGlobal, false);
  assert.equal(explicit.global?.dir, join(fixture.home, ".pi", "agent", "memory"));
});

test("a global candidate equal to the workspace store is not counted twice", async () => {
  const fixture = await makeFixture();
  // Root == home: ~/.agents/memory is the local store and also a candidate.
  await writeStore(join(fixture.home, ".agents", "memory"), {
    index: "<!-- 2026-10-20T17:06:03Z [aaaa1111] -->\nHome fact.\n", notes: [],
  });
  const ctx = await createContext(fixture.home, { dirName: ".agents" }, fixture.env, fixture.home);
  assert.ok(!ctx.candidates.some((candidate) => candidate.dir === ctx.local.dir));
  assert.equal(ctx.local.dir, join(fixture.home, ".agents", "memory"));
  assert.equal(ctx.globalLabel, "pi");
  const summary = await summarize(ctx, false);
  assert.equal(summary.local.facts, 1);
});

test("an explicit global store may not alias the workspace store", async () => {
  const fixture = await makeFixture();
  await assert.rejects(
    () => createContext(fixture.root, { dirName: ".agents", globalDir: fixture.local }, fixture.env, fixture.home),
    /must differ from the workspace store/,
  );
});

test("listing separates facts, notes and dangling references", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const listing = await loadListing(ctx, "local");
  assert.deepEqual(listing.facts.map((fact) => fact.id), ["4f4cadfe", "d786d59b"]);
  assert.equal(listing.facts[0].line, FACT_ONE);
  assert.equal(listing.notes.length, 1);
  assert.equal(listing.notes[0].id, NOTE_ID);
  assert.equal(listing.notes[0].rel, NOTE_REL);
  assert.deepEqual(listing.missing.map((item) => item.ref), ["notes/missing-note.md"]);
  assert.deepEqual(listing.missing[0].id, "deadbeef");
  assert.equal(listing.warnings.length, 0);
});

test("bodies are read only on request", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const listing = await loadListing(ctx, "local");
  const bodies = await loadBodies(listing);
  assert.match(bodies.get(`local:${NOTE_REL}`) ?? "", /## Layout/);
});

test("a store with content but no marker is reported, not listed", async () => {
  const fixture = await makeFixture();
  await rm(join(fixture.local, "remember.json"));
  await writeStore(fixture.local, { marker: false, notes: ["explorer.md"] });
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const listing = await loadListing(ctx, "local");
  assert.equal(listing.facts.length, 0);
  assert.ok(listing.warnings.some((warning) => /migration/.test(warning)));
  const summary = await summarize(ctx, false);
  assert.equal(summary.local.needsMigration, true);
});

test("show, search and recovery refuse unmarked and future stores; ls lists neither", async () => {
  const unmarkedFixture = await makeFixture();
  await rm(join(unmarkedFixture.local, "remember.json"));
  const unmarked = await createContext(unmarkedFixture.root, { dirName: ".agents" }, unmarkedFixture.env, unmarkedFixture.home);
  await assert.rejects(() => readItem(unmarked, "4f4cadfe", "local"), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.exitCode, 1);
    assert.match(error.message, /migrat/);
    return true;
  });
  await assert.rejects(() => runSearch(unmarked, "proxy", "local", 10), /migrat/);
  await assert.rejects(() => readRecovery(unmarked, "local"), /migrat/);
  const unmarkedListing = await loadListing(unmarked, "local");
  assert.equal(unmarkedListing.facts.length, 0);
  assert.ok(unmarkedListing.warnings.some((warning) => /migrat/.test(warning)));

  const futureFixture = await makeFixture();
  await writeFile(join(futureFixture.local, "remember.json"), '{"version":2}\n');
  const future = await createContext(futureFixture.root, { dirName: ".agents" }, futureFixture.env, futureFixture.home);
  await assert.rejects(() => readItem(future, "4f4cadfe", "local"), /version 2/);
  await assert.rejects(() => runSearch(future, "Future", "local", 10), /version 2/);
  await assert.rejects(() => readRecovery(future, "local"), /version 2/);
  const futureListing = await loadListing(future, "local");
  assert.equal(futureListing.facts.length, 0);
  assert.ok(futureListing.warnings.some((warning) => /version 2/.test(warning)));
});

test("recovery warns when several global stores exist instead of silently searching local only", async () => {
  const fixture = await makeFixture();
  const shared = join(fixture.home, ".agents", "memory");
  await writeStore(shared, {
    index: "<!-- 2026-10-19T01:16:00.343Z [60e142d9] -->\nShared global fact.\n",
    notes: [],
  });
  await writeFile(join(shared, "recovery", "abcdef12.json"), JSON.stringify({
    id: "abcdef12", scope: "global", timestamp: "2026-10-26T10:20Z", kind: "forget",
    entries: [{ line: "A global old fact" }], notes: [],
  }));
  await rm(join(fixture.local, "recovery"), { recursive: true, force: true });
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const result = await readRecovery(ctx, "both");
  assert.equal(result.records.length, 0);
  assert.ok(result.warnings.some((warning) => /several global stores/.test(warning)));
});

test("show resolves ids, note paths and reports misses with exit 1", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);

  const note = await readItem(ctx, NOTE_ID, "local");
  assert.equal(note.kind, "note");
  if (note.kind === "note") {
    assert.equal(note.rel, NOTE_REL);
    assert.match(note.body, /long-form knowledge/);
  }

  const fact = await readItem(ctx, "4f4cadfe", "local");
  assert.equal(fact.kind, "fact");
  if (fact.kind === "fact") assert.equal(fact.line, FACT_ONE);

  const byPath = await readItem(ctx, NOTE_REL, "local");
  assert.equal(byPath.kind, "note");
  if (byPath.kind === "note") assert.equal(byPath.id, NOTE_ID);

  await assert.rejects(() => readItem(ctx, "deadbeef", "local"), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.exitCode, 1);
    return true;
  });
});

test("search matches fact text and note bodies", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const result = await runSearch(ctx, "long-form", "local", 10);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].file, NOTE_REL);
  const proxy = await runSearch(ctx, "proxy", "local", 10);
  assert.ok(proxy.hits.some((hit) => hit.id === "4f4cadfe"));
  assert.equal((await runSearch(ctx, "nothing-matches-this", "local", 10)).hits.length, 0);
});

test("snapshot respects scopes, budgets and the optional wrapper", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);

  const both = await snapshotFor(ctx, ctx.global, "pi", false);
  assert.ok(both.chars > 0);
  assert.ok(both.globalChars > 0);
  assert.ok(both.localChars > 0);
  assert.ok(!both.text.includes("<remember>"));
  assert.match(both.text, /## Global memory/);
  assert.match(both.text, /## Project memory \(workspace\)/);

  const wrapped = await snapshotFor(ctx, ctx.global, "pi", true);
  assert.match(wrapped.text, /^<remember>/);

  const localOnly = await snapshotFor(ctx, null, "none", false);
  assert.equal(localOnly.globalChars, 0);
  assert.doesNotMatch(localOnly.text, /## Global memory/);
});

test("structured snapshot renders whole entries with pinned priority, section isolation and usage", async () => {
  const fixture = await makeFixture();
  await writeFile(join(fixture.local, "MEMORY.md"), [
    "<!-- 2026-11-01T10:00Z [aaaa0001] -->",
    "Oldest project fact.",
    "<!-- 2026-11-02T10:00Z [aaaa0002] pin -->",
    "Pinned project fact.",
    "<!-- 2026-11-03T10:00Z [aaaa0003] -->",
    "Newest project fact.",
    "",
  ].join("\n"));
  const newNote = "notes/2026-10-27-new-note.md";
  await writeFile(join(fixture.local, newNote), [
    "---",
    'description: "Newest project note"',
    'memory-id: "dddd0002"',
    'created-date: "2026-10-27T09:00Z"',
    'last-modified-date: "2026-10-27T09:00Z"',
    "---",
    "",
    "Body that stays on disk.",
    "",
  ].join("\n"));

  const env = {
    ...fixture.env,
    REMEMBER_INJECT_FACTS_ENTRIES_LOCAL: "2",
    REMEMBER_INJECT_NOTES_ENTRIES_LOCAL: "1",
    REMEMBER_INJECT_FACTS_CHARS_LOCAL: "10000",
  };
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, env, fixture.home);
  assert.equal(ctx.snapshotBudgets.local.facts.maxChars, 10000);
  assert.equal(ctx.snapshotBudgets.local.notes.maxChars, 3000, "unset section keeps the scope cap");
  assert.equal(ctx.snapshotBudgets.local.facts.maxEntries, 2);
  assert.equal(ctx.snapshotBudgets.local.notes.maxEntries, 1);

  const snapshot = await snapshotFor(ctx, ctx.global, "pi", false);
  assert.match(snapshot.text, /## Global memory/);
  assert.match(snapshot.text, /## Project memory \(workspace\)/);
  assert.match(snapshot.text, /### Facts/);
  assert.match(snapshot.text, /### Note titles/);
  assert.match(snapshot.text, /Global fact about the machine\./);
  const pinnedIndex = snapshot.text.indexOf("Pinned project fact.");
  const newestIndex = snapshot.text.indexOf("Newest project fact.");
  assert.ok(pinnedIndex >= 0 && newestIndex > pinnedIndex, "pinned fact comes first");
  assert.doesNotMatch(snapshot.text, /Oldest project fact\./);
  assert.doesNotMatch(snapshot.text, /aaaa0001/, "omitted metadata stays whole and absent");
  assert.match(snapshot.text, /\[1 older fact not shown: memory_read\(\{query\}\)\]/);
  assert.match(snapshot.text, /- \[dddd0002\] \[\[notes\/2026-10-27-new-note\.md\]\] Newest project note/);
  assert.doesNotMatch(snapshot.text, /Explorer design for the remember CLI/);
  assert.match(snapshot.text, /\[1 older note not shown: memory_read\(\{query\}\)\]/);
  assert.doesNotMatch(snapshot.text, /Body that stays on disk\./, "note bodies stay on disk");

  assert.equal(snapshot.usage.global.facts.shown, 1);
  assert.equal(snapshot.usage.global.facts.total, 1);
  assert.equal(snapshot.usage.local.facts.shown, 2);
  assert.equal(snapshot.usage.local.facts.total, 3);
  assert.equal(snapshot.usage.local.facts.omitted, 1);
  assert.equal(snapshot.usage.local.notes.shown, 1);
  assert.equal(snapshot.usage.local.notes.total, 2);
  assert.equal(snapshot.usage.local.notes.omitted, 1);
  assert.equal(snapshot.usage.truncated, true);
  assert.equal(snapshot.globalChars, snapshot.usage.global.facts.chars + snapshot.usage.global.notes.chars);
  assert.equal(snapshot.localChars, snapshot.usage.local.facts.chars + snapshot.usage.local.notes.chars);

  const json = snapshotJson(snapshot) as {
    text: string; chars: number; globalChars: number; globalBudget: number; nestedBudget: number;
    usage: typeof snapshot.usage; budgets: typeof snapshot.budgets;
  };
  assert.equal(json.text, snapshot.text);
  assert.equal(json.chars, snapshot.text.length);
  assert.equal(json.globalChars, snapshot.globalChars);
  assert.equal(json.globalBudget, 3000);
  assert.equal(json.nestedBudget, 600);
  assert.deepEqual(json.usage, snapshot.usage);
  assert.equal(json.budgets.local.facts.maxEntries, 2);
});

test("a tight section character budget drops whole entries without touching other sections", async () => {
  const fixture = await makeFixture();
  await writeFile(join(fixture.local, "MEMORY.md"), [
    "<!-- 2026-11-01T10:00Z [eeee0001] -->",
    "A long project fact whose entry cannot fit the tiny section budget.",
    "",
  ].join("\n"));
  const env = { ...fixture.env, REMEMBER_INJECT_FACTS_CHARS_LOCAL: "80" };
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, env, fixture.home);
  const snapshot = await snapshotFor(ctx, ctx.global, "pi", false);
  assert.match(snapshot.text, /\[1 older fact not shown: memory_read\(\{query\}\)\]/);
  assert.doesNotMatch(snapshot.text, /A long project fact/);
  assert.doesNotMatch(snapshot.text, /eeee0001/, "the fact comment is never cut in half");
  assert.match(snapshot.text, /Explorer design for the remember CLI/, "the note section keeps its own budget");
  assert.equal(snapshot.usage.local.facts.shown, 0);
  assert.equal(snapshot.usage.local.facts.total, 1);
  assert.equal(snapshot.usage.local.facts.omitted, 1);
  assert.ok(snapshot.usage.local.facts.chars <= 80);
  assert.equal(snapshot.usage.local.notes.shown, 1);
  assert.equal(snapshot.usage.truncated, true);
});

test("snapshot budget config rejects invalid, zero and sub-one values consistently", async () => {
  const fixture = await makeFixture();
  const env = {
    ...fixture.env,
    REMEMBER_INJECT_CHARS_GLOBAL: "0",
    REMEMBER_INJECT_CHARS_LOCAL: "-5",
    REMEMBER_INJECT_CHARS_NESTED: "0.5",
    REMEMBER_INJECT_FACTS_CHARS_LOCAL: "0",
    REMEMBER_INJECT_FACTS_ENTRIES_LOCAL: "0.5",
    REMEMBER_INJECT_NOTES_ENTRIES_LOCAL: "0",
    REMEMBER_INJECT_ENTRIES_NESTED: "0",
  };
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, env, fixture.home);
  assert.equal(ctx.snapshotBudgets.global.facts.maxChars, 3000);
  assert.equal(ctx.snapshotBudgets.global.notes.maxChars, 3000);
  assert.equal(ctx.snapshotBudgets.local.facts.maxChars, 3000);
  assert.equal(ctx.snapshotBudgets.local.notes.maxChars, 3000);
  assert.equal(ctx.snapshotBudgets.local.facts.maxEntries, 8);
  assert.equal(ctx.snapshotBudgets.local.notes.maxEntries, 8);
  assert.equal(ctx.snapshotBudgets.nested.maxChars, 600);
  assert.equal(ctx.snapshotBudgets.nested.maxEntries, 6);

  const floored = await createContext(fixture.root, { dirName: ".agents" }, {
    ...fixture.env,
    REMEMBER_INJECT_CHARS_LOCAL: "1.9",
    REMEMBER_INJECT_FACTS_CHARS_LOCAL: "1.9",
    REMEMBER_INJECT_FACTS_ENTRIES_LOCAL: "1.9",
    REMEMBER_INJECT_NOTES_ENTRIES_LOCAL: "0.5",
  }, fixture.home);
  assert.equal(floored.snapshotBudgets.local.facts.maxChars, 1);
  assert.equal(floored.snapshotBudgets.local.notes.maxChars, 1);
  assert.equal(floored.snapshotBudgets.local.facts.maxEntries, 1);
  assert.equal(floored.snapshotBudgets.local.notes.maxEntries, 8);
});

test("tiny positive budgets show a bounded overflow cue for existing content", async () => {
  const fixture = await makeFixture();
  const env = {
    ...fixture.env,
    REMEMBER_INJECT_CHARS_GLOBAL: "1",
    REMEMBER_INJECT_CHARS_LOCAL: "1",
    REMEMBER_INJECT_NOTES_CHARS_LOCAL: "1",
    REMEMBER_INJECT_CHARS_NESTED: "1",
  };
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, env, fixture.home);
  const snapshot = await snapshotFor(ctx, ctx.global, "pi", false);
  assert.match(snapshot.text, /Memory exists, but none of it fits the configured snapshot budget/);
  assert.match(snapshot.text, /memory_read or memory_status/);
  assert.equal(snapshot.chars, snapshot.text.length);
  assert.equal(snapshot.usage.shown, 0);
  assert.ok(snapshot.usage.total > 0);
  assert.equal(snapshot.usage.truncated, true);
  const json = snapshotJson(snapshot) as { text: string; chars: number; usage: { truncated: boolean } };
  assert.equal(json.text, snapshot.text);
  assert.equal(json.chars, snapshot.text.length);
  assert.equal(json.usage.truncated, true);
});

test("summary reports counts and per-candidate snapshots", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const summary = await summarize(ctx, false);
  assert.equal(summary.local.facts, 3);
  assert.equal(summary.local.notes, 1);
  assert.equal(summary.local.recovery, 1);
  assert.equal(summary.candidates.find((candidate) => candidate.label === "pi")?.facts, 1);
  assert.equal(summary.snapshots.length, 1);
  assert.equal(summary.snapshots[0].globalLabel, "pi");
});

test("recovery records are listed with their kind and size", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const result = await readRecovery(ctx, "local");
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].id, "1a2b3c4d");
  assert.equal(result.records[0].kind, "forget");
  assert.equal(result.records[0].entries, 1);
  assert.equal(result.records[0].error, null);
});

test("candidate discovery is stable and ignores unrelated paths", () => {
  const candidates = globalCandidates({}, "/home/test");
  assert.deepEqual(candidates.map((candidate) => candidate.label), ["pi", "shared", "opencode", "dsh"]);
  const xdg = globalCandidates({ XDG_DATA_HOME: "/data", DSH_HOME: "/dsh" }, "/home/test");
  assert.equal(xdg.find((candidate) => candidate.label === "opencode")?.dir, "/data/opencode/memory");
  assert.equal(xdg.find((candidate) => candidate.label === "dsh")?.dir, "/dsh/memory");
});

test("nested banks are listed in the snapshot and can be turned off", async () => {
  const fixture = await makeFixture();
  const child = await writeStore(join(fixture.root, "repos", "petri", ".agents", "memory"), {
    index: "<!-- 2026-11-01T10:00:00Z [abcdabcd] -->\nPetri uses a fixed seed.\n",
    notes: [],
  });
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const snapshot = await snapshotFor(ctx, ctx.global, "pi", false);
  assert.match(snapshot.text, /## Nested workspace memory/);
  assert.match(snapshot.text, /- repos\/petri \(.+repos\/petri\) — 1 fact, 0 notes/);
  assert.doesNotMatch(snapshot.text, /fixed seed/, "a child's facts stay out of the parent snapshot");
  assert.ok(snapshot.nestedChars > 0);
  assert.equal(snapshot.nestedBudget, 600);

  const summary = await summarize(ctx, false);
  assert.deepEqual(summary.nested.map((store) => store.rel), ["repos/petri"]);
  assert.equal(summary.nested[0].facts, 1);

  const off = await createContext(fixture.root, { dirName: ".agents" }, { ...fixture.env, REMEMBER_NESTED: "0" }, fixture.home);
  const plain = await snapshotFor(off, off.global, "pi", false);
  assert.doesNotMatch(plain.text, /Nested workspace memory/);
  assert.equal(plain.nestedChars, 0);
  assert.equal((await summarize(off, false)).nested.length, 0);
  assert.ok(child.endsWith(join("repos", "petri", ".agents", "memory")));
});

test("a deep bank is only found when the depth allows it", async () => {
  const fixture = await makeFixture();
  await writeStore(join(fixture.root, "a", "b", "c", ".agents", "memory"), { notes: [] });
  const shallow = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  assert.equal((await summarize(shallow, false)).nested.length, 0);

  const deep = await createContext(fixture.root, { dirName: ".agents" }, { ...fixture.env, REMEMBER_NESTED_DEPTH: "3" }, fixture.home);
  assert.deepEqual((await summarize(deep, false)).nested.map((store) => store.rel), ["a/b/c"]);
});

test("CLI status, list and show expose revisions without creating sidecars", async () => {
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  const plain = createStyle(false);

  const nested = await writeStore(join(fixture.root, "repos", "petri", ".agents", "memory"), {
    index: "<!-- 2026-11-01T10:00:00Z [abcdabcd] -->\nNested CLI fact.\n",
    notes: [],
  });
  assert.equal(existsSync(join(fixture.local, ".revision")), false);
  assert.equal(existsSync(join(fixture.global, ".revision")), false);
  await loadListing(ctx, "both");
  await readItem(ctx, "4f4cadfe", "local");
  await summarize(ctx, false);
  await snapshotFor(ctx, ctx.global, "pi", false);
  assert.equal(existsSync(join(fixture.local, ".revision")), false, "reads create no revision sidecar");
  assert.equal(existsSync(join(fixture.global, ".revision")), false);
  assert.equal(existsSync(join(nested, ".revision")), false, "nested reads create no revision sidecar");

  let summary = await summarize(ctx, false);
  assert.equal(summary.local.revision, 0, "missing sidecar reads 0");
  assert.equal(summary.candidates.find((candidate) => candidate.label === "pi")?.revision, 0);
  assert.equal(summary.nested.find((store) => store.rel === "repos/petri")?.revision, 0);
  assert.match(renderSummary(summary, plain), /revision 0/);
  let listing = await loadListing(ctx, "local");
  assert.equal(listing.stores[0].revision, 0);
  assert.match(renderListing(listing, plain), /revision 0/);
  let fact = await readItem(ctx, "4f4cadfe", "local");
  assert.equal(fact.revision, 0);
  assert.match(renderShow(fact, plain), /revision 0/);

  await writeFile(join(fixture.local, ".revision"), "3\n");
  await writeFile(join(fixture.global, ".revision"), "5\n");
  await writeFile(join(nested, ".revision"), "2\n");
  summary = await summarize(ctx, false);
  assert.equal(summary.local.revision, 3);
  assert.equal(summary.candidates.find((candidate) => candidate.label === "pi")?.revision, 5);
  assert.equal(summary.nested.find((store) => store.rel === "repos/petri")?.revision, 2);
  const summaryText = renderSummary(summary, plain);
  assert.match(summaryText, /local[\s\S]*revision 3/);
  assert.match(summaryText, /pi[\s\S]*revision 5/);
  assert.match(summaryText, /repos\/petri — 1 fact\(s\), 0 note\(s\), \d+ bytes · revision 2/);
  const summaryData = summaryJson(summary) as {
    local: { revision: number }; globals: { revision: number }[]; nested: { revision: number }[];
  };
  assert.equal(summaryData.local.revision, 3);
  assert.ok(summaryData.globals.some((candidate) => candidate.revision === 5));
  assert.equal(summaryData.nested[0].revision, 2);

  listing = await loadListing(ctx, "both");
  assert.equal(listing.stores.find((store) => store.scope === "local")?.revision, 3);
  assert.equal(listing.stores.find((store) => store.scope === "global")?.revision, 5);
  assert.match(renderListing(listing, plain), /local[\s\S]*revision 3/);
  const listingData = listingJson(listing) as { stores: { revision: number }[] };
  assert.deepEqual(listingData.stores.map((store) => store.revision).sort(), [3, 5]);

  fact = await readItem(ctx, "4f4cadfe", "local");
  assert.equal(fact.revision, 3);
  assert.match(renderShow(fact, plain), /revision 3/);
  assert.equal((showJson(fact) as { revision: number }).revision, 3);
  const globalFact = await readItem(ctx, "60e142d9", "global");
  assert.equal(globalFact.revision, 5);

  // A core mutation bumps once; CLI reads only observe the new revision.
  const core = await import("@seangle/remember-core");
  await core.appendEntry({ ...ctx.local, scope: "local" }, "CLI observed mutation fact.");
  assert.equal(await core.readStoreRevision({ dir: ctx.local.dir }), 4);
  assert.equal((await summarize(ctx, false)).local.revision, 4);
  await loadListing(ctx, "local");
  await readItem(ctx, "4f4cadfe", "local");
  await runSearch(ctx, "CLI observed", "local", 10);
  assert.equal(await core.readStoreRevision({ dir: ctx.local.dir }), 4, "CLI never mutates or bumps");
  assert.equal(await readFile(join(ctx.local.dir, ".revision"), "utf8"), "4\n");
  assert.equal(existsSync(join(ctx.local.dir, ".lock")), false);
});

test("CLI reports malformed revision sidecars and pairs nested counts with revisions", async () => {
  const plain = createStyle(false);
  const fixture = await makeFixture();
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);
  await writeFile(join(fixture.local, ".revision"), "bad\n");

  const summary = await summarize(ctx, false);
  assert.equal(summary.local.revision, null, "malformed is unknown, not missing=0");
  assert.match(summary.local.error ?? "", /Malformed .*revision|Malformed \.revision/i);
  assert.ok(summary.warnings.some((warning) => /local:.*Malformed/i.test(warning)), summary.warnings.join("\n"));
  assert.match(renderSummary(summary, plain), /error:.*Malformed/i);
  const listing = await loadListing(ctx, "local");
  assert.equal(listing.facts.length, 0);
  assert.match(listing.stores[0].error ?? "", /Malformed/i);
  await assert.rejects(() => readItem(ctx, "4f4cadfe", "local"), /Malformed/i);
  await assert.rejects(() => runSearch(ctx, "proxy", "local", 10), /Malformed/i);
  const snap = await snapshotFor(ctx, ctx.global, "pi", false);
  assert.ok(snap.warnings.some((warning) => /local:.*Malformed/i.test(warning)));
  assert.doesNotMatch(snap.text, /Widgets pipeline/);
  assert.equal(await readFile(join(fixture.local, ".revision"), "utf8"), "bad\n");

  const nestedFixture = await makeFixture();
  const nestedDir = await writeStore(join(nestedFixture.root, "repos", "petri", ".agents", "memory"), {
    index: "<!-- 2026-11-01T10:00:00Z [abcdabcd] -->\nNested first fact.\n",
    notes: [],
  });
  const nestedCtx = await createContext(nestedFixture.root, { dirName: ".agents" }, nestedFixture.env, nestedFixture.home);
  let first = await summarize(nestedCtx, false);
  assert.equal(first.nested[0].facts, 1);
  assert.equal(first.nested[0].revision, 0);

  await writeFile(join(nestedDir, "MEMORY.md"), [
    "<!-- 2026-11-01T10:00:00Z [abcdabcd] -->",
    "Nested first fact.",
    "<!-- 2026-11-01T10:05:00Z [abcdabce] -->",
    "Nested second fact.",
    "",
  ].join("\n"));
  await writeFile(join(nestedDir, ".revision"), "1\n");
  first = await summarize(nestedCtx, false);
  assert.equal(first.nested[0].facts, 2, "cached discovery counts are replaced by the consistent snapshot");
  assert.equal(first.nested[0].revision, 1);
  const nestedSnap = await snapshotFor(nestedCtx, nestedCtx.global, "pi", false);
  assert.match(nestedSnap.text, /repos\/petri .* — 2 facts, 0 notes/);

  await writeFile(join(nestedDir, ".revision"), "broken\n");
  await assert.rejects(() => summarize(nestedCtx, false), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.match(error.message, /nested:.*Malformed/i);
    return true;
  });
  const brokenSnap = await snapshotFor(nestedCtx, nestedCtx.global, "pi", false);
  assert.ok(brokenSnap.warnings.some((warning) => /nested:.*Malformed/i.test(warning)), brokenSnap.warnings.join("\n"));
  assert.doesNotMatch(brokenSnap.text, /## Nested workspace memory/, "malformed nested revision is not rendered");
  assert.equal(await readFile(join(nestedDir, ".revision"), "utf8"), "broken\n");
});
