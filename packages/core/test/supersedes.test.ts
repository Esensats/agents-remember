import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  appendEntry,
  buildSnapshot,
  captureState,
  diffStates,
  entryId,
  findSimilarFacts,
  forgetEntries,
  formatDelta,
  isPinned,
  normalizeForCompare,
  parseEntries,
  readMemo,
  readMemoryText,
  resolveStores,
  resolveSupersedes,
  resolveUpdate,
  stripSupersedesTokens,
  restoreEntry,
  statMemory,
  supersededBy,
  supersedesIds,
  supersedesTargetError,
  updateMemo,
  withPin,
  withSupersedes,
  writeNote,
  type MemoryEntry,
} from "../src/index.ts";
import { findSimilarFacts as findSimilarFromSearch } from "../src/search.ts";
import { searchInText } from "../src/search.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-supersedes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores = resolveStores(join(root, "project"), join(root, "global"), ".agents");
  await mkdir(stores.local.dir, { recursive: true });
  await mkdir(stores.global.dir, { recursive: true });
  return { root, stores, local: stores.local, global: stores.global };
}

const meta = (id: string, rest = "") =>
  `<!-- 2026-12-19T10:00Z [${id}]${rest ? ` ${rest}` : ""} -->`;

test("supersedes metadata helpers: additive, ordered, idempotent, preserve tokens", () => {
  const plain = meta("1111aaaa");
  const pinned = "<!-- 2026-12-19T10:00Z [1111aaaa] pin sticky -->";
  const superseding = withSupersedes(pinned, ["2222bbbb", "2222BBBB", "1111AAAA", "3333cccc"]);
  assert.equal(superseding, "<!-- 2026-12-19T10:00Z [1111aaaa] pin sticky supersedes 2222bbbb supersedes 3333cccc -->");
  // Idempotent and byte-identical when the desired list matches.
  assert.equal(withSupersedes(superseding, ["2222bbbb", "3333cccc"]), superseding);
  assert.equal(withSupersedes(withSupersedes(plain, ["2222bbbb"]), ["2222bbbb"]), withSupersedes(plain, ["2222bbbb"]));
  // Pin goes before supersedes; removing it restores the prior bytes.
  assert.equal(withPin(plain, true), "<!-- 2026-12-19T10:00Z [1111aaaa] pin -->");
  const linkedThenPinned = withPin("<!-- 2026-12-19T10:00Z [1111aaaa] supersedes 2222bbbb -->", true);
  assert.equal(linkedThenPinned, "<!-- 2026-12-19T10:00Z [1111aaaa] pin supersedes 2222bbbb -->");
  assert.equal(withPin(linkedThenPinned, false), "<!-- 2026-12-19T10:00Z [1111aaaa] supersedes 2222bbbb -->");
  // Unknown tokens survive, and clearing restores the original comment.
  const unknown = "<!-- 2026-12-19T10:00Z [1111aaaa] modified 2026-12-20T01:00Z sticky -->";
  const added = withSupersedes(unknown, ["2222bbbb", "3333cccc"]);
  assert.equal(added, "<!-- 2026-12-19T10:00Z [1111aaaa] modified 2026-12-20T01:00Z sticky supersedes 2222bbbb supersedes 3333cccc -->");
  assert.equal(withSupersedes(added, []), unknown);
  // Replacing an existing list drops old links and preserves other tokens.
  assert.equal(
    withSupersedes("<!-- 2026-12-19T10:00Z [1111aaaa] pin supersedes 2222bbbb supersedes 3333cccc -->", ["4444dddd"]),
    "<!-- 2026-12-19T10:00Z [1111aaaa] pin supersedes 4444dddd -->",
  );
  assert.equal(withSupersedes(undefined, ["2222bbbb"]), undefined);
  assert.equal(withSupersedes("not a comment", ["2222bbbb"]), "not a comment");
});

