import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import fs, {
  lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseNote } from "../src/notes.ts";
import {
  acquireStoreLock,
  appendEntry,
  forgetEntries,
  parseEntries,
  pinEntry,
  readCatalogue,
  readMemo,
  readMemoryText,
  readNotes,
  readStoreRevision,
  readStoreSnapshot,
  resolveStores,
  restoreEntry,
  statMemory,
  StoreLockError,
  StoreRevisionError,
  updateMemo,
  withStoreMutation,
  writeNote,
  writeStoreRevision,
  REVISION_FILE,
  type StorePaths,
} from "../src/store.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-coordination-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores = resolveStores(join(root, "project"), join(root, "global"), ".agents");
  return { root, stores, store: stores.local };
}

async function absent(path: string) {
  await assert.rejects(lstat(path), { code: "ENOENT" });
}

function mockFs<K extends "writeFile" | "rename">(
  t: TestContext, name: K, implementation: typeof fs[K],
) {
  const mock = t.mock.method(fs, name, implementation);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test("store revision: missing sidecar is 0 for legacy stores, reads create nothing, first mutation writes 1", async (t) => {
  const { store } = await fixture(t);
  assert.equal(await readStoreRevision(store), 0);
  assert.equal((await statMemory(store)).revision, 0);
  assert.equal((await readStoreSnapshot(store)).revision, 0);
  await absent(store.dir);
  await absent(join(store.dir, REVISION_FILE));

  await mkdir(store.dir, { recursive: true });
  const marker = '{"version":1}\n';
  await writeFile(join(store.dir, "remember.json"), marker);
  const mask = process.umask(0o000);
  try {
    const added = await appendEntry(store, "First committed fact");
    assert.equal(added.duplicate, false);
  } finally { process.umask(mask); }
  assert.equal(await readStoreRevision(store), 1);
  assert.equal(await readFile(join(store.dir, REVISION_FILE), "utf8"), "1\n");
  assert.equal((await lstat(join(store.dir, REVISION_FILE))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(store.dir, "remember.json"), "utf8"), marker);
  assert.equal((await statMemory(store)).revision, 1);
  assert.deepEqual((await readdir(store.dir)).sort(), [REVISION_FILE, "MEMORY.md", "remember.json"].sort());
});

test("store revision: only committed state changes bump exactly once", async (t) => {
  const { stores, store } = await fixture(t);
  const fact = await appendEntry(store, "Durable fact for revision counting");
  assert.equal(await readStoreRevision(store), 1);

  // Reads, duplicates, no-ops, errors and absent ids do not bump.
  await readCatalogue(store);
  await readMemo(stores, fact.id);
  await statMemory(store);
  await readStoreSnapshot(store);
  assert.equal((await appendEntry(store, "durable   FACT for revision counting")).duplicate, true);
  assert.equal((await appendEntry(store, " \t\n ")).line, "");
  assert.equal((await updateMemo(store, fact.id, " Durable\t fact for revision counting ")).status, "unchanged");
  assert.equal((await updateMemo(store, fact.id, "x".repeat(301))).status, "error");
  assert.equal((await updateMemo(store, "12345678", "Missing")).status, "error");
  assert.equal((await forgetEntries(store, "no such text")).recoveryId, null);
  assert.equal(await restoreEntry(stores, "deadbeef"), null);
  assert.equal((await pinEntry(store, "deadbeef", true)).status, "error");
  assert.equal(await readStoreRevision(store), 1);

  // New note bumps once; duplicate note does not.
  const note = await writeNote(store, "Revision note title", "Original note body");
  assert.equal(note.duplicate, false);
  assert.equal(await readStoreRevision(store), 2);
  assert.equal((await writeNote(store, "Revision note title", "Duplicate must not write")).duplicate, true);
  assert.equal(await readStoreRevision(store), 2);

  // Pin token changes bump once each; repeated pin/unpin do not.
  assert.equal((await pinEntry(store, fact.id, true)).status, "updated");
  assert.equal(await readStoreRevision(store), 3);
  assert.equal((await pinEntry(store, fact.id, true)).status, "unchanged");
  assert.equal(await readStoreRevision(store), 3);
  assert.equal((await pinEntry(store, fact.id, false)).status, "updated");
  assert.equal(await readStoreRevision(store), 4);
  assert.equal((await pinEntry(store, fact.id, false)).status, "unchanged");
  assert.equal(await readStoreRevision(store), 4);

  // Updating writes one bump, restoring that update one more, second restore none.
  const updated = await updateMemo(store, fact.id, "Revised durable fact");
  assert.equal(updated.status, "updated");
  if (updated.status !== "updated") return;
  assert.equal(await readStoreRevision(store), 5);
  assert.equal((await restoreEntry(stores, updated.recoveryId))?.status, "restored");
  assert.equal(await readStoreRevision(store), 6);
  assert.equal(await restoreEntry(stores, updated.recoveryId), null);
  assert.equal(await readStoreRevision(store), 6);

  // Forget removing entries bumps once; repeat matches nothing.
  const forgotten = await forgetEntries(store, "Revision note title");
  assert.ok(forgotten.recoveryId);
  assert.equal(forgotten.removed.length, 1);
  assert.equal(await readStoreRevision(store), 7);
  assert.equal((await forgetEntries(store, "Revision note title")).recoveryId, null);
  assert.equal(await readStoreRevision(store), 7);

  // Restoring the deletion bumps once; repeating is a null lookup.
  assert.equal((await restoreEntry(stores, forgotten.recoveryId!))?.status, "restored");
  assert.equal(await readStoreRevision(store), 8);
  assert.equal(await restoreEntry(stores, forgotten.recoveryId!), null);
  assert.equal(await readStoreRevision(store), 8);
  assert.equal((await statMemory(store)).revision, 8);
});

test("pinEntry: preserves unknown metadata tokens and unrelated bytes, with exact pin changes", async (t) => {
  const { root, store } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  const plain = "<!-- 2026-12-11T19:32Z [037433a2] modified 2026-12-12T01:00Z sticky -->";
  const pinned = "<!-- 2026-12-11T19:32Z [037433a2] modified 2026-12-12T01:00Z sticky pin -->";
  const other = "<!-- 2026-01-01T00:00Z [11112222] -->";
  const original = `${plain}\r\nTarget fact bytes\r\n\r\n${other}\r\nOther fact\r\n`;
  await writeFile(store.memoryFile, original);
  assert.equal(await readStoreRevision(store), 0);

  const on = await pinEntry(store, "037433A2", true);
  assert.equal(on.status, "updated");
  if (on.status === "updated") {
    assert.equal(on.pinned, true);
    assert.equal(on.entry.meta, pinned);
  }
  assert.equal(await readMemoryText(store), `${pinned}\r\nTarget fact bytes\r\n\r\n${other}\r\nOther fact\r\n`);
  assert.equal(await readStoreRevision(store), 1);

  assert.equal((await pinEntry(store, "037433a2", true)).status, "unchanged");
  assert.equal(await readStoreRevision(store), 1);

  const off = await pinEntry(store, "037433a2", false);
  assert.equal(off.status, "updated");
  if (off.status === "updated") assert.equal(off.pinned, false);
  assert.equal(await readMemoryText(store), original);
  assert.equal(await readStoreRevision(store), 2);
  assert.equal((await pinEntry(store, "037433a2", false)).status, "unchanged");
  assert.equal(await readStoreRevision(store), 2);

  await writeFile(store.memoryFile, `<!-- no id here -->\nLegacy fact without an id\n`);
  assert.equal((await pinEntry(store, "abcdef01", true)).status, "error");
  assert.equal(await readStoreRevision(store), 2);
});

test("store revision: malformed or symlinked sidecars fail clearly and are never reset", async (t) => {
  const { root, store } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  await writeFile(store.memoryFile, "Existing fact\n");
  const revisionPath = join(store.dir, REVISION_FILE);
  await writeFile(revisionPath, "not-a-number\n");

  await assert.rejects(readStoreRevision(store), (error: unknown) =>
    error instanceof StoreRevisionError && /Malformed/.test(error.message));
  await assert.rejects(statMemory(store), StoreRevisionError);
  await assert.rejects(writeStoreRevision(store, 5), StoreRevisionError);
  await assert.rejects(appendEntry(store, "Must not commit"), StoreRevisionError);
  assert.equal(await readFile(revisionPath, "utf8"), "not-a-number\n");
  assert.equal(await readMemoryText(store), "Existing fact\n");
  assert.deepEqual((await readdir(store.dir)).sort(), [REVISION_FILE, "MEMORY.md"].sort());

  await rm(revisionPath);
  const outside = join(root, "outside-revision");
  await writeFile(outside, "7\n");
  await symlink(outside, revisionPath);
  await assert.rejects(readStoreRevision(store), (error: unknown) =>
    error instanceof StoreRevisionError && /symlink/.test(error.message));
  await assert.rejects(writeStoreRevision(store, 8), StoreRevisionError);
  await assert.rejects(appendEntry(store, "Must not follow revision symlink"), StoreRevisionError);
  assert.equal(await readFile(outside, "utf8"), "7\n");
  assert.equal(await readMemoryText(store), "Existing fact\n");
});

test("readStoreSnapshot returns catalogue and matching revision", async (t) => {
  const { store } = await fixture(t);
  await appendEntry(store, "Snapshot fact one");
  await appendEntry(store, "Snapshot fact two");
  const note = await writeNote(store, "Snapshot note", "Snapshot body");
  const snapshot = await readStoreSnapshot(store);
  assert.equal(snapshot.revision, 3);
  assert.equal(snapshot.facts.length, 2);
  assert.equal(snapshot.notes.length, 1);
  assert.equal(snapshot.notes[0].rel, note.noteRel);
  assert.match(snapshot.text, /Snapshot fact one/);
  assert.match(snapshot.text, /Snapshot note/);
});

test("store lock: owner metadata, bounded timeout, release, and recursive lock refusal", async (t) => {
  const { store } = await fixture(t);
  const lockDir = join(store.dir, ".lock");
  const handle = await acquireStoreLock(store.dir, { timeoutMs: 1000, leaseMs: 5000, heartbeatMs: 1000 });
  const owner = JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8"));
  assert.equal(owner.token, handle.token);
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.hostname, hostname());
  assert.equal(typeof owner.acquiredAt, "string");
  assert.equal(typeof owner.heartbeatAt, "string");
  assert.ok(owner.bootId === undefined || typeof owner.bootId === "string");
  assert.ok(owner.processStart === undefined || typeof owner.processStart === "string");

  await assert.rejects(
    acquireStoreLock(store.dir, { timeoutMs: 120, leaseMs: 5000, pollMinMs: 5, pollMaxMs: 15 }),
    (error: unknown) => error instanceof StoreLockError && /Timed out/.test(error.message),
  );
  await handle.release();
  await absent(lockDir);

  await assert.rejects(
    withStoreMutation(store.dir, async () => {
      await withStoreMutation(store.dir, async () => undefined);
    }),
    (error: unknown) => error instanceof StoreLockError && /Recursive/.test(error.message),
  );
  await absent(lockDir);
});

