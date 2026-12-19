import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import fs, {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serializeNote } from "../src/notes.ts";
import {
  appendEntry,
  entryId,
  forgetMemo,
  noteEntry,
  parseEntries,
  parseNote,
  readCatalogue,
  readMemo,
  readMemoryText,
  readNotes,
  readStoreRevision,
  resolveStores,
  restoreEntry,
  statMemory,
  supersedesIds,
  writeNote,
} from "../src/index.ts";

const meta = (id: string, rest = "") =>
  `<!-- 2026-12-20T00:00Z [${id}]${rest ? ` ${rest}` : ""} -->`;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-forget-memo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores = resolveStores(join(root, "project"), join(root, "global"), ".agents");
  await mkdir(stores.local.dir, { recursive: true });
  await mkdir(stores.global.dir, { recursive: true });
  return { root, stores, local: stores.local, global: stores.global };
}

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}

async function absent(path: string) {
  await assert.rejects(lstat(path), { code: "ENOENT" });
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(path: string): Promise<void> {
    for (const name of (await readdir(path)).sort()) {
      const child = join(path, name);
      const key = relative(root, child);
      const info = await lstat(child);
      if (info.isDirectory()) {
        result[key] = "directory";
        await walk(child);
      } else result[key] = (await readFile(child)).toString("base64");
    }
  }
  await walk(root);
  return result;
}

