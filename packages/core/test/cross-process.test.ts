import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseNote } from "../src/notes.ts";
import {
  appendEntry, parseEntries, readMemoryText, readNotes,
  readStoreRevision, readStoreSnapshot, resolveStores, updateMemo, writeNote, REVISION_FILE,
  type StorePaths,
} from "../src/store.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const distEntry = join(repoRoot, "packages/core/dist/index.js");
const srcEntry = join(repoRoot, "packages/core/src/index.ts");
// Child processes use the built package when available, matching what ships.
const coreEntry = existsSync(distEntry) ? distEntry : srcEntry;

const WORKER_SOURCE = `
import { existsSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const core = await import(pathToFileURL(process.env.CORE_ENTRY).href);
const cfg = JSON.parse(process.env.WORKER_INPUT);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stores = core.resolveStores(cfg.workspace, cfg.globalDir, cfg.dirName ?? ".agents");
const store = stores[cfg.scope ?? "local"];
const waitStart = async () => {
  if (typeof cfg.startAt === "number") while (Date.now() < cfg.startAt) await delay(5);
};
const marker = async (path) => { if (path) await writeFile(path, "ready", "utf8"); };
let paused = false;
const queue = async (path, operation) => {
  if (!paused && (!cfg.pauseOn || path === cfg.pauseOn)) {
    paused = true;
    await marker(cfg.readyPath);
    while (!existsSync(cfg.releasePath)) await delay(5);
  }
  return operation();
};

let output;
if (cfg.action === "append-one") {
  await waitStart();
  await marker(cfg.markerBefore);
  output = { result: await core.appendEntry(store, cfg.content) };
} else if (cfg.action === "append-loop") {
  await waitStart();
  const results = [];
  for (const content of cfg.contents) results.push(await core.appendEntry(store, content));
  output = { results };
} else if (cfg.action === "write-revision") {
  await waitStart();
  try {
    await core.writeStoreRevision(store, cfg.revision);
    output = { result: { ok: true } };
  } catch (error) {
    output = { result: { ok: false, name: error?.name, message: String(error?.message ?? error) } };
  }
} else if (cfg.action === "forget-paused") {
  await waitStart();
  output = { result: await core.forgetEntries(store, cfg.query, queue) };
} else if (cfg.action === "forget-memo-paused") {
  await waitStart();
  output = { result: await core.forgetMemo(store, cfg.id, queue) };
} else if (cfg.action === "update-paused") {
  await waitStart();
  output = { result: await core.updateMemo(store, cfg.id, cfg.content, queue) };
} else if (cfg.action === "restore-paused") {
  await waitStart();
  output = { result: await core.restoreEntry(stores, cfg.recoveryId, queue, [cfg.scope ?? "local"]) };
} else if (cfg.action === "lock-hold") {
  const handle = await core.acquireStoreLock(store.dir, cfg.lockOptions ?? {});
  void handle;
  await marker(cfg.readyPath);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
} else if (cfg.action === "lock-intent-crash") {
  const handle = await core.acquireStoreLock(store.dir, cfg.lockOptions ?? {});
  await handle.beginRevisionIntent();
  await appendFile(store.memoryFile, cfg.rawAppend, "utf8");
  await marker(cfg.readyPath);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
} else {
  throw new Error("Unknown worker action: " + cfg.action);
}
process.stdout.write(JSON.stringify(output ?? { ok: true }) + "\\n");
`;

interface WorkerConfig {
  workspace: string;
  globalDir: string;
  dirName?: string;
  scope?: "local" | "global";
  action: string;
  [key: string]: unknown;
}

interface Spawned {
  child: ChildProcess;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  result: Promise<{ stdout: string; stderr: string; json: any }>;
}

let activeChildren: Set<ChildProcess> | null = null;

function spawnWorker(workerPath: string, input: WorkerConfig): Spawned {
  const child = spawn(process.execPath, [workerPath], {
    env: { ...process.env, CORE_ENTRY: coreEntry, WORKER_INPUT: JSON.stringify(input) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  activeChildren?.add(child);
  child.on("exit", () => { activeChildren?.delete(child); });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.on("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const result = new Promise<{ stdout: string; stderr: string; json: any }>((resolveResult, rejectResult) => {
    child.on("error", rejectResult);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
        try { resolveResult({ stdout, stderr, json: line ? JSON.parse(line) : undefined }); }
        catch (error) { rejectResult(new Error(`Invalid worker JSON: ${String(error)}\n${stdout}\n${stderr}`)); }
      } else {
        rejectResult(new Error(`Worker failed code=${String(code)} signal=${String(signal)}\n${stdout}\n${stderr}`));
      }
    });
  });
  void result.catch(() => undefined);
  return { child, exit, result };
}