test("store lock: stale detection for dead same-host pid, unknown host lease, and symlink refusal", async (t) => {
  const { root, store } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  const lockDir = join(store.dir, ".lock");
  const ownerPath = join(lockDir, "owner.json");
  const now = new Date();

  // Recent heartbeat from an unknown host is not stale yet.
  await mkdir(lockDir);
  await writeFile(ownerPath, JSON.stringify({
    version: 1, token: "foreign", pid: 123456, hostname: "another-host",
    acquiredAt: now.toISOString(), heartbeatAt: now.toISOString(),
  }));
  await assert.rejects(
    acquireStoreLock(store.dir, { timeoutMs: 120, leaseMs: 5000, pollMinMs: 5, pollMaxMs: 15 }),
    StoreLockError,
  );

  // Expired heartbeat from an unknown host is stale.
  const old = new Date(Date.now() - 10_000).toISOString();
  await writeFile(ownerPath, JSON.stringify({
    version: 1, token: "foreign", pid: 123456, hostname: "another-host",
    acquiredAt: old, heartbeatAt: old,
  }));
  let handle = await acquireStoreLock(store.dir, { timeoutMs: 1000, leaseMs: 500, heartbeatMs: 100 });
  await handle.release();

  // Dead pid on the same host is stale immediately and recovers its revision intent.
  await mkdir(store.dir, { recursive: true });
  await writeFile(store.memoryFile, "Stored fact\n");
  await writeFile(join(store.dir, REVISION_FILE), "1\n");
  await mkdir(lockDir);
  await writeFile(ownerPath, JSON.stringify({
    version: 1, token: "dead-owner", pid: 999_999_999, hostname: hostname(),
    acquiredAt: now.toISOString(), heartbeatAt: now.toISOString(),
    revisionIntent: { from: 1, to: 2, startedAt: now.toISOString() },
  }));
  handle = await acquireStoreLock(store.dir, { timeoutMs: 1000, leaseMs: 60_000 });
  assert.equal(await readStoreRevision(store), 2);
  await handle.release();
  await absent(lockDir);
  const leftovers = (await readdir(store.dir)).filter((name) => name.startsWith(".lock.stale."));
  assert.deepEqual(leftovers, []);

  // A symlinked lock path is refused without touching its target.
  const outside = join(root, "outside-lock");
  await mkdir(outside);
  await writeFile(join(outside, "keep"), "External bytes stay untouched\n");
  await symlink(outside, lockDir);
  await assert.rejects(
    acquireStoreLock(store.dir, { timeoutMs: 200 }),
    (error: unknown) => error instanceof StoreLockError && /not a directory/.test(error.message),
  );
  assert.equal(await readFile(join(outside, "keep"), "utf8"), "External bytes stay untouched\n");
});