test("forgetMemo removes only the exact fact ID, keeping citing/superseding/metadata neighbors byte-identical, and undo restores it", async (t) => {
  const { stores, local } = await fixture(t);
  const idA = "aaaaaaaa";
  const metaA = "<!-- 2026-12-20T00:00Z [aaaaaaaa] pin -->";
  const lineA = "Target A fact with unicode café 笔记 and trailing";
  const blockA = `${metaA}\r\n${lineA}\t  \r\n`;
  const metaB = meta("bbbbbbbb");
  const lineB = `Cites [${idA}] and contains ${idA} in text.`;
  const metaC = meta("cccccccc", `supersedes ${idA} sticky`);
  const lineC = "Replacement fact still links to the old fact.";
  const metaD = `<!-- 2026-12-20T00:03Z [dddddddd] modified-${idA} tracked ${idA} -->`;
  const lineD = `Metadata-only mention ${idA} and [${idA}] without owning it.`;
  const leading = "Legacy fact without ID\t \r\n\r\n";
  const original = `${leading}${blockA}\r\n${metaB}\r\n${lineB}\r\n\r\n${metaC}\r\n${lineC}\r\n\r\n${metaD}\r\n${lineD}\r\n`;
  await put(local.memoryFile, original);
  assert.equal(await readStoreRevision(local), 0);

  const result = await forgetMemo(local, "AAAAAAAA");
  assert.equal(result.status, "forgotten");
  if (result.status !== "forgotten") return;
  assert.equal(result.recoveryId.length, 8);
  assert.equal(result.removed.length, 1);
  assert.deepEqual(result.removed[0], { meta: metaA, line: lineA });
  assert.equal(await readMemoryText(local), original.replace(blockA, ""));
  assert.equal(await readStoreRevision(local), 1);
  assert.equal((await readMemo(stores, idA)).status, "error");

  const remaining = parseEntries(await readMemoryText(local));
  assert.equal(remaining.length, 4, "legacy plus B, C and D remain");
  const linked = remaining.find((entry) => entryId(entry) === "cccccccc")!;
  assert.deepEqual(linked, { meta: metaC, line: lineC });
  assert.deepEqual(supersedesIds(linked), [idA], "the stale supersedes link stays readable");
  assert.equal((await statMemory(local)).superseded, 0);
  assert.deepEqual(remaining.find((entry) => entryId(entry) === "bbbbbbbb"),
    { meta: metaB, line: lineB });
  assert.deepEqual(remaining.find((entry) => entryId(entry) === "dddddddd"),
    { meta: metaD, line: lineD });

  const recordPath = join(local.recoveryDir, `${result.recoveryId}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.equal(record.kind, "forget");
  assert.equal(record.scope, "local");
  assert.deepEqual(record.entries, [{ meta: metaA, line: lineA }]);
  assert.deepEqual(record.notes, []);
  assert.equal(await readFile(join(local.recoveryDir, ".gitignore"), "utf8"), "*\n");

  const restored = await restoreEntry(stores, result.recoveryId);
  assert.equal(restored?.status, "restored");
  if (restored?.status === "restored") {
    assert.equal(restored.scope, "local");
    assert.deepEqual(restored.entries, [{ meta: metaA, line: lineA }]);
  }
  assert.equal(await readStoreRevision(local), 2);
  const afterRestore = await readMemoryText(local);
  assert.ok(afterRestore.includes(`${metaA}\n${lineA}\n`), "restored entry keeps exact metadata and line");
  assert.ok(afterRestore.includes(`${metaB}\r\n${lineB}`));
  assert.ok(afterRestore.includes(`${metaC}\r\n${lineC}`));
  assert.ok(afterRestore.includes(`${metaD}\r\n${lineD}`));
  assert.equal(parseEntries(afterRestore).filter((entry) => entryId(entry) === idA).length, 1);
  assert.equal(await restoreEntry(stores, result.recoveryId), null);
  assert.deepEqual(await readdir(local.recoveryDir), [".gitignore"]);
});

test("forgetMemo removes only the target entry block across CRLF, whitespace and no-final-newline edges", async (t) => {
  const { local } = await fixture(t);
  const prefix = "\tLegacy fact with leading tab  \r\n\r\n";
  const spacedMeta = "  <!-- 2026-12-20T00:00Z [13572468] tracked -->  ";
  const targetBlock = `${spacedMeta}\r\nTarget with odd spaces\t \r\n`;
  const suffix = "\r\n<!-- 2026-12-20T00:01Z [24681357] -->\r\nRemaining fact with \t internal and trailing   \r\n";
  await put(local.memoryFile, prefix + targetBlock + suffix);
  const middle = await forgetMemo(local, "13572468");
  assert.equal(middle.status, "forgotten");
  assert.equal(await readMemoryText(local), prefix + suffix);
  assert.equal(await readStoreRevision(local), 1);

  // Last entry without a final line ending.
  const lastBase = "Existing fact\r\n\r\n";
  const lastBlock = "<!-- 2026-12-20T00:02Z [9999aaaa] -->\r\nFinal fact without newline";
  await put(local.memoryFile, lastBase + lastBlock);
  const last = await forgetMemo(local, "9999AAAA");
  assert.equal(last.status, "forgotten");
  assert.equal(await readMemoryText(local), lastBase);
  assert.equal(await readStoreRevision(local), 2);

  // First entry starting at byte zero with LF endings.
  const firstBlock = "<!-- 2026-12-20T00:03Z [7777bbbb] -->\nFirst target\n";
  const rest = "<!-- 2026-12-20T00:04Z [8888cccc] -->\nSecond fact\n";
  await put(local.memoryFile, firstBlock + rest);
  const first = await forgetMemo(local, "7777bbbb");
  assert.equal(first.status, "forgotten");
  assert.equal(await readMemoryText(local), rest);
  assert.equal(await readStoreRevision(local), 3);
});

test("forgetMemo removes one note file and its MEMORY.md index entry, leaves nested Unicode siblings untouched, and restores exact bytes/mode", async (t) => {
  const { stores, local } = await fixture(t);
  const targetMeta = { description: "Unicode 笔记 note", id: "1234abcd" as const,
    created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
  const targetBody = "Detailed 笔记 body\r\n\r\nwith bytes\t\n";
  const targetRel = "notes/deep/2026-01-02-笔记.md";
  const targetPath = join(local.dir, targetRel);
  const targetText = serializeNote(targetMeta, targetBody);
  await put(targetPath, targetText);
  await chmod(targetPath, 0o640);

  const siblingMeta = { description: "邻居 note cites [1234abcd]", id: "8765fedc" as const,
    created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
  const siblingRel = "notes/deep/2026-01-02-邻居.md";
  const siblingPath = join(local.dir, siblingRel);
  const siblingText = serializeNote(siblingMeta, "Sibling body cites [1234abcd] and stays.\n");
  await put(siblingPath, siblingText);
  const rootSiblingPath = join(local.notesDir, "root.md");
  const rootSiblingText = serializeNote({ ...siblingMeta, id: "1111aaaa", description: "Root note" }, "Root body\n");
  await put(rootSiblingPath, rootSiblingText);

  const indexMeta = "<!-- 2026-01-02T01:02Z [1234abcd] -->";
  const indexLine = `#note [[${targetRel}]] Unicode 笔记 note`;
  const indexBlock = `${indexMeta}\r\n${indexLine}\r\n`;
  const otherMeta = "<!-- 2026-01-02T01:03Z [abcdef01] -->";
  const otherLine = "Fact citing [1234abcd] and 1234abcd text.";
  const original = `${indexBlock}\r\n${otherMeta}\r\n${otherLine}\r\n\t \r\n`;
  await put(local.memoryFile, original);

  const result = await forgetMemo(local, "1234ABCD");
  assert.equal(result.status, "forgotten");
  if (result.status !== "forgotten") return;
  const expectedEntry = noteEntry(targetRel, targetMeta);
  assert.deepEqual(result.removed, [expectedEntry]);
  await absent(targetPath);
  assert.equal(await readFile(siblingPath, "utf8"), siblingText);
  assert.equal(await readFile(rootSiblingPath, "utf8"), rootSiblingText);
  assert.equal(await readMemoryText(local), original.replace(indexBlock, ""));
  assert.equal(await readStoreRevision(local), 1);
  assert.equal((await readMemo(stores, "1234abcd")).status, "error");
  assert.equal((await readMemo(stores, "8765fedc")).status, "found");
  assert.equal((await readNotes(local)).length, 2);
  const catalogue = await readCatalogue(local);
  assert.doesNotMatch(catalogue, /Unicode 笔记 note/);
  assert.match(catalogue, /邻居 note cites \[1234abcd\]/);

  const record = JSON.parse(await readFile(join(local.recoveryDir, `${result.recoveryId}.json`), "utf8"));
  assert.equal(record.kind, "forget");
  assert.deepEqual(record.entries, [expectedEntry]);
  assert.deepEqual(record.notes, [{ rel: targetRel, text: targetText, mode: 0o640 }]);

  const mask = process.umask(0o077);
  try {
    const restored = await restoreEntry(stores, result.recoveryId);
    assert.equal(restored?.status, "restored");
    if (restored?.status === "restored") assert.deepEqual(restored.entries, [expectedEntry]);
  } finally { process.umask(mask); }
  assert.equal(await readFile(targetPath, "utf8"), targetText);
  assert.equal((await stat(targetPath)).mode & 0o777, 0o640);
  assert.equal(await readFile(siblingPath, "utf8"), siblingText);
  assert.equal(await readFile(rootSiblingPath, "utf8"), rootSiblingText);
  assert.equal(await readMemoryText(local), original.replace(indexBlock, ""),
    "restoring the note file derives its catalogue entry without rewriting the fact index");
  const after = await readCatalogue(local);
  assert.match(after, /#note \[\[notes\/deep\/2026-01-02-笔记\.md\]\] Unicode 笔记 note/);
  assert.match(after, /Fact citing \[1234abcd\]/);
  assert.equal(await readStoreRevision(local), 2);
});

test("forgetMemo removes an unindexed note without touching MEMORY.md or sibling notes, and restore recovers it", async (t) => {
  const { stores, local } = await fixture(t);
  const originalMemory = "<!-- 2026-01-01T00:00Z [feedface] -->\r\nExisting fact\t\r\n";
  await put(local.memoryFile, originalMemory);
  const note = await writeNote(local, "Standalone note", "Original body line.");
  const sibling = await writeNote(local, "Sibling note", `Cites [${note.id}] in its body.`);
  const noteText = await readFile(note.notePath!, "utf8");
  const siblingText = await readFile(sibling.notePath!, "utf8");
  const beforeRevision = await readStoreRevision(local);

  const result = await forgetMemo(local, note.id!);
  assert.equal(result.status, "forgotten");
  if (result.status !== "forgotten") return;
  await absent(note.notePath!);
  assert.equal(await readFile(sibling.notePath!, "utf8"), siblingText);
  assert.equal(await readMemoryText(local), originalMemory);
  assert.equal(await readStoreRevision(local), beforeRevision + 1);
  assert.deepEqual(await readNotes(local), [{
    entry: noteEntry(sibling.noteRel!, parseNote(siblingText)!.metadata),
    rel: sibling.noteRel,
    path: sibling.notePath,
    metadata: parseNote(siblingText)!.metadata,
  }]);

  const restored = await restoreEntry(stores, result.recoveryId);
  assert.equal(restored?.status, "restored");
  assert.equal(await readFile(note.notePath!, "utf8"), noteText);
  assert.equal(await readMemoryText(local), originalMemory);
  assert.equal(await readStoreRevision(local), beforeRevision + 2);
});

test("forgetMemo removes an orphaned note index entry and undo restores that exact line", async (t) => {
  const { stores, local } = await fixture(t);
  const orphanMeta = "<!-- 2026-12-20T00:00Z [deadbeef] -->";
  const orphanLine = "#note [[notes/missing.md]] Missing note";
  const other = `${meta("facefeed")}\r\nOther fact\r\n`;
  const original = `${orphanMeta}\r\n${orphanLine}\r\n\r\n${other}`;
  await put(local.memoryFile, original);

  const result = await forgetMemo(local, "deadbeef");
  assert.equal(result.status, "forgotten");
  if (result.status !== "forgotten") return;
  assert.deepEqual(result.removed, [{ meta: orphanMeta, line: orphanLine }]);
  assert.equal(await readMemoryText(local), `\r\n${other}`);
  assert.equal(await readStoreRevision(local), 1);
  const record = JSON.parse(await readFile(join(local.recoveryDir, `${result.recoveryId}.json`), "utf8"));
  assert.equal(record.notes, undefined);
  assert.equal((await restoreEntry(stores, result.recoveryId))?.status, "restored");
  assert.ok((await readMemoryText(local)).includes(`${orphanMeta}\n${orphanLine}\n`));
  assert.equal(await readStoreRevision(local), 2);
});

test("forgetMemo refuses duplicate IDs as ambiguous without changing files or revision", async (t) => {
  const { root, local } = await fixture(t);
  const duplicateMeta = "<!-- 2026-12-20T00:00Z [abcdef12] -->";
  await put(local.memoryFile,
    `${duplicateMeta}\r\nFirst fact\r\n\r\n${duplicateMeta}\r\nSecond fact\r\n\r\n${meta("12345678")}\r\nKeep\r\n`);
  let before = await snapshot(root);
  let result = await forgetMemo(local, "ABCDEF12");
  assert.equal(result.status, "error");
  if (result.status === "error") assert.match(result.message, /Ambiguous memo ID: abcdef12/);
  assert.deepEqual(result.removed, []);
  assert.equal(result.recoveryId, null);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(await readStoreRevision(local), 0);

  // A fact and a note sharing one ID are ambiguous too.
  const noteText = serializeNote({ description: "Duplicate note", id: "abcdef12",
    created: "2026-12-20T00:00Z", modified: "2026-12-20T00:00Z" }, "Body\n");
  const notePath = join(local.notesDir, "dup.md");
  await put(notePath, noteText);
  before = await snapshot(root);
  result = await forgetMemo(local, "abcdef12");
  assert.equal(result.status, "error");
  if (result.status === "error") assert.match(result.message, /Ambiguous memo ID/);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(await readStoreRevision(local), 0);

  // Two note files sharing an ID are ambiguous as well.
  await put(local.memoryFile, meta("12345678") + "\nKeep\n");
  const secondNotePath = join(local.notesDir, "dup2.md");
  await put(secondNotePath, noteText);
  before = await snapshot(root);
  result = await forgetMemo(local, "abcdef12");
  assert.equal(result.status, "error");
  if (result.status === "error") assert.match(result.message, /Ambiguous memo ID/);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(await readStoreRevision(local), 0);
});

test("forgetMemo validates malformed and unknown IDs, and metadata or text mentions never match as IDs", async (t) => {
  const { root, stores, local } = await fixture(t);
  // Absent store directory: missing and malformed never create anything.
  const absentStore = resolveStores(join(root, "absent-project"), join(root, "absent-global"), ".agents").local;
  let result = await forgetMemo(absentStore, "deadbeef");
  assert.equal(result.status, "error");
  if (result.status === "error") assert.equal(result.message, "No entry or note with id deadbeef.");
  await absent(absentStore.dir);

  const mentionOnly = `<!-- 2026-12-20T00:00Z [bbbbbbbb] modified-aaaaaaaa tracked aaaaaaaa [aaaaaaaa]x -->`;
  const line = "Text cites [aaaaaaaa] and contains aaaaaaaa but owns bbbbbbbb.";
  await put(local.memoryFile, `${mentionOnly}\r\n${line}\r\n`);
  const before = await snapshot(root);

  for (const malformed of ["", "deadbee", "deadbeef0", "zzzzzzzz", "1234abcd ", "[deadbeef]", "../deadbeef", 42 as unknown as string]) {
    result = await forgetMemo(local, malformed);
    assert.equal(result.status, "error", JSON.stringify(malformed));
    if (result.status === "error") assert.match(result.message, /Invalid memo ID/);
    assert.deepEqual(await snapshot(root), before);
  }
  result = await forgetMemo(local, "AAAAAAAA");
  assert.equal(result.status, "error");
  if (result.status === "error") assert.equal(result.message, "No entry or note with id aaaaaaaa.");
  assert.deepEqual(await snapshot(root), before);
  assert.equal(await readStoreRevision(local), 0);
  assert.equal(existsSync(local.recoveryDir), false);
  const found = await readMemo(stores, "bbbbbbbb");
  assert.equal(found.status, "found");
  if (found.status === "found") assert.equal(found.entry.line, line);
});

test("forgetMemo waits on the note queue, snapshots the latest body, and holds the store lock while waiting", async (t) => {
  const { stores, local } = await fixture(t);
  const note = await writeNote(local, "Queued note target", "Original body");
  const path = note.notePath!;
  const parsed = parseNote(await readFile(path, "utf8"))!;
  const latest = serializeNote({ ...parsed.metadata, modified: "2099-01-01T00:00:00Z" },
    "Latest queued body must be what undo restores.\r\n");
  const beforeRevision = await readStoreRevision(local);
  const calls: string[] = [];
  const tails = new Map<string, Promise<unknown>>();
  const queue = <T>(queuedPath: string, operation: () => Promise<T>): Promise<T> => {
    calls.push(queuedPath);
    const next = (tails.get(queuedPath) ?? Promise.resolve()).then(operation);
    tails.set(queuedPath, next.catch(() => undefined));
    return next;
  };
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolveGate) => { releaseGate = resolveGate; });
  let enteredGate!: () => void;
  const entered = new Promise<void>((resolveEntered) => { enteredGate = resolveEntered; });
  const ordinaryEdit = queue(path, async () => {
    enteredGate();
    await gate;
    await writeFile(path, latest, "utf8");
  });
  await entered;

  let forgetSettled = false;
  const forgetting = forgetMemo(local, note.id!, queue).finally(() => { forgetSettled = true; });
  void forgetting.catch(() => {});
  for (let i = 0; i < 200 && calls.length < 2 && !forgetSettled; i++) await delay(5);
  assert.deepEqual(calls, [path, path]);
  assert.equal(forgetSettled, false);
  assert.equal(await readStoreRevision(local), beforeRevision);

  let appendSettled = false;
  const appending = appendEntry(local, "Concurrent append while forget waits")
    .finally(() => { appendSettled = true; });
  await delay(50);
  assert.equal(appendSettled, false, "append must wait behind the held store lock");
  assert.equal(await readStoreRevision(local), beforeRevision);
  assert.equal(await readFile(path, "utf8"), serializeNote(parsed.metadata, "Original body\n"));

  releaseGate();
  await ordinaryEdit;
  const [forgotten, appended] = await Promise.all([forgetting, appending]);
  assert.equal(forgotten.status, "forgotten");
  if (forgotten.status !== "forgotten") return;
  assert.equal(appended.duplicate, false);
  await absent(path);
  assert.equal(await readStoreRevision(local), beforeRevision + 2);
  const record = JSON.parse(await readFile(join(local.recoveryDir, `${forgotten.recoveryId}.json`), "utf8"));
  assert.equal(record.notes[0].text, latest);
  assert.match(await readMemoryText(local), /Concurrent append while forget waits/);

  assert.equal((await restoreEntry(stores, forgotten.recoveryId, queue))?.status, "restored");
  assert.equal(await readFile(path, "utf8"), latest);
});