async function runWorker(workerPath: string, input: WorkerConfig, timeoutMs = 30_000) {
  const spawned = spawnWorker(workerPath, input);
  const timer = setTimeout(() => spawned.child.kill("SIGKILL"), timeoutMs);
  try {
    return await spawned.result;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await delay(5);
  }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-cross-process-"));
  const children = new Set<ChildProcess>();
  const previous = activeChildren;
  activeChildren = children;
  t.after(async () => {
    const exits: Promise<unknown>[] = [];
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
        child.kill("SIGKILL");
        exits.push(exited);
      }
    }
    await Promise.allSettled(exits);
    if (activeChildren === children) activeChildren = previous;
    await rm(root, { recursive: true, force: true });
  });
  const workspace = join(root, "project");
  const globalDir = join(root, "global");
  const stores = resolveStores(workspace, globalDir, ".agents");
  const workerPath = join(root, "worker.mjs");
  await writeFile(workerPath, WORKER_SOURCE, "utf8");
  return { root, workspace, globalDir, stores, store: stores.local, workerPath };
}

function assertNoLockLeftovers(names: string[]) {
  assert.ok(!names.includes(".lock"), "released lock directory must be removed");
  assert.deepEqual(names.filter((name) => name.startsWith(".lock.stale.")), []);
}