test("store lock: release refuses to remove a lock whose token changed", async (t) => {
  const { store } = await fixture(t);
  const handle = await acquireStoreLock(store.dir, { leaseMs: 60_000, heartbeatMs: 60_000 });
  const ownerPath = join(store.dir, ".lock", "owner.json");
  const owner = JSON.parse(await readFile(ownerPath, "utf8"));
  owner.token = "someone-else";
  await writeFile(ownerPath, JSON.stringify(owner));
  await assert.rejects(handle.release(), (error: unknown) =>
    error instanceof StoreLockError && /no longer owned/.test(error.message));
  assert.ok((await lstat(join(store.dir, ".lock"))).isDirectory());
  assert.equal(JSON.parse(await readFile(ownerPath, "utf8")).token, "someone-else");
  await rm(join(store.dir, ".lock"), { recursive: true, force: true });
});

test("no deadlock with caller process-local queue: store queue first, then lock, then note queues", async (t) => {
  const { store } = await fixture(t);
  const tails = new Map<string, Promise<unknown>>();
  const paths: string[] = [];
  const queue = <T>(path: string, operation: () => Promise<T>): Promise<T> => {
    paths.push(path);
    const next = (tails.get(path) ?? Promise.resolve()).then(operation);
    tails.set(path, next.catch(() => undefined));
    return next;
  };
  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error("in-process queue deadlocked")), 5000);
    timer.unref?.();
  });
  const work = (async () => {
    const first = await Promise.all([
      queue(store.memoryFile, () => appendEntry(store, "Queued fact alpha")),
      queue(store.memoryFile, () => appendEntry(store, "Queued fact beta")),
      queue(store.memoryFile, () => writeNote(store, "Queued note title", "Queued note body")),
    ]);
    const factId = first[0].id!;
    const noteId = first[2].id!;
    const updated = await queue(store.memoryFile, () => updateMemo(store, factId, "Queued fact alpha updated", queue));
    assert.equal(updated.status, "updated");
    assert.equal((await queue(store.memoryFile, () => updateMemo(store, noteId, "Queued note body updated", queue))).status, "updated");
    const forgotten = await queue(store.memoryFile, () => forgetEntries(store, "Queued fact beta", queue));
    assert.ok(forgotten.recoveryId);
    return { first, updated, forgotten };
  })();
  const result = await Promise.race([work, timeout]);
  assert.equal(result.first[0].duplicate, false);
  assert.equal(result.first[1].duplicate, false);
  assert.equal(result.first[2].duplicate, false);
  // alpha append, beta append, note create, fact update, note update, forget = 6 commits.
  assert.equal(await readStoreRevision(store), 6);
  const entries = parseEntries(await readMemoryText(store));
  assert.ok(entries.some((entry) => entry.line === "Queued fact alpha updated"));
  assert.ok(!entries.some((entry) => entry.line === "Queued fact beta"));
  assert.equal(parseNote((await readNotes(store))[0] ? await readFile((await readNotes(store))[0].path, "utf8") : "")?.body, "Queued note body updated\n");
  // Note paths were queued after the store queue, never the store path twice.
  assert.ok(paths.every((path) => path === store.memoryFile || path.startsWith(store.notesDir)));
});