test("forgetMemo publish failure leaves data, revision and recovery records unchanged", async (t) => {
  const { root, local } = await fixture(t);
  const target = "<!-- 2026-12-20T00:00Z [cafe0001] -->\r\nTarget fact\r\n";
  const rest = "\r\n<!-- 2026-12-20T00:00Z [cafe0002] -->\r\nKeep this\t \r\n";
  await put(local.memoryFile, target + rest);
  await put(join(local.recoveryDir, ".gitignore"), "*\n");
  const before = await snapshot(root);
  const failure = new Error("simulated interrupted recovery write");
  const realWrite = fs.writeFile;
  const mock = t.mock.method(fs, "writeFile", (async (path, data, options) => {
    if (typeof path === "string" && path.startsWith(local.recoveryDir) && path.includes(".json.")) {
      await realWrite(path, "partial", options);
      throw failure;
    }
    return realWrite(path, data, options);
  }) as typeof fs.writeFile);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  await assert.rejects(forgetMemo(local, "cafe0001"), (error: unknown) => error === failure);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(await snapshot(root), before);
  assert.equal(await readStoreRevision(local), 0);
  assert.deepEqual(await readdir(local.recoveryDir), [".gitignore"]);
  assert.equal(existsSync(join(local.dir, ".lock")), false);

  // A later attempt succeeds with the exact same removal bytes.
  const result = await forgetMemo(local, "cafe0001");
  assert.equal(result.status, "forgotten");
  assert.equal(await readMemoryText(local), rest);
  assert.equal(await readStoreRevision(local), 1);
});