test("cross-process: append waits for forget and both the remaining and appended facts survive", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  await appendEntry(store, "Forget target fact A");
  await appendEntry(store, "Keep fact B");
  const note = await writeNote(store, "Forget target note", "Original note body");
  assert.equal(await readStoreRevision(store), 3);

  const readyPath = join(root, "forget.ready");
  const releasePath = join(root, "forget.release");
  const markerBefore = join(root, "append.attempting");
  const forgetting = spawnWorker(workerPath, {
    workspace, globalDir, action: "forget-paused", query: "Forget target",
    pauseOn: note.notePath, readyPath, releasePath,
  });
  await waitForFile(readyPath);
  const appending = spawnWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Appended fact C survives",
    markerBefore, startAt: Date.now(),
  });
  await waitForFile(markerBefore);
  await delay(150);
  assert.equal(appending.child.exitCode, null, "append must wait behind the held store lock");
  assert.equal(await readStoreRevision(store), 3, "no revision bump while forget is paused before commit");
  await writeFile(releasePath, "go");
  const [forgetResult, appendResult] = await Promise.all([forgetting.result, appending.result]);
  assert.equal(forgetResult.json.result.removed.length, 2);
  assert.equal(appendResult.json.result.duplicate, false);

  const entries = parseEntries(await readMemoryText(store));
  assert.deepEqual(entries.map((entry) => entry.line).sort(), ["Appended fact C survives", "Keep fact B"].sort());
  assert.deepEqual(await readNotes(store), []);
  assert.equal(await readStoreRevision(store), 5);
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: append waits for exact-ID note forget and the remaining plus appended facts survive", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  const note = await writeNote(store, "Exact forget note", "Exact note body");
  const fact = await appendEntry(store, "Keep fact citing " + `[${note.id}]`);
  assert.equal(await readStoreRevision(store), 2);

  const readyPath = join(root, "forget-memo.ready");
  const releasePath = join(root, "forget-memo.release");
  const markerBefore = join(root, "append-forget-memo.attempting");
  const forgetting = spawnWorker(workerPath, {
    workspace, globalDir, action: "forget-memo-paused", id: note.id,
    pauseOn: note.notePath, readyPath, releasePath,
  });
  await waitForFile(readyPath);
  const appending = spawnWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Appended fact after exact forget",
    markerBefore, startAt: Date.now(),
  });
  await waitForFile(markerBefore);
  await delay(150);
  assert.equal(appending.child.exitCode, null, "append must wait behind the held store lock");
  assert.equal(await readStoreRevision(store), 2, "no revision bump while exact forget is paused");
  await writeFile(releasePath, "go");
  const [forgetResult, appendResult] = await Promise.all([forgetting.result, appending.result]);
  assert.equal(forgetResult.json.result.status, "forgotten");
  assert.equal(forgetResult.json.result.removed.length, 1);
  assert.equal(appendResult.json.result.duplicate, false);

  assert.deepEqual(await readNotes(store), []);
  const entries = parseEntries(await readMemoryText(store));
  assert.deepEqual(entries.map((entry) => entry.line).sort(),
    [fact.line, "Appended fact after exact forget"].sort());
  assert.equal(await readStoreRevision(store), 4);
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: append waits for update and the updated note plus appended fact both survive", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  const note = await writeNote(store, "Update target note", "Original note body");
  assert.equal(await readStoreRevision(store), 1);

  const readyPath = join(root, "update.ready");
  const releasePath = join(root, "update.release");
  const markerBefore = join(root, "append-update.attempting");
  const updating = spawnWorker(workerPath, {
    workspace, globalDir, action: "update-paused", id: note.id, content: "Updated note body",
    pauseOn: note.notePath, readyPath, releasePath,
  });
  await waitForFile(readyPath);
  const appending = spawnWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Appended fact during update survives",
    markerBefore, startAt: Date.now(),
  });
  await waitForFile(markerBefore);
  await delay(150);
  assert.equal(appending.child.exitCode, null);
  assert.equal(await readStoreRevision(store), 1);
  await writeFile(releasePath, "go");
  const [updateResult, appendResult] = await Promise.all([updating.result, appending.result]);
  assert.equal(updateResult.json.result.status, "updated");
  assert.equal(appendResult.json.result.duplicate, false);

  const notes = await readNotes(store);
  assert.equal(notes.length, 1);
  assert.equal(parseNote(await readFile(notes[0].path, "utf8"))?.body, "Updated note body\n");
  const entries = parseEntries(await readMemoryText(store));
  assert.deepEqual(entries.map((entry) => entry.line), ["Appended fact during update survives"]);
  assert.equal(await readStoreRevision(store), 3);
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: append waits for restore and restored bytes plus appended fact both survive", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  const note = await writeNote(store, "Restore target note", "Original restore body");
  const updated = await updateMemo(store, note.id!, "Updated restore body");
  assert.equal(updated.status, "updated");
  if (updated.status !== "updated") return;
  const notePath = (await readNotes(store))[0].path;
  assert.equal(await readStoreRevision(store), 2);

  const readyPath = join(root, "restore.ready");
  const releasePath = join(root, "restore.release");
  const markerBefore = join(root, "append-restore.attempting");
  const restoring = spawnWorker(workerPath, {
    workspace, globalDir, action: "restore-paused", recoveryId: updated.recoveryId,
    pauseOn: notePath, readyPath, releasePath,
  });
  await waitForFile(readyPath);
  const appending = spawnWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Appended fact after restore wait",
    markerBefore, startAt: Date.now(),
  });
  await waitForFile(markerBefore);
  await delay(150);
  assert.equal(appending.child.exitCode, null);
  assert.equal(await readStoreRevision(store), 2);
  await writeFile(releasePath, "go");
  const [restoreResult, appendResult] = await Promise.all([restoring.result, appending.result]);
  assert.equal(restoreResult.json.result.status, "restored");
  assert.equal(appendResult.json.result.duplicate, false);

  const notes = await readNotes(store);
  assert.equal(parseNote(await readFile(notes[0].path, "utf8"))?.body, "Original restore body\n");
  const entries = parseEntries(await readMemoryText(store));
  assert.deepEqual(entries.map((entry) => entry.line), ["Appended fact after restore wait"]);
  assert.equal(await readStoreRevision(store), 4);
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: eight processes writing five facts each keep all 40 entries and bump revision by 40", async (t) => {
  const { workspace, globalDir, store, workerPath } = await fixture(t);
  const startAt = Date.now() + 500;
  const expected: string[] = [];
  const launches: Spawned[] = [];
  for (let worker = 0; worker < 8; worker++) {
    const contents = Array.from({ length: 5 }, (_, index) => {
      const line = `Parallel append worker ${worker} item ${index} unique payload ${worker * 11 + index * 17}`;
      expected.push(line);
      return line;
    });
    launches.push(spawnWorker(workerPath, {
      workspace, globalDir, action: "append-loop", contents, startAt,
    }));
  }
  const results = await Promise.all(launches.map((launch) => launch.result));
  for (const result of results) {
    assert.equal(result.json.results.length, 5);
    for (const item of result.json.results) assert.equal(item.duplicate, false);
  }
  assert.equal(await readStoreRevision(store), 40);
  assert.equal(await readFile(join(store.dir, REVISION_FILE), "utf8"), "40\n");
  const entries = parseEntries(await readMemoryText(store));
  assert.equal(entries.length, 40);
  assert.deepEqual(entries.map((entry) => entry.line).sort(), expected.sort());
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: concurrent duplicate appends resolve to one commit and the other writers report duplicates", async (t) => {
  const { workspace, globalDir, store, workerPath } = await fixture(t);
  const content = "Shared duplicate append fact races across processes";
  const startAt = Date.now() + 500;
  const launches = Array.from({ length: 8 }, () => spawnWorker(workerPath, {
    workspace, globalDir, action: "append-one", content, startAt,
  }));
  const results = await Promise.all(launches.map((launch) => launch.result));
  const duplicates = results.map((result) => result.json.result.duplicate);
  assert.equal(duplicates.filter((value) => value === false).length, 1);
  assert.equal(duplicates.filter((value) => value === true).length, 7);
  assert.equal(parseEntries(await readMemoryText(store)).length, 1);
  assert.equal(await readStoreRevision(store), 1);
  assert.equal(await readFile(join(store.dir, REVISION_FILE), "utf8"), "1\n");
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: SIGKILL after intent and data publication preserves entries and completes one monotonic bump", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  await appendEntry(store, "Before crash fact");
  assert.equal(await readStoreRevision(store), 1);
  const readyPath = join(root, "crash.ready");
  const crashed = spawnWorker(workerPath, {
    workspace, globalDir, action: "lock-intent-crash",
    lockOptions: { timeoutMs: 5000, leaseMs: 60_000 },
    rawAppend: "\n<!-- 2026-12-20T00:00Z [deadbeef] -->\nCrash survivor fact\n",
    readyPath,
  });
  await waitForFile(readyPath);
  const owner = JSON.parse(await readFile(join(store.dir, ".lock", "owner.json"), "utf8"));
  assert.equal(owner.revisionIntent.from, 1);
  assert.equal(owner.revisionIntent.to, 2);
  crashed.child.kill("SIGKILL");
  const exit = await crashed.exit;
  assert.equal(exit.signal, "SIGKILL");
  assert.ok(existsSync(join(store.dir, ".lock")), "killed process leaves its stale lock directory");

  const recovered = await runWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "After crash append fact",
  });
  assert.equal(recovered.json.result.duplicate, false);
  assert.equal(await readStoreRevision(store), 3);
  assert.equal(await readFile(join(store.dir, REVISION_FILE), "utf8"), "3\n");
  const entries = parseEntries(await readMemoryText(store));
  assert.deepEqual(
    entries.map((entry) => entry.line).sort(),
    ["After crash append fact", "Before crash fact", "Crash survivor fact"].sort(),
  );
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: SIGKILL of a plain lock holder is recovered without an extra revision bump", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  await appendEntry(store, "Plain crash baseline fact");
  assert.equal(await readStoreRevision(store), 1);
  const readyPath = join(root, "lock-holder.ready");
  const holder = spawnWorker(workerPath, {
    workspace, globalDir, action: "lock-hold", readyPath,
    lockOptions: { timeoutMs: 5000, leaseMs: 60_000 },
  });
  await waitForFile(readyPath);
  holder.child.kill("SIGKILL");
  await holder.exit;
  const result = await runWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Post kill append fact",
  });
  assert.equal(result.json.result.duplicate, false);
  assert.equal(await readStoreRevision(store), 2);
  const entries = parseEntries(await readMemoryText(store));
  assert.deepEqual(entries.map((entry) => entry.line).sort(), ["Plain crash baseline fact", "Post kill append fact"].sort());
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: mutations to different stores proceed in parallel under separate locks", async (t) => {
  const { root, workspace, globalDir, store, workerPath } = await fixture(t);
  const workspaceB = join(root, "project-b");
  const globalDirB = join(root, "global-b");
  const storeB = resolveStores(workspaceB, globalDirB, ".agents").local;
  await appendEntry(store, "Store A baseline fact");
  await appendEntry(storeB, "Store B baseline fact");

  const readyPath = join(root, "store-a-lock.ready");
  const holder = spawnWorker(workerPath, {
    workspace, globalDir, action: "lock-hold", readyPath,
    lockOptions: { timeoutMs: 5000, leaseMs: 60_000 },
  });
  try {
    await waitForFile(readyPath);
    assert.equal(holder.child.exitCode, null);
    const resultB = await runWorker(workerPath, {
      workspace: workspaceB, globalDir: globalDirB, action: "append-one",
      content: "Store B parallel fact",
    }, 5000);
    assert.equal(resultB.json.result.duplicate, false);
    assert.equal(holder.child.exitCode, null, "store A lock must still be held while store B commits");
    assert.equal(await readStoreRevision(storeB), 2);
    assert.equal(await readStoreRevision(store), 1);
    assert.equal(parseEntries(await readMemoryText(storeB)).length, 2);
  } finally {
    holder.child.kill("SIGKILL");
    await holder.exit;
  }
  const resultA = await runWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Store A post lock fact",
  });
  assert.equal(resultA.json.result.duplicate, false);
  assert.equal(await readStoreRevision(store), 2);
  assert.equal(await readStoreRevision(storeB), 2);
  assert.equal(parseEntries(await readMemoryText(store)).length, 2);
  const namesA = await readdir(store.dir);
  const namesB = await readdir(storeB.dir);
  assertNoLockLeftovers(namesA);
  assertNoLockLeftovers(namesB);
});