test("writeStoreRevision: concurrent calls serialize and never move backwards", async (t) => {
  const { store } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  const outcomes = await Promise.allSettled([
    writeStoreRevision(store, 5),
    writeStoreRevision(store, 3),
    writeStoreRevision(store, 7),
    writeStoreRevision(store, 4),
    writeStoreRevision(store, 6),
  ]);
  assert.equal(await readStoreRevision(store), 7);
  assert.ok(outcomes.some((outcome) => outcome.status === "fulfilled"));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") assert.ok(outcome.reason instanceof StoreRevisionError);
  }
  await assert.rejects(writeStoreRevision(store, 6), (error: unknown) =>
    error instanceof StoreRevisionError && /backwards/.test(error.message));
  assert.equal(await readStoreRevision(store), 7);
  assert.deepEqual((await readdir(store.dir)).sort(), [REVISION_FILE].sort());
});

test("readStoreSnapshot: waits for pending intent and rejects while pending intent remains", async (t) => {
  const { store } = await fixture(t);
  await appendEntry(store, "Snapshot base fact");
  const original = await readMemoryText(store);
  const handle = await acquireStoreLock(store.dir, { leaseMs: 60_000, heartbeatMs: 60_000 });
  await handle.beginRevisionIntent();
  const live = (async () => {
    await writeFile(store.memoryFile, original +
      "\n<!-- 2026-12-20T00:00Z [feedface] -->\nCommitted during snapshot read\n");
    await delay(50);
    await handle.completeRevisionIntent();
    await handle.release();
  })();
  const snapshot = await readStoreSnapshot(store, { maxAttempts: 100, retryDelayMs: 10 });
  await live;
  assert.equal(snapshot.revision, 2);
  assert.equal(snapshot.facts.length, 2);
  assert.equal(snapshot.facts[1].line, "Committed during snapshot read");

  const stuck = await acquireStoreLock(store.dir, { leaseMs: 60_000, heartbeatMs: 60_000 });
  await stuck.beginRevisionIntent();
  try {
    await assert.rejects(readStoreSnapshot(store, { maxAttempts: 3, retryDelayMs: 5 }), (error: unknown) =>
      error instanceof StoreRevisionError && /pending/.test(error.message));
    assert.equal(await readStoreRevision(store), 2);
  } finally {
    await stuck.clearRevisionIntent();
    await stuck.release();
  }
});