test("supersedesIds and supersededBy parse links and ignore note references", () => {
  const entries: MemoryEntry[] = [
    { meta: "<!-- 2026-12-19T10:00Z [1111aaaa] SUPERSEDES 2222BBBB supersedes 2222bbbb supersedes 3333cccc -->", line: "new" },
    { meta: meta("4444dddd"), line: "plain" },
    { meta: "<!-- 2026-12-19T10:00Z [5555eeee] supersedes 2222bbbb -->", line: "#note [[notes/deploy.md]] title" },
  ];
  assert.deepEqual(supersedesIds(entries[0]), ["2222bbbb", "3333cccc"]);
  assert.deepEqual(supersedesIds(entries[1]), []);
  assert.deepEqual(supersedesIds({ line: "no meta" }), []);
  assert.deepEqual(supersededBy(entries, "2222bbbb").map(entryId), ["1111aaaa"]);
  assert.deepEqual(supersededBy(entries, "3333cccc").map(entryId), ["1111aaaa"]);
  assert.deepEqual(supersededBy(entries, "4444dddd"), []);
  assert.deepEqual(supersededBy(entries, "not-an-id"), []);
});

test("resolveSupersedes validates array shape, types and IDs and deduplicates", () => {
  assert.deepEqual(resolveSupersedes(["ABCDEF01", "abcdef01", "11112222"]), {
    status: "ok", ids: ["abcdef01", "11112222"],
  });
  assert.deepEqual(resolveSupersedes([]), { status: "ok", ids: [] });
  for (const invalid of [undefined, null, "abcdef01", 42, {}, ["short"], [1], ["zzzzzzzz"], ["abcdef012"]]) {
    const result = resolveSupersedes(invalid);
    assert.equal(result.status, "error", JSON.stringify(invalid));
    if (result.status === "error") assert.match(result.message, /supersedes/);
  }
});

test("target validation rejects missing, note, cross-scope and self targets", async (t) => {
  const { local, global } = await fixture(t);
  const old = await appendEntry(local, "Old production deploy target fact.");
  const globalFact = await appendEntry(global, "Global old production deploy target fact.");
  const note = await writeNote(local, "Deploy notes", "Body about deploys.");

  await assert.rejects(
    appendEntry(local, "New production deploy fact.", { supersedes: ["ffffffff"] }),
    /Supersedes target ffffffff was not found as an existing fact in local memory/,
  );
  await assert.rejects(
    appendEntry(local, "New production deploy fact.", { supersedes: [note.id!] }),
    /is a note in local memory; notes cannot be superseded/,
  );
  await assert.rejects(
    appendEntry(local, "New production deploy fact.", { supersedes: [globalFact.id!] }),
    /not found as an existing fact in local memory/,
  );
  await assert.rejects(
    appendEntry(local, "New production deploy fact.", { supersedes: ["not-an-id"] }),
    /Invalid supersedes memo ID/,
  );
  // A note reference entry in MEMORY.md is still a note, never a fact target.
  const before = await readMemoryText(local);
  await writeFile(local.memoryFile,
    `${before}\n<!-- 2026-12-19T10:00Z [deadbeef] -->\n#note [[notes/missing.md]] Missing note title\n`, "utf8");
  await assert.rejects(
    appendEntry(local, "New production deploy fact.", { supersedes: ["deadbeef"] }),
    /is a note in local memory/,
  );

  const self = await updateMemo(local, old.id!, "Changed wording with supersedes.", { supersedes: [old.id!] });
  assert.equal(self.status, "error");
  if (self.status === "error") assert.match(self.message, /cannot supersede itself/);
  assert.equal((await readMemoryText(local)).includes("Changed wording"), false);
  assert.equal(existsSync(local.recoveryDir), false);

  const cross = await updateMemo(local, old.id!, { supersedes: [globalFact.id!] });
  assert.equal(cross.status, "error");
  if (cross.status === "error") assert.match(cross.message, /same scope/);
  const noteTarget = await updateMemo(local, old.id!, { supersedes: [note.id!] });
  assert.equal(noteTarget.status, "error");
  if (noteTarget.status === "error") assert.match(noteTarget.message, /is a note/);
  const missing = await updateMemo(local, old.id!, { supersedes: ["ffffffff"] });
  assert.equal(missing.status, "error");
  if (missing.status === "error") assert.match(missing.message, /not found/);
  assert.equal(existsSync(local.recoveryDir), false);

  // Direct helper agrees with both mutation paths.
  assert.match((await supersedesTargetError(local, ["ffffffff"]))!, /not found/);
  assert.equal(await supersedesTargetError(local, [old.id!]), null);
});