test("cross-process: readStoreSnapshot retries under a live writer and never returns a mismatched revision", async (t) => {
  const { workspace, globalDir, store, workerPath, root } = await fixture(t);
  const contents = Array.from({ length: 20 }, (_, index) =>
    `Live snapshot append fact ${index} unique value ${index * 7 + 3}`);
  const startAt = Date.now() + 100;
  const writing = spawnWorker(workerPath, {
    workspace, globalDir, action: "append-loop", contents, startAt,
  });
  let done = false;
  void writing.result.then(() => { done = true; }, () => { done = true; });
  let seen = 0;
  while (!done) {
    const snapshot = await readStoreSnapshot(store, { maxAttempts: 200, retryDelayMs: 5 });
    assert.equal(snapshot.facts.length, snapshot.revision,
      "snapshot content and revision must describe the same state");
    seen++;
    await delay(1);
  }
  await writing.result;
  const final = await readStoreSnapshot(store, { maxAttempts: 100, retryDelayMs: 5 });
  assert.ok(seen >= 1);
  assert.equal(final.revision, 20);
  assert.equal(final.facts.length, 20);
  assert.deepEqual(final.facts.map((fact) => fact.line).sort(), contents.sort());
  assertNoLockLeftovers(await readdir(store.dir));
  void root;
});