test("store lock: ownerless and malformed lock directories recover after the acquisition window", async (t) => {
  const { store } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  const lockDir = join(store.dir, ".lock");

  await mkdir(lockDir);
  let started = Date.now();
  let handle = await acquireStoreLock(store.dir, {
    timeoutMs: 1000, ownerGraceMs: 40, pollMinMs: 5, pollMaxMs: 15,
  });
  assert.ok(Date.now() - started < 1000);
  await handle.release();
  await absent(lockDir);

  await mkdir(lockDir);
  await writeFile(join(lockDir, "owner.json"), "{broken json\n");
  started = Date.now();
  handle = await acquireStoreLock(store.dir, {
    timeoutMs: 1000, ownerGraceMs: 40, pollMinMs: 5, pollMaxMs: 15,
  });
  assert.ok(Date.now() - started < 1000);
  await handle.release();
  await absent(lockDir);

  await mkdir(lockDir);
  started = Date.now();
  handle = await acquireStoreLock(store.dir, {
    timeoutMs: 1500, pollMinMs: 5, pollMaxMs: 15,
  });
  assert.ok(Date.now() - started < 1500, "default acquisition window must stay below the lock timeout");
  await handle.release();
  await absent(lockDir);
});

test("store lock: an old owner after takeover cannot clobber owner.json, intents, revision, or remove the new lock", async (t) => {
  const { store } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  const oldHandle = await acquireStoreLock(store.dir, { leaseMs: 60_000, heartbeatMs: 10 });
  await oldHandle.beginRevisionIntent();
  await delay(30);
  await rename(join(store.dir, ".lock"), join(store.dir, ".lock.stale.manual"));
  const newHandle = await acquireStoreLock(store.dir, { timeoutMs: 1000, leaseMs: 60_000, heartbeatMs: 60_000 });
  const ownerPath = join(store.dir, ".lock", "owner.json");
  const newOwnerBefore = await readFile(ownerPath, "utf8");
  await delay(50); // Give the old owner's heartbeat time to fail its ownership check.
  assert.equal(await readFile(ownerPath, "utf8"), newOwnerBefore);
  assert.equal(JSON.parse(newOwnerBefore).token, newHandle.token);

  await assert.rejects(oldHandle.beginRevisionIntent(), StoreLockError);
  await assert.rejects(oldHandle.completeRevisionIntent(), StoreLockError);
  await assert.rejects(oldHandle.clearRevisionIntent(), StoreLockError);
  await assert.rejects(oldHandle.release(), StoreLockError);
  assert.equal(await readFile(ownerPath, "utf8"), newOwnerBefore);
  assert.equal(await readStoreRevision(store), 0);
  assert.ok((await lstat(join(store.dir, ".lock"))).isDirectory());

  await newHandle.release();
  await absent(join(store.dir, ".lock"));
  await rm(join(store.dir, ".lock.stale.manual"), { recursive: true, force: true });
});