test("findSimilarFacts ranks facts deterministically, excludes notes and duplicates, and caps at 3", () => {
  const existing = parseEntries([
    `${meta("1111aaaa")}\nDeploy target is production server`,
    `${meta("2222bbbb")}\nDeploy target is staging server`,
    `${meta("3333cccc")}\nDeploy target production server config`,
    `${meta("4444dddd")}\nDeploy target is production archive`,
    `${meta("5555eeee")}\nDeploy target production server backup`,
    `${meta("6666ffff")}\nDeploy target production server staging`,
    `${meta("7777aaaa")}\nUser prefers dark mode in terminals`,
    `${meta("8888bbbb")}\n#note [[notes/deploy.md]] Deploy target is production server`,
    `${meta("9999cccc")}\n#note Deploy target production server notes`,
  ].join("\n\n") + "\n");
  const candidate = "Deploy target is production server";
  const results = findSimilarFacts(existing, candidate);
  assert.equal(results.length, 3);
  assert.ok(results.every((entry) => entryId(entry) !== "1111aaaa"), "exact duplicate excluded");
  assert.ok(results.every((entry) => entryId(entry) !== "8888bbbb" && entryId(entry) !== "9999cccc"), "notes ignored");
  assert.equal(entryId(results[0]), "3333cccc", "highest containment ranks first");
  // Deterministic on repeated calls and available from search.ts too.
  assert.deepEqual(results.map(entryId), findSimilarFacts(existing, candidate).map(entryId));
  assert.deepEqual(results.map(entryId), findSimilarFromSearch(existing, candidate).map(entryId));
  assert.equal(findSimilarFacts(existing, candidate, 1).length, 1);

  // Generic 50% overlap and single shared tokens stay below threshold.
  assert.deepEqual(findSimilarFacts(parseEntries(`${meta("aaaa1111")}\nThe project uses vitest for testing`),
    "The project uses pnpm for package management"), []);
  assert.deepEqual(findSimilarFacts(parseEntries(`${meta("aaaa2222")}\nFact about alpha`),
    "Fact about beta"), []);
  assert.deepEqual(findSimilarFacts(parseEntries(`${meta("aaaa3333")}\nUnrelated backup policy`),
    "Deploy target is production server"), []);
  assert.ok(!findSimilarFacts(existing, "#preference Deploy target is production server!")
    .some((entry) => entryId(entry) === "1111aaaa"), "normalized exact duplicate excluded");
});

test("appendEntry reports same-scope similar facts without blocking and never uses cross-scope or notes", async (t) => {
  const { local, global } = await fixture(t);
  const first = await appendEntry(local, "Deploy target is production server");
  assert.deepEqual(first.similar, []);
  const globalSimilar = await appendEntry(global, "Deploy target is production cluster");
  const note = await writeNote(local, "Deploy target production server runbook", "Long details.");
  assert.equal(note.duplicate, false);
  const second = await appendEntry(local, "Deploy target is staging server");
  assert.equal(second.duplicate, false);
  assert.equal(second.similar.length, 1);
  assert.equal(entryId(second.similar[0]), first.id);
  assert.equal(second.similar[0].line, "Deploy target is production server");
  assert.ok(!second.similar.some((entry) => entryId(entry) === globalSimilar.id), "other scope excluded");
  assert.ok(!second.similar.some((entry) => entryId(entry) === note.id), "note excluded");
  assert.match(await readMemoryText(local), /Deploy target is staging server/);
});