test("cross-process: concurrent writeStoreRevision calls stay monotonic across processes", async (t) => {
  const { workspace, globalDir, store, workerPath } = await fixture(t);
  const startAt = Date.now() + 300;
  const revisions = [5, 3, 7, 4, 6, 2];
  const launches = revisions.map((revision) => spawnWorker(workerPath, {
    workspace, globalDir, action: "write-revision", revision, startAt,
  }));
  const results = await Promise.all(launches.map((launch) => launch.result));
  for (const result of results) {
    if (!result.json.result.ok) {
      assert.equal(result.json.result.name, "StoreRevisionError", result.json.result.message);
    }
  }
  assert.ok(results.some((result) => result.json.result.ok));
  assert.equal(await readStoreRevision(store), 7);
  assert.equal(await readFile(join(store.dir, REVISION_FILE), "utf8"), "7\n");
  assertNoLockLeftovers(await readdir(store.dir));
});

test("cross-process: ownerless and malformed lock directories from a crash window recover promptly", async (t) => {
  const { store, workspace, globalDir, workerPath } = await fixture(t);
  await mkdir(store.dir, { recursive: true });
  const lockDir = join(store.dir, ".lock");
  await mkdir(lockDir); // Crash between mkdir(.lock) and writing owner.json.
  const started = Date.now();
  const first = await runWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Ownerless crash window fact",
  }, 2000);
  assert.equal(first.json.result.duplicate, false);
  assert.ok(Date.now() - started < 2000);
  assert.equal(await readStoreRevision(store), 1);
  assertNoLockLeftovers(await readdir(store.dir));

  await mkdir(lockDir);
  await writeFile(join(lockDir, "owner.json"), "{malformed owner\n");
  const second = await runWorker(workerPath, {
    workspace, globalDir, action: "append-one", content: "Malformed owner recovery fact",
  }, 2000);
  assert.equal(second.json.result.duplicate, false);
  assert.equal(await readStoreRevision(store), 2);
  assertNoLockLeftovers(await readdir(store.dir));
});