test("updateMemo: a failed publish removes its orphan recovery record and keeps the original revision", async (t) => {
  const { store } = await fixture(t);
  const fact = await appendEntry(store, "Original cleanup fact");
  const original = await readMemoryText(store);
  const failure = new Error("simulated memory replacement failure");
  const realRename = fs.rename;
  let intercepted = false;
  mockFs(t, "rename", (async (from, to) => {
    if (!intercepted && to === store.memoryFile) {
      intercepted = true;
      throw failure;
    }
    return realRename(from, to);
  }) as typeof fs.rename);
  await assert.rejects(updateMemo(store, fact.id!, "Updated cleanup fact"), (error: unknown) => error === failure);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(intercepted, true);
  assert.equal(await readMemoryText(store), original);
  assert.equal(await readStoreRevision(store), 1);
  const recoveryFiles = (await readdir(store.recoveryDir)).filter((name) => name.endsWith(".json"));
  assert.deepEqual(recoveryFiles, []);
});

test("updateMemo: a publish error stays primary when clearing intent also fails after lock loss", async (t) => {
  const { store } = await fixture(t);
  const fact = await appendEntry(store, "Original primary error fact");
  const original = await readMemoryText(store);
  const publishError = new Error("simulated publish failure before lock loss");
  const realWrite = fs.writeFile;
  const realRename = fs.rename;
  const movedLock = join(store.dir, ".lock.lost");
  let moved = false;
  mockFs(t, "writeFile", (async (path, data, options) => {
    if (typeof path === "string" && path.startsWith(join(store.recoveryDir, ".gitignore."))) {
      moved = true;
      await realRename(join(store.dir, ".lock"), movedLock);
      throw publishError;
    }
    return realWrite(path, data, options);
  }) as typeof fs.writeFile);
  await assert.rejects(updateMemo(store, fact.id!, "Must not publish"), (error: unknown) => error === publishError);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(moved, true);
  assert.equal(await readMemoryText(store), original);
  assert.equal(await readStoreRevision(store), 1);
  await absent(join(store.dir, ".lock"));
  await rm(movedLock, { recursive: true, force: true });
});