test("appendEntry stores supersedes tokens and status counts superseded facts once", async (t) => {
  const { local } = await fixture(t);
  const old1 = await appendEntry(local, "Old deploy target uses alpha server");
  const old2 = await appendEntry(local, "Old backup window starts at midnight");
  const replacement = await appendEntry(local, "Deploy target now uses beta server", {
    supersedes: [old1.id!, old2.id!, old1.id!],
  });
  assert.deepEqual(replacement.supersedes, [old1.id!, old2.id!]);
  const entries = parseEntries(await readMemoryText(local));
  const newEntry = entries.find((entry) => entryId(entry) === replacement.id)!;
  assert.equal(newEntry.meta, `<!-- ${newEntry.meta!.slice(5, 21)}Z [${replacement.id}] supersedes ${old1.id} supersedes ${old2.id} -->`);
  assert.match(newEntry.meta!, new RegExp(`\\[${replacement.id}\\] supersedes ${old1.id} supersedes ${old2.id} -->$`));
  assert.deepEqual(supersedesIds(newEntry), [old1.id, old2.id]);
  assert.deepEqual(supersededBy(entries, old1.id!).map(entryId), [replacement.id]);
  const stat = await statMemory(local);
  assert.equal(stat.superseded, 2);
  assert.equal(stat.entries, 3);
  // Another replacement of the same old fact is still one superseded fact.
  await appendEntry(local, "Another deploy target uses gamma server", { supersedes: [old1.id!] });
  assert.equal((await statMemory(local)).superseded, 2);
});

test("updateMemo accepts supersedes with content and find/replace, including metadata-only changes and clearing", async (t) => {
  const { local, stores } = await fixture(t);
  const old1 = await appendEntry(local, "Old fact alpha about cache directory");
  const old2 = await appendEntry(local, "Old fact beta about cache policy");
  const target = await appendEntry(local, "Cache directory lives under build output");
  const targetMeta = parseEntries(await readMemoryText(local)).find((entry) => entryId(entry) === target.id)!.meta!;

  const content = await updateMemo(local, target.id!, {
    content: "Cache directory lives under release output",
    supersedes: [old1.id!],
  });
  assert.equal(content.status, "updated");
  if (content.status !== "updated") return;
  assert.equal(content.entry.line, "Cache directory lives under release output");
  assert.match(content.entry.meta!, new RegExp(`supersedes ${old1.id} -->$`));
  let entries = parseEntries(await readMemoryText(local));
  assert.deepEqual(supersedesIds(entries.find((entry) => entryId(entry) === target.id)!), [old1.id]);

  const edit = await updateMemo(local, target.id!, { find: "release", replace: "staging", supersedes: [old2.id!] });
  assert.equal(edit.status, "updated");
  if (edit.status !== "updated") return;
  assert.equal(edit.entry.line, "Cache directory lives under staging output");
  assert.match(edit.entry.meta!, new RegExp(`supersedes ${old2.id} -->$`));
  entries = parseEntries(await readMemoryText(local));
  assert.deepEqual(supersedesIds(entries.find((entry) => entryId(entry) === target.id)!), [old2.id], "old link replaced");

  // Metadata-only update changes the comment without touching the line, persists, and is recoverable.
  const rawLine = "  Cache directory lives under staging output\t";
  const oldEntries = parseEntries(await readMemoryText(local))
    .filter((entry) => entryId(entry) === old1.id || entryId(entry) === old2.id);
  const oldBlock = oldEntries.map((entry) => `${entry.meta}\n${entry.line}`).join("\n\n");
  const withWhitespace = `${oldBlock}\n\n${targetMeta}\n${rawLine}\n`;
  await writeFile(local.memoryFile, withWhitespace, "utf8");
  const linksTargetMeta = targetMeta.replace(/ -->$/, ` supersedes ${old1.id} supersedes ${old2.id} -->`);
  const linkedFile = `${oldBlock}\n\n${linksTargetMeta}\n${rawLine}\n`;
  const linksOnly = await updateMemo(local, target.id!, { supersedes: [old1.id!, old2.id!] });
  assert.equal(linksOnly.status, "updated");
  if (linksOnly.status !== "updated") return;
  assert.equal(linksOnly.entry.line, "  Cache directory lives under staging output");
  assert.equal(await readMemoryText(local), linkedFile);
  const record = JSON.parse(await readFile(join(local.recoveryDir, `${linksOnly.recoveryId}.json`), "utf8"));
  assert.equal(record.kind, "update");
  assert.equal(record.before, rawLine);
  assert.equal(record.after, rawLine);
  assert.equal(record.meta, targetMeta);
  assert.equal(record.afterMeta, linksTargetMeta);

  const restored = await restoreEntry(stores, linksOnly.recoveryId);
  assert.equal(restored?.status, "restored");
  assert.equal(await readMemoryText(local), withWhitespace);

  // Same links again is a no-op: no write, no recovery directory.
  const relinked = await updateMemo(local, target.id!, { supersedes: [old1.id!, old2.id!] });
  assert.equal(relinked.status, "updated");
  await rm(local.recoveryDir, { recursive: true, force: true });
  const beforeNoop = await readMemoryText(local);
  const noop = await updateMemo(local, target.id!, { supersedes: [old1.id!, old2.id!] });
  assert.equal(noop.status, "unchanged");
  assert.equal(await readMemoryText(local), beforeNoop);
  assert.equal(existsSync(local.recoveryDir), false);

  // Empty list clears links, line unchanged, undo restores them.
  const cleared = await updateMemo(local, target.id!, { supersedes: [] });
  assert.equal(cleared.status, "updated");
  if (cleared.status === "updated") {
    assert.equal(cleared.entry.meta, targetMeta);
    assert.equal(await readMemoryText(local), `${oldBlock}\n\n${targetMeta}\n${rawLine}\n`);
    assert.equal((await restoreEntry(stores, cleared.recoveryId))?.status, "restored");
    assert.equal(await readMemoryText(local), linkedFile);
  }

  // Recovery refuses if metadata or line changed after the update.
  const linked = await updateMemo(local, target.id!, { supersedes: [old1.id!] });
  assert.equal(linked.status, "updated");
  if (linked.status !== "updated") return;
  const changedMeta = `${oldBlock}\n\n${targetMeta.replace(/ -->$/, ` pin supersedes ${old2.id} -->`)}\n${rawLine}\n`;
  await writeFile(local.memoryFile, changedMeta, "utf8");
  const refused = await restoreEntry(stores, linked.recoveryId);
  assert.equal(refused?.status, "error");
  if (refused?.status === "error") assert.match(refused.message, /identity\/reference changed/);
  assert.equal(await readMemoryText(local), changedMeta);
});