test("forgetMemo refuses a notes directory swapped to an outside symlink in the note queue", async (t) => {
  const { root, local } = await fixture(t);
  const note = await writeNote(local, "Symlink swap sentinel", "Inside private body");
  const original = await readFile(note.notePath!, "utf8");
  const name = note.noteRel!.slice("notes/".length);
  const outside = join(root, "outside-notes");
  await mkdir(outside, { recursive: true });
  const outsideFile = join(outside, name);
  await writeFile(outsideFile, "OUTSIDE SECRET MUST SURVIVE\n", "utf8");
  const backup = join(local.dir, "notes-backup");
  let swapped = false;
  const queue = async <T>(_path: string, operation: () => Promise<T>): Promise<T> => {
    if (!swapped) {
      swapped = true;
      await rename(local.notesDir, backup);
      await symlink(outside, local.notesDir);
    }
    return operation();
  };
  const beforeRevision = await readStoreRevision(local);
  const result = await forgetMemo(local, note.id!, queue);
  assert.equal(swapped, true);
  assert.equal(result.status, "error");
  if (result.status === "error") assert.match(result.message, /symlink|unsafe|outside/i);
  assert.equal(await readFile(outsideFile, "utf8"), "OUTSIDE SECRET MUST SURVIVE\n");
  assert.deepEqual(await readdir(outside), [name]);
  assert.equal(await readFile(join(backup, name), "utf8"), original);
  assert.equal(await readStoreRevision(local), beforeRevision);
  assert.equal(existsSync(local.recoveryDir), false);
  await rm(local.notesDir);
  await rename(backup, local.notesDir);
});