test("updateMemo find/replace keeps supersedes and recovery restores line and metadata", async (t) => {
  const { local, stores } = await fixture(t);
  const old = await appendEntry(local, "Old cache policy keeps 24 hours");
  const target = await appendEntry(local, "Cache policy keeps 12 hours");
  const targetMeta = parseEntries(await readMemoryText(local)).find((entry) => entryId(entry) === target.id)!.meta!;
  const original = await readMemoryText(local);
  const result = await updateMemo(local, target.id!, { find: "12 hours", replace: "48 hours", supersedes: [old.id!] });
  assert.equal(result.status, "updated");
  if (result.status !== "updated") return;
  const after = await readMemoryText(local);
  assert.match(after, new RegExp(`\\[${target.id}\\] supersedes ${old.id}`));
  assert.match(after, /Cache policy keeps 48 hours/);
  const restored = await restoreEntry(stores, result.recoveryId);
  assert.equal(restored?.status, "restored");
  assert.equal(await readMemoryText(local), original);
  if (restored?.status === "restored") assert.equal(restored.entries[0].meta, targetMeta);
});

test("notes never carry supersedes links and note content updates still work", async (t) => {
  const { local } = await fixture(t);
  const old = await appendEntry(local, "Old note topic fact");
  const note = await writeNote(local, "Deferred note runbook", "Original note body");
  const before = await readFile(note.notePath!, "utf8");
  const refused = await updateMemo(local, note.id!, { content: "Changed body", supersedes: [old.id!] });
  assert.equal(refused.status, "error");
  if (refused.status === "error") assert.match(refused.message, /Notes cannot carry supersedes/);
  assert.equal(await readFile(note.notePath!, "utf8"), before);
  assert.equal(existsSync(local.recoveryDir), false);
  const linksOnly = await updateMemo(local, note.id!, { supersedes: [old.id!] });
  assert.equal(linksOnly.status, "error");
  assert.equal(await readFile(note.notePath!, "utf8"), before);
  const normal = await updateMemo(local, note.id!, "Changed body");
  assert.equal(normal.status, "updated");
  assert.match(await readFile(note.notePath!, "utf8"), /Changed body/);
});