test("forgetMemo rechecks the note path immediately before removal and rolls back after a queue-wait swap", async (t) => {
  const { root, stores, local } = await fixture(t);
  const note = await writeNote(local, "Late swap sentinel", "Late inside body");
  const original = await readFile(note.notePath!, "utf8");
  const name = note.noteRel!.slice("notes/".length);
  const outside = join(root, "late-outside");
  await mkdir(outside, { recursive: true });
  const outsideFile = join(outside, name);
  await writeFile(outsideFile, "LATE OUTSIDE SECRET\n", "utf8");
  const backup = join(local.dir, "late-notes-backup");
  let swapped = false;
  const realWrite = fs.writeFile;
  const mock = t.mock.method(fs, "writeFile", (async (path, data, options) => {
    if (!swapped && typeof path === "string" && path.startsWith(local.recoveryDir) &&
        path.includes(".json.")) {
      await realWrite(path, data, options);
      swapped = true;
      await rename(local.notesDir, backup);
      await symlink(outside, local.notesDir);
      return;
    }
    return realWrite(path, data, options);
  }) as typeof fs.writeFile);
  syncBuiltinESMExports();
  try {
    const beforeRevision = await readStoreRevision(local);
    await assert.rejects(forgetMemo(local, note.id!), /symlink|unsafe|outside/i);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(swapped, true);
    assert.equal(await readFile(outsideFile, "utf8"), "LATE OUTSIDE SECRET\n");
    assert.deepEqual(await readdir(outside), [name]);
    assert.equal(await readStoreRevision(local), beforeRevision);
    const json = (await readdir(local.recoveryDir)).filter((file) => file.endsWith(".json"));
    assert.deepEqual(json, []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (swapped) {
      await rm(local.notesDir);
      await rename(backup, local.notesDir);
    }
  }
  assert.equal(await readFile(note.notePath!, "utf8"), original);
  assert.equal((await readMemo(stores, note.id!)).status, "found");
});

test("forgetMemo note removal permission failure keeps the index, note, revision and recovery clean", async (t) => {
  const { local } = await fixture(t);
  const noteMeta = { description: "Locked note", id: "1234abcd" as const,
    created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
  const noteText = serializeNote(noteMeta, "Locked body\n");
  const noteRel = "notes/locked.md";
  const notePath = join(local.dir, noteRel);
  await put(notePath, noteText);
  const indexMeta = "<!-- 2026-01-02T01:02Z [1234abcd] -->";
  const indexLine = `#note [[${noteRel}]] Locked note`;
  const other = "<!-- 2026-01-02T01:03Z [abcdef01] -->";
  const original = `${indexMeta}\r\n${indexLine}\r\n\r\n${other}\r\nKeep fact\r\n`;
  await put(local.memoryFile, original);
  await chmod(local.notesDir, 0o500);
  try {
    await assert.rejects(forgetMemo(local, "1234abcd"), /EACCES|EPERM|permission/i);
  } finally {
    await chmod(local.notesDir, 0o700);
  }
  assert.equal(await readMemoryText(local), original);
  assert.equal(await readFile(notePath, "utf8"), noteText);
  assert.equal(await readStoreRevision(local), 0);
  const recoveryFiles = existsSync(local.recoveryDir) ? await readdir(local.recoveryDir) : [];
  assert.deepEqual(recoveryFiles.filter((file) => file.endsWith(".json")), []);
});

test("forgetMemo failure replacing MEMORY.md after note removal restores the note and removes the recovery record", async (t) => {
  const { root, local } = await fixture(t);
  const noteMeta = { description: "Rollback note", id: "2468ace0" as const,
    created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
  const noteText = serializeNote(noteMeta, "Rollback body\r\n");
  const noteRel = "notes/rollback.md";
  const notePath = join(local.dir, noteRel);
  await put(notePath, noteText);
  await chmod(notePath, 0o640);
  const indexMeta = "<!-- 2026-01-02T01:02Z [2468ace0] -->";
  const original = `${indexMeta}\r\n#note [[${noteRel}]] Rollback note\r\n`;
  await put(local.memoryFile, original);
  const before = await snapshot(root);
  const failure = new Error("simulated memory replacement failure");
  const realRename = fs.rename;
  let intercepted = false;
  const mock = t.mock.method(fs, "rename", (async (from, to) => {
    if (!intercepted && to === local.memoryFile) {
      intercepted = true;
      throw failure;
    }
    return realRename(from, to);
  }) as typeof fs.rename);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(forgetMemo(local, "2468ace0"), (error: unknown) => error === failure);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(intercepted, true);
  assert.equal(await readFile(notePath, "utf8"), noteText);
  assert.equal((await stat(notePath)).mode & 0o777, 0o640);
  assert.equal(await readMemoryText(local), original);
  assert.equal(await readStoreRevision(local), 0);
  const recoveryFiles = existsSync(local.recoveryDir) ? await readdir(local.recoveryDir) : [];
  assert.deepEqual(recoveryFiles.filter((file) => file.endsWith(".json")), []);
  assert.deepEqual((await snapshot(root))[relative(root, "project/.agents/memory/.revision")], undefined);
});

for (const [label, filename] of [
  ["backslash", "notes/bad\\name.md"],
  ["newline", "notes/bad\nname.md"],
  ["closing-brackets", "notes/bad]]name.md"],
] as const) {
  test(`forgetMemo refuses unsafe note reference (${label}) without deleting or recording it`, async (t) => {
    const { local } = await fixture(t);
    const metadata = { description: `Unsafe ${label} note`, id: "2468bdf0" as const,
      created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
    const path = join(local.dir, filename);
    const text = serializeNote(metadata, "Unsafe body stays\n");
    await put(path, text);
    assert.equal((await readNotes(local)).length, 1);
    const result = await forgetMemo(local, "2468bdf0");
    assert.equal(result.status, "error");
    if (result.status === "error") assert.match(result.message, /Unsafe note reference/);
    assert.equal(await readFile(path, "utf8"), text);
    assert.equal(await readStoreRevision(local), 0);
    assert.equal(existsSync(local.recoveryDir), false);
  });
}

test("forgetMemo refuses a note whose MEMORY.md index entry carries a different memo ID", async (t) => {
  const { root, local } = await fixture(t);
  const noteMeta = { description: "Mismatch note", id: "1234abcd" as const,
    created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
  const noteRel = "notes/mismatch.md";
  const notePath = join(local.dir, noteRel);
  const noteText = serializeNote(noteMeta, "Mismatch body\n");
  await put(notePath, noteText);
  const wrongMeta = "<!-- 2026-01-02T01:02Z [8765fedc] -->";
  const indexLine = `#note [[${noteRel}]] Mismatch note`;
  const original = `${wrongMeta}\r\n${indexLine}\r\n\r\n${meta("abcdef01")}\r\nKeep fact\r\n`;
  await put(local.memoryFile, original);
  const before = await snapshot(root);
  const result = await forgetMemo(local, "1234abcd");
  assert.equal(result.status, "error");
  if (result.status === "error") assert.match(result.message, /different memo ID|refusing/i);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(await readStoreRevision(local), 0);
  assert.equal(existsSync(local.recoveryDir), false);
});

test("forgetMemo handles a note that vanishes while waiting in the note queue", async (t) => {
  const { stores, local } = await fixture(t);
  const note = await writeNote(local, "Vanishing queue note", "Will vanish");
  const beforeRevision = await readStoreRevision(local);
  let vanished = false;
  const queue = async <T>(_path: string, operation: () => Promise<T>): Promise<T> => {
    if (!vanished) {
      vanished = true;
      await rm(note.notePath!);
    }
    return operation();
  };
  const result = await forgetMemo(local, note.id!, queue);
  assert.equal(vanished, true);
  assert.equal(result.status, "error");
  if (result.status === "error") assert.equal(result.message, `No entry or note with id ${note.id}.`);
  assert.equal(await readStoreRevision(local), beforeRevision);
  assert.equal(existsSync(local.recoveryDir), false);
  assert.equal((await readMemo(stores, note.id!)).status, "error");
});

test("restoreEntry completes a retained forget record when note removal succeeded but index rollback failed", async (t) => {
  const { stores, local } = await fixture(t);
  const noteMeta = { description: "Crash window note", id: "13579bdf" as const,
    created: "2026-01-02T01:02Z", modified: "2026-01-02T01:02Z" };
  const noteText = serializeNote(noteMeta, "Crash window body\r\n");
  const noteRel = "notes/crash-window.md";
  const notePath = join(local.dir, noteRel);
  await put(notePath, noteText);
  await chmod(notePath, 0o640);
  const indexMeta = "<!-- 2026-01-02T01:02Z [13579bdf] -->";
  const originalMemory = `${indexMeta}\r\n#note [[${noteRel}]] Crash window note\r\n\r\n${
    meta("abcdef01")}\r\nKeep fact\r\n`;
  await put(local.memoryFile, originalMemory);

  const failure = new Error("simulated MEMORY.md replacement failure");
  const realRename = fs.rename;
  const realLink = fs.link;
  let renameFailed = false;
  let rollbackFailed = false;
  const renameMock = t.mock.method(fs, "rename", (async (from, to) => {
    if (!renameFailed && to === local.memoryFile) {
      renameFailed = true;
      throw failure;
    }
    return realRename(from, to);
  }) as typeof fs.rename);
  const linkMock = t.mock.method(fs, "link", (async (source, destination) => {
    if (!rollbackFailed && destination === notePath) {
      rollbackFailed = true;
      throw new Error("simulated note rollback failure");
    }
    return realLink(source, destination);
  }) as typeof fs.link);
  syncBuiltinESMExports();
  try {
    await assert.rejects(forgetMemo(local, "13579bdf"), (error: unknown) => error === failure);
  } finally {
    renameMock.mock.restore();
    linkMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(renameFailed, true);
  assert.equal(rollbackFailed, true);
  await absent(notePath);
  assert.equal(await readMemoryText(local), originalMemory);
  assert.equal(await readStoreRevision(local), 0);
  const recoveryFiles = (await readdir(local.recoveryDir)).filter((file) => file.endsWith(".json"));
  assert.equal(recoveryFiles.length, 1);
  const recoveryId = recoveryFiles[0].slice(0, -".json".length);

  const restored = await restoreEntry(stores, recoveryId);
  assert.equal(restored?.status, "restored");
  assert.equal(await readFile(notePath, "utf8"), noteText);
  assert.equal((await stat(notePath)).mode & 0o777, 0o640);
  assert.equal(await readMemoryText(local), originalMemory, "existing index line is not duplicated");
  assert.equal((await readMemo(stores, "13579bdf")).status, "found");
  assert.equal(await readStoreRevision(local), 1);
  assert.deepEqual((await readdir(local.recoveryDir)).filter((file) => file.endsWith(".json")), []);
});

for (const [label, line] of [
  ["backslash", "#note [[notes/bad\\\\name.md]] Unsafe orphan reference"],
  ["closing-brackets", "#note [[notes/bad]]name.md]] Unsafe orphan reference"],
] as const) {
  test(`forgetMemo refuses an orphan note reference with an unsafe path (${label})`, async (t) => {
    const { root, local } = await fixture(t);
    const original = `${meta("aaaa1111")}\r\n${line}\r\n\r\n${meta("bbbb2222")}\r\nKeep fact\r\n`;
    await put(local.memoryFile, original);
    const before = await snapshot(root);
    const result = await forgetMemo(local, "aaaa1111");
    assert.equal(result.status, "error");
    if (result.status === "error") assert.match(result.message, /Unsafe note reference|refusing/i);
    assert.deepEqual(await snapshot(root), before);
    assert.equal(await readStoreRevision(local), 0);
    assert.equal(existsSync(local.recoveryDir), false);
  });
}

for (const [label, block] of [
  ["fact line", `${meta("abc12345")}\nFact with lone \r carriage return.\n`],
  ["metadata", "<!-- 2026-12-20T00:00Z [abc12345] bad\rtext -->\nMetadata with lone carriage return.\n"],
] as const) {
  test(`forgetMemo refuses an entry that cannot round-trip through recovery (${label})`, async (t) => {
    const { root, local } = await fixture(t);
    const keep = `${meta("fedcba98")}\r\nKeep fact\r\n`;
    const original = `${block}\r\n${keep}`;
    await put(local.memoryFile, original);
    const before = await snapshot(root);
    const result = await forgetMemo(local, "abc12345");
    assert.equal(result.status, "error");
    if (result.status === "error") assert.match(result.message, /Unsafe memo entry|refusing/i);
    assert.deepEqual(await snapshot(root), before);
    assert.equal(await readStoreRevision(local), 0);
    assert.equal(existsSync(local.recoveryDir), false);
  });
}