test("snapshot stays stable and unmarked; metadata-only link changes are outside delta", async (t) => {
  const { local } = await fixture(t);
  const old = await appendEntry(local, "Old release branch is main");
  const target = await appendEntry(local, "Release branch is trunk");
  const state = await captureState(local);
  const snapshotBefore = buildSnapshot("", await readMemoryText(local), "project", {
    maxGlobalChars: 3000, maxLocalChars: 3000,
  }).text;
  assert.doesNotMatch(snapshotBefore, /Supersed|supersed/);
  const updated = await updateMemo(local, target.id!, { supersedes: [old.id!] });
  assert.equal(updated.status, "updated");
  const snapshotAfter = buildSnapshot("", await readMemoryText(local), "project", {
    maxGlobalChars: 3000, maxLocalChars: 3000,
  }).text;
  assert.match(snapshotAfter, new RegExp(`\\[${target.id}\\] supersedes ${old.id}`));
  assert.doesNotMatch(snapshotAfter, /Superseded by|Supersedes \[/);
  // Metadata-only change is a known delta limit: it does not appear as a text/pin change.
  const delta = diffStates(state, await captureState(local));
  assert.equal(delta.count, 0);
  assert.equal(formatDelta(delta, { maxChars: 900 }), "");
  // Search remains unmarked too.
  const hit = searchInText("local", "MEMORY.md", await readMemoryText(local), "Release branch");
  assert.ok(hit.length > 0);
  assert.doesNotMatch(hit.map((item) => item.line).join("\n"), /Supersed/);
});

test("readMemo exposes metadata offsets used by metadata-only updates while keeping text intact", async (t) => {
  const { local, stores } = await fixture(t);
  const fact = await appendEntry(local, "A stable fact line");
  const result = await readMemo(stores, fact.id!, ["local"]);
  assert.equal(result.status, "found");
  if (result.status !== "found") return;
  const metaSlice = result.text.slice(result.metaStart!, result.metaEnd!);
  assert.match(metaSlice, /^<!-- .* \[[a-f0-9]{8}\] -->$/);
  const resolved = resolveUpdate({ content: "Revised", supersedes: [fact.id!] });
  assert.equal(resolved.status, "ok");
  if (resolved.status === "ok") {
    assert.deepEqual((resolved.update as { supersedes: string[] }).supersedes, [fact.id]);
  }
  const ids = parseEntries(await readMemoryText(local)).map(entryId);
  assert.deepEqual(ids, [fact.id]);
});


test("token boundaries protect punctuation and unknown metadata tokens", () => {
  const plain = "<!-- 2026-12-19T10:00Z [1111aaaa] note-supersedes-tree #supersedes deadbeef sticky -->";
  assert.deepEqual(supersedesIds({ meta: plain, line: "fact" }), []);
  assert.equal(withSupersedes(plain, []), plain);
  assert.equal(withPin(plain, true),
    "<!-- 2026-12-19T10:00Z [1111aaaa] note-supersedes-tree #supersedes deadbeef sticky pin -->");
  assert.equal(isPinned({ meta: "<!-- 2026-12-19T10:00Z [1111aaaa] note-pin-tree #pin -->", line: "fact" }), false);
  assert.equal(isPinned({ meta: "<!-- 2026-12-19T10:00Z [1111aaaa] pin -->", line: "fact" }), true);
  // Malformed IDs or trailing punctuation are not supersedes pairs and stay untouched.
  for (const fake of [
    "<!-- 2026-12-19T10:00Z [1111aaaa] supersedes deadbeef-extra -->",
    "<!-- 2026-12-19T10:00Z [1111aaaa] supersedes deadbeef0 -->",
    "<!-- 2026-12-19T10:00Z [1111aaaa] #supersedes deadbeef -->",
    "<!-- 2026-12-19T10:00Z [1111aaaa] note-supersedes deadbeef -->",
    "<!-- 2026-12-19T10:00Z [1111aaaa] (supersedes deadbeef) -->",
  ]) {
    assert.deepEqual(supersedesIds({ meta: fake, line: "fact" }), [], fake);
    assert.equal(withSupersedes(fake, []), fake, fake);
  }
  // Real tokens at comment start or normal whitespace still parse and preserve punctuation.
  const real = "<!-- 2026-12-19T10:00Z [1111aaaa] sticky supersedes 2222bbbb supersedes 3333cccc #tag -->";
  assert.deepEqual(supersedesIds({ meta: real, line: "fact" }), ["2222bbbb", "3333cccc"]);
  assert.equal(withSupersedes(real, ["4444dddd"]),
    "<!-- 2026-12-19T10:00Z [1111aaaa] sticky #tag supersedes 4444dddd -->");
  assert.equal(withSupersedes(real, []), "<!-- 2026-12-19T10:00Z [1111aaaa] sticky #tag -->");
  assert.equal(withSupersedes(real, ["2222bbbb", "3333cccc"]), real);
  assert.deepEqual(supersedesIds({ meta: "<!--supersedes 2222bbbb-->", line: "fact" }), ["2222bbbb"]);
  assert.equal(entryId({ meta: real, line: "fact" }), "1111aaaa");
  assert.equal(isPinned({ meta: "<!-- 2026-12-19T10:00Z [1111aaaa] pin supersedes 2222bbbb -->", line: "fact" }), true);
  assert.equal(stripSupersedesTokens(real), "<!-- 2026-12-19T10:00Z [1111aaaa] sticky #tag -->");
});

test("findSimilarFacts and appendEntry warn for Unicode Cyrillic and CJK facts", async (t) => {
  const { local } = await fixture(t);
  const cyrillic = await appendEntry(local, "Деплой идёт на продакшн сервер");
  const cyrillicSimilar = await appendEntry(local, "Деплой идёт на тестовый сервер");
  assert.ok(cyrillicSimilar.similar.some((entry) => entryId(entry) === cyrillic.id));
  const chinese = await appendEntry(local, "数据库迁移必须在发布前完成");
  assert.ok(!chinese.similar.some((entry) => entryId(entry) === cyrillic.id), "unrelated script not similar");
  const chineseSimilar = await appendEntry(local, "数据库迁移必须在发布后完成");
  assert.ok(chineseSimilar.similar.some((entry) => entryId(entry) === chinese.id));
  // Unicode-aware dedupe normalization keeps Cyrillic/CJK content and strips tags.
  assert.equal(normalizeForCompare("#тег [[ссылка]] Деплой-сервер 数据库：迁移"), "деплой сервер 数据库 迁移");
});

test("forgetting an old fact by ID leaves its superseding replacement and restores only the old fact", async (t) => {
  const { local, stores } = await fixture(t);
  const old = await appendEntry(local, "Old production release target fact");
  const replacement = await appendEntry(local, "New production release target fact", { supersedes: [old.id!] });
  assert.equal((await statMemory(local)).superseded, 1);
  const forgotten = await forgetEntries(local, old.id!);
  assert.equal(forgotten.removed.length, 1);
  assert.equal(entryId(forgotten.removed[0]), old.id);
  assert.ok(forgotten.recoveryId);
  const remaining = parseEntries(await readMemoryText(local));
  assert.deepEqual(remaining.map(entryId), [replacement.id]);
  assert.match(remaining[0].meta!, new RegExp(`supersedes ${old.id}`), "stale link stays readable but counts no existing fact");
  assert.equal((await statMemory(local)).superseded, 0);
  // A stale target cannot be used for a new link until the old fact is restored.
  await assert.rejects(
    appendEntry(local, "Another production release target fact", { supersedes: [old.id!] }),
    /not found as an existing fact/,
  );
  const restored = await restoreEntry(stores, forgotten.recoveryId!);
  assert.equal(restored?.status, "restored");
  const afterRestore = parseEntries(await readMemoryText(local));
  assert.equal(afterRestore.filter((entry) => entryId(entry) === old.id).length, 1);
  assert.equal((await statMemory(local)).superseded, 1);
});

async function restoreRecordFixture(t: TestContext) {
  const { local, stores } = await fixture(t);
  const fact = await appendEntry(local, "Recoverable fact line");
  const meta = parseEntries(await readMemoryText(local))[0].meta!;
  const recoveryDir = join(local.dir, "recovery");
  await mkdir(recoveryDir, { recursive: true });
  return { local, stores, fact: fact.id!, meta, recoveryDir };
}

test("restoreEntry rejects malformed recovery metadata without injecting lines or writing undefined", async (t) => {
  const { local, stores, fact, meta, recoveryDir } = await restoreRecordFixture(t);
  const original = await readMemoryText(local);
  const base = {
    kind: "update", id: "badc0ffe", scope: "local", timestamp: "2026-12-19T10:00Z",
    memoId: fact, before: "Recoverable fact line", after: "Recoverable fact line", meta,
  };
  const malformed: Record<string, unknown>[] = [
    { ...base, meta: "<!-- ok -->\n<!-- injected -->" },
    { ...base, meta: "not a comment" },
    { ...base, meta: "<!---->" + "\n" },
    { ...base, afterMeta: "<!-- changed -->", meta: undefined },
    { ...base, afterMeta: "<!-- changed -->\n<!-- injected -->" },
    { ...base, afterMeta: "not a comment" },
    { ...base, afterMeta: 42 },
  ];
  for (const record of malformed) {
    const file = join(recoveryDir, "badc0ffe.json");
    await writeFile(file, JSON.stringify(record), "utf8");
    await assert.rejects(restoreEntry(stores, "badc0ffe"), (error: Error) => {
      assert.equal(error.name, "InvalidRecoveryRecordError");
      return true;
    }, JSON.stringify(record));
    assert.equal(await readMemoryText(local), original, "malformed recovery must not change memory");
    assert.equal(existsSync(file), true, "malformed recovery record is retained");
  }
});

test("restoreEntry keeps old records without afterMeta working and restores an unchanged afterMeta record", async (t) => {
  const { local, stores, fact, meta, recoveryDir } = await restoreRecordFixture(t);
  const original = await readMemoryText(local);
  const updated = await updateMemo(local, fact, "Updated recoverable fact line");
  assert.equal(updated.status, "updated");
  const changed = await readMemoryText(local);
  const recordPath = join(recoveryDir, `${updated.recoveryId}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.equal(record.afterMeta, undefined, "metadata-unchanged update keeps the legacy record shape");
  assert.equal((await restoreEntry(stores, updated.recoveryId))?.status, "restored");
  assert.equal(await readMemoryText(local), original);

  // An afterMeta equal to meta is a valid line-only record, not a metadata rewrite.
  const secondMeta = parseEntries(original)[0].meta!;
  const lineAfter = "Recoverable fact line";
  const secondBefore = "Previous recoverable fact line";
  const legacyId = "feedc0de";
  await writeFile(join(recoveryDir, `${legacyId}.json`), JSON.stringify({
    kind: "update", id: legacyId, scope: "local", timestamp: "2026-12-19T10:00Z",
    memoId: fact, before: secondBefore, after: lineAfter, meta: secondMeta, afterMeta: secondMeta,
  }), "utf8");
  assert.equal((await restoreEntry(stores, legacyId))?.status, "restored");
  assert.equal(await readMemoryText(local), original.replace(lineAfter, secondBefore));
});
