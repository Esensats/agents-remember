import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, unlink, writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { StorePaths } from "./store.ts";

/** Sidecar revision file, relative to a store directory. */
export const REVISION_FILE = ".revision";
/** Cross-process lock directory, relative to a store directory. */
export const LOCK_DIR_NAME = ".lock";
export const LOCK_OWNER_FILE = "owner.json";
const STALE_LOCK_PREFIX = ".lock.stale.";
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_LEASE_MS = 60_000;
const DEFAULT_POLL_MIN_MS = 10;
const DEFAULT_POLL_MAX_MS = 200;
const DEFAULT_OWNER_GRACE_MS = 200;

export class StoreRevisionError extends Error {
  constructor(message: string) { super(message); this.name = "StoreRevisionError"; }
}

export class StoreLockError extends Error {
  constructor(message: string) { super(message); this.name = "StoreLockError"; }
}

export interface StoreLockOptions {
  /** Maximum time to wait for the lock, in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** Lease after which an owner on another host or with no heartbeat is stale. Default 60000. */
  leaseMs?: number;
  /** Heartbeat interval while a lock is held. Defaults to a third of the lease, capped at 10 s. */
  heartbeatMs?: number;
  /** Window after mkdir(.lock) before a missing or malformed owner.json is stale. Default 200 ms. */
  ownerGraceMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
}

export interface RevisionIntent {
  from: number;
  to: number;
  startedAt: string;
}

export interface LockOwner {
  version: 1;
  token: string;
  pid: number;
  hostname: string;
  bootId?: string;
  processStart?: string;
  acquiredAt: string;
  heartbeatAt: string;
  revisionIntent?: RevisionIntent;
}

export interface StoreLockHandle {
  readonly token: string;
  readonly storeDir: string;
  readonly lockDir: string;
  /** Record a pending revision increment (old + 1) in owner.json before publishing data. */
  beginRevisionIntent(): Promise<{ from: number; to: number }>;
  /** Write the pending target revision, if needed, then clear the intent. */
  completeRevisionIntent(): Promise<number>;
  /** Clear a pending intent after a publish failed before changing state. */
  clearRevisionIntent(): Promise<void>;
  /** Release only when this handle still owns the lock. */
  release(): Promise<void>;
}

interface InternalLockState {
  owner: LockOwner;
  ownerChain: Promise<unknown>;
  heartbeat?: ReturnType<typeof setInterval>;
  released: boolean;
  readingIntent?: RevisionIntent;
  lockDir: string;
  storeDir: string;
  dirDev: bigint;
  dirIno: bigint;
}

const lockContext = new AsyncLocalStorage<Set<string>>();
const processQueues = new Map<string, Promise<void>>();

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error &&
    typeof error.code === "string" ? error.code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSafeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readTextNoFollow(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    if (errorCode(error) === "ELOOP") throw error;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      const error = new Error("not a regular file") as Error & { code?: string };
      error.code = "EISDIR";
      throw error;
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

/** Read the store revision. A missing file means 0; a malformed file is an error, never reset. */
export async function readStoreRevision(store: Pick<StorePaths, "dir">): Promise<number> {
  const path = join(store.dir, REVISION_FILE);
  let text: string | null;
  try {
    text = await readTextNoFollow(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP") {
      throw new StoreRevisionError(`Store revision at ${JSON.stringify(path)} is a symlink; refusing to follow it.`);
    }
    if (code === "EISDIR") {
      throw new StoreRevisionError(`Store revision at ${JSON.stringify(path)} is not a regular file.`);
    }
    throw error;
  }
  if (text === null) return 0;
  if (!/^(0|[1-9][0-9]*)\n$/.test(text)) {
    throw new StoreRevisionError(`Malformed ${REVISION_FILE} at ${JSON.stringify(path)}: expected one decimal integer followed by a newline.`);
  }
  const value = Number(text.slice(0, -1));
  if (!Number.isSafeInteger(value)) {
    throw new StoreRevisionError(`Malformed ${REVISION_FILE} at ${JSON.stringify(path)}: revision is not a safe integer.`);
  }
  return value;
}

/** Write the revision sidecar while the caller already holds the store lock. */
async function writeStoreRevisionUnlocked(
  store: Pick<StorePaths, "dir">,
  revision: number,
  guard?: () => Promise<void>,
): Promise<void> {
  if (!isSafeRevision(revision)) {
    throw new StoreRevisionError(`Invalid store revision ${String(revision)}: expected a nonnegative safe integer.`);
  }
  const path = join(store.dir, REVISION_FILE);
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new StoreRevisionError(`Store revision at ${JSON.stringify(path)} is not a regular file; refusing to replace it.`);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const current = await readStoreRevision(store);
  if (revision < current) {
    throw new StoreRevisionError(`Refusing to move store revision at ${JSON.stringify(path)} backwards from ${current} to ${revision}.`);
  }
  await guard?.();
  const temporary = join(store.dir, `.${REVISION_FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${revision}\n`, { flag: "wx", mode: 0o600 });
    await chmod(temporary, 0o600);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new StoreRevisionError(`Store revision at ${JSON.stringify(path)} is not a regular file; refusing to replace it.`);
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    await guard?.();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Atomically write the revision sidecar under the store lock. It never moves
 * backwards or follows a symlink; lower concurrent writers reject.
 */
export async function writeStoreRevision(store: Pick<StorePaths, "dir">, revision: number): Promise<void> {
  if (!isSafeRevision(revision)) {
    throw new StoreRevisionError(`Invalid store revision ${String(revision)}: expected a nonnegative safe integer.`);
  }
  await withStoreMutation(store.dir, async () => {
    await writeStoreRevisionUnlocked(store, revision);
  });
}
async function procBootId(): Promise<string | undefined> {
  try {
    const value = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    return value || undefined;
  } catch { return undefined; }
}

async function procStartTime(pid: number): Promise<string | undefined> {
  try {
    const text = await readFile(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    if (close < 0) return undefined;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    // Field 3 is state (index 0), so field 22 (starttime) is index 19.
    return fields[19];
  } catch { return undefined; }
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

interface DirectoryIdentity {
  dev: bigint;
  ino: bigint;
}

async function directoryIdentity(path: string, allowMissing = false): Promise<DirectoryIdentity | null> {
  let info;
  try {
    info = await lstat(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT" && allowMissing) return null;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return null;
  return { dev: info.dev, ino: info.ino };
}

function sameIdentity(a: DirectoryIdentity | null, b: DirectoryIdentity | null): boolean {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
}

interface OwnerRead {
  status: "missing" | "invalid" | "ok";
  owner?: LockOwner;
}

async function readOwnerAt(directory: string): Promise<OwnerRead> {
  const path = join(directory, LOCK_OWNER_FILE);
  let text: string | null;
  try {
    text = await readTextNoFollow(path);
  } catch {
    return { status: "invalid" };
  }
  if (text === null) return { status: "missing" };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { status: "invalid" }; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { status: "invalid" };
  const raw = value as Record<string, unknown>;
  if (typeof raw.token !== "string" || raw.token.length === 0 ||
      !isSafeRevision(raw.pid) || raw.pid === 0 ||
      typeof raw.hostname !== "string" || raw.hostname.length === 0 ||
      typeof raw.acquiredAt !== "string" || typeof raw.heartbeatAt !== "string" ||
      !Number.isFinite(Date.parse(raw.acquiredAt)) || !Number.isFinite(Date.parse(raw.heartbeatAt))) {
    return { status: "invalid" };
  }
  let intent: RevisionIntent | undefined;
  if (raw.revisionIntent !== undefined) {
    if (typeof raw.revisionIntent !== "object" || raw.revisionIntent === null || Array.isArray(raw.revisionIntent)) {
      return { status: "invalid" };
    }
    const item = raw.revisionIntent as Record<string, unknown>;
    if (!isSafeRevision(item.from) || !isSafeRevision(item.to) || item.to !== item.from + 1 ||
        typeof item.startedAt !== "string") {
      return { status: "invalid" };
    }
    intent = { from: item.from, to: item.to, startedAt: item.startedAt };
  }
  const owner: LockOwner = {
    version: 1,
    token: raw.token,
    pid: raw.pid,
    hostname: raw.hostname,
    ...(typeof raw.bootId === "string" ? { bootId: raw.bootId } : {}),
    ...(typeof raw.processStart === "string" ? { processStart: raw.processStart } : {}),
    acquiredAt: raw.acquiredAt,
    heartbeatAt: raw.heartbeatAt,
    ...(intent === undefined ? {} : { revisionIntent: intent }),
  };
  return { status: "ok", owner };
}

function timestampMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function ownerIsStale(owner: LockOwner, leaseMs: number, localHost: string, localBoot: string | undefined): Promise<boolean> {
  const now = Date.now();
  if (owner.hostname === localHost) {
    if (owner.bootId !== undefined && localBoot !== undefined && owner.bootId !== localBoot) return true;
    if (!pidAlive(owner.pid)) return true;
    if (owner.processStart !== undefined) {
      const currentStart = await procStartTime(owner.pid);
      if (currentStart !== undefined && owner.processStart !== currentStart) return true;
    }
    return false;
  }
  const heartbeat = timestampMs(owner.heartbeatAt) ?? timestampMs(owner.acquiredAt);
  if (heartbeat === null) return true;
  return now - heartbeat > leaseMs;
}

type LockInspection =
  | { status: "absent" }
  | { status: "alive"; owner?: LockOwner }
  | { status: "stale"; owner?: LockOwner; reason: string };

async function inspectLockDirectory(
  lockDir: string,
  leaseMs: number,
  ownerGraceMs: number,
  localHost: string,
  localBoot: string | undefined,
): Promise<LockInspection> {
  let info;
  try { info = await lstat(lockDir); } catch (error) {
    if (errorCode(error) === "ENOENT") return { status: "absent" };
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new StoreLockError(`Store lock path ${JSON.stringify(lockDir)} is not a directory; refusing to follow or replace it.`);
  }
  const read = await readOwnerAt(lockDir);
  if (read.status === "ok" && read.owner !== undefined) {
    const stale = await ownerIsStale(read.owner, leaseMs, localHost, localBoot);
    return stale
      ? { status: "stale", owner: read.owner, reason: "owner process is gone or its heartbeat expired" }
      : { status: "alive", owner: read.owner };
  }
  const age = Date.now() - info.mtimeMs;
  return age > ownerGraceMs
    ? { status: "stale", reason: "lock has no valid owner and is older than the acquisition window" }
    : { status: "alive" };
}

async function writeOwnerFile(lockDir: string, owner: LockOwner, guard?: () => Promise<void>): Promise<void> {
  const ownerPath = join(lockDir, LOCK_OWNER_FILE);
  await guard?.();
  try {
    const info = await lstat(ownerPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new StoreLockError(`Lock owner path ${JSON.stringify(ownerPath)} is not a regular file; refusing to replace it.`);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const temporary = join(lockDir, `${LOCK_OWNER_FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(owner, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await chmod(temporary, 0o600);
    await guard?.();
    await rename(temporary, ownerPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Remove a lock directory without following any symlink inside it. */
async function removeDirectoryNoFollow(path: string): Promise<void> {
  let info;
  try { info = await lstat(path); } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await unlink(path);
    return;
  }
  for (const name of await readdir(path)) {
    const child = join(path, name);
    let childInfo;
    try { childInfo = await lstat(child); } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (childInfo.isSymbolicLink()) await unlink(child);
    else if (childInfo.isDirectory()) await removeDirectoryNoFollow(child);
    else await unlink(child);
  }
  await rmdir(path);
}

/**
 * Read-only check for an in-flight mutation that may be between publishing
 * data and writing its revision. Active locks without an intent are safe for
 * readers because data has not been touched yet (or the commit already completed).
 * Missing/malformed owner files are treated as pending to fail closed.
 */
export async function storeHasPendingMutation(store: Pick<StorePaths, "dir">): Promise<boolean> {
  const lockDir = join(store.dir, LOCK_DIR_NAME);
  let info;
  try { info = await lstat(lockDir); } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return true;
  const read = await readOwnerAt(lockDir);
  if (read.status !== "ok" || read.owner === undefined) return true;
  return read.owner.revisionIntent !== undefined;
}

async function completeIntent(storeDir: string, intent: RevisionIntent, guard?: () => Promise<void>): Promise<number> {
  await guard?.();
  const current = await readStoreRevision({ dir: storeDir });
  let result = current;
  if (current < intent.to) {
    await writeStoreRevisionUnlocked({ dir: storeDir }, intent.to, guard);
    result = intent.to;
  }
  return result;
}

/** Acquire stale rejected lock directories under an already-held new lock, recover intent, and remove them. */
async function recoverStaleDirectories(storeDir: string, leaseMs: number, localHost: string, localBoot: string | undefined): Promise<void> {
  let names: string[];
  try { names = await readdir(storeDir); } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(STALE_LOCK_PREFIX)) continue;
    const path = join(storeDir, name);
    let info;
    try { info = await lstat(path); } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    const read = await readOwnerAt(path);
    if (read.status === "ok" && read.owner !== undefined) {
      // Recheck: never remove a directory whose owner still looks alive.
      if (!(await ownerIsStale(read.owner, leaseMs, localHost, localBoot))) continue;
      if (read.owner.revisionIntent !== undefined) {
        const intent = read.owner.revisionIntent;
        await completeIntent(storeDir, intent);
      }
    }
    await removeDirectoryNoFollow(path);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/** Acquire the cross-process store lock. The caller must call release(). */
export async function acquireStoreLock(storeDir: string, options: StoreLockOptions = {}): Promise<StoreLockHandle> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const leaseMs = Math.max(1, options.leaseMs ?? DEFAULT_LOCK_LEASE_MS);
  const heartbeatMs = Math.max(10, options.heartbeatMs ?? Math.min(10_000, Math.max(10, Math.floor(leaseMs / 3))));
  const ownerGraceMs = Math.max(1, options.ownerGraceMs ?? DEFAULT_OWNER_GRACE_MS);
  const pollMinMs = Math.max(1, options.pollMinMs ?? DEFAULT_POLL_MIN_MS);
  const pollMaxMs = Math.max(pollMinMs, options.pollMaxMs ?? DEFAULT_POLL_MAX_MS);
  const lockDir = join(storeDir, LOCK_DIR_NAME);
  const localHost = hostname();
  const localBoot = await procBootId();
  const localStart = await procStartTime(process.pid);
  const deadline = Date.now() + timeoutMs;
  await mkdir(storeDir, { recursive: true });

  let attempts = 0;
  while (true) {
    if (Date.now() >= deadline) {
      throw new StoreLockError(
        `Timed out after ${timeoutMs} ms waiting for memory store lock ${JSON.stringify(lockDir)}. ` +
        "Another process is writing this store; retry after it finishes.",
      );
    }
    let acquired = false;
    try {
      await mkdir(lockDir);
      acquired = true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw new StoreLockError(`Cannot create memory store lock ${JSON.stringify(lockDir)}: ${errorMessage(error)}`);
      }
    }
    if (acquired) {
      const identity = await directoryIdentity(lockDir, true);
      if (identity === null) {
        attempts++;
        const wait = Math.min(pollMaxMs, pollMinMs * 2 ** Math.min(attempts, 6));
        await delay(Math.min(wait, Math.max(0, deadline - Date.now())));
        continue;
      }
      const now = new Date().toISOString();
      const owner: LockOwner = {
        version: 1,
        token: randomUUID(),
        pid: process.pid,
        hostname: localHost,
        ...(localBoot === undefined ? {} : { bootId: localBoot }),
        ...(localStart === undefined ? {} : { processStart: localStart }),
        acquiredAt: now,
        heartbeatAt: now,
      };
      const state: InternalLockState = {
        owner,
        ownerChain: Promise.resolve(),
        released: false,
        lockDir,
        storeDir,
        dirDev: identity.dev,
        dirIno: identity.ino,
      };
      const verifyOwned = async (allowMissingOwner = false): Promise<void> => {
        const current = await directoryIdentity(state.lockDir, true);
        if (!sameIdentity(current, { dev: state.dirDev, ino: state.dirIno })) {
          throw new StoreLockError(`Store lock ${JSON.stringify(state.lockDir)} is no longer owned by this writer; refusing to modify it.`);
        }
        const read = await readOwnerAt(state.lockDir);
        if (allowMissingOwner && read.status === "missing") return;
        if (read.status !== "ok" || read.owner?.token !== state.owner.token) {
          throw new StoreLockError(`Store lock ${JSON.stringify(state.lockDir)} is no longer owned by this writer (another owner or replacement); refusing to modify it.`);
        }
      };
      const enqueueOwnerWrite = (mutate?: () => void, allowMissingOwner = false): Promise<void> => {
        const run = state.ownerChain.then(async () => {
          await verifyOwned(allowMissingOwner);
          if (mutate) mutate();
          await writeOwnerFile(state.lockDir, state.owner, () => verifyOwned(allowMissingOwner));
        });
        state.ownerChain = run.catch(() => undefined);
        return run;
      };
      try {
        await enqueueOwnerWrite(undefined, true);
        await recoverStaleDirectories(storeDir, leaseMs, localHost, localBoot);
      } catch (error) {
        try {
          const current = await directoryIdentity(lockDir, true);
          if (sameIdentity(current, { dev: identity.dev, ino: identity.ino })) {
            const read = await readOwnerAt(lockDir);
            if (read.status === "missing" || (read.status === "ok" && read.owner?.token === owner.token)) {
              await removeDirectoryNoFollow(lockDir);
            }
          }
        } catch { /* preserve the original acquisition error */ }
        if (error instanceof StoreLockError && /no longer owned|changed immediately/.test(error.message) &&
            Date.now() < deadline) {
          attempts++;
          const wait = Math.min(pollMaxMs, pollMinMs * 2 ** Math.min(attempts, 6));
          await delay(Math.min(wait, Math.max(0, deadline - Date.now())));
          continue;
        }
        throw error;
      }
      const stopHeartbeat = () => {
        if (state.heartbeat !== undefined) clearInterval(state.heartbeat);
        state.heartbeat = undefined;
      };
      state.heartbeat = setInterval(() => {
        if (state.released) return;
        void (async () => {
          try {
            await verifyOwned();
            await enqueueOwnerWrite(() => { state.owner.heartbeatAt = new Date().toISOString(); });
          } catch {
            stopHeartbeat();
          }
        })();
      }, heartbeatMs);
      state.heartbeat.unref?.();
      const handle: StoreLockHandle = {
        token: owner.token,
        storeDir,
        lockDir,
        async beginRevisionIntent(): Promise<{ from: number; to: number }> {
          if (state.released) throw new StoreLockError("Cannot record a revision intent after the store lock was released.");
          await verifyOwned();
          if (state.owner.revisionIntent !== undefined || state.readingIntent !== undefined) {
            throw new StoreLockError("A revision intent is already active for this store lock.");
          }
          const from = await readStoreRevision({ dir: storeDir });
          const intent: RevisionIntent = { from, to: from + 1, startedAt: new Date().toISOString() };
          await enqueueOwnerWrite(() => { state.owner.revisionIntent = intent; });
          state.readingIntent = intent;
          return { from: intent.from, to: intent.to };
        },
        async completeRevisionIntent(): Promise<number> {
          await verifyOwned();
          const intent = state.readingIntent ?? state.owner.revisionIntent;
          if (intent === undefined) return readStoreRevision({ dir: storeDir });
          const result = await completeIntent(storeDir, intent, () => verifyOwned());
          await enqueueOwnerWrite(() => { delete state.owner.revisionIntent; });
          state.readingIntent = undefined;
          return result;
        },
        async clearRevisionIntent(): Promise<void> {
          await verifyOwned();
          if (state.owner.revisionIntent === undefined && state.readingIntent === undefined) return;
          await enqueueOwnerWrite(() => { delete state.owner.revisionIntent; });
          state.readingIntent = undefined;
        },
        async release(): Promise<void> {
          if (state.released) return;
          state.released = true;
          stopHeartbeat();
          try {
            await state.ownerChain;
            await verifyOwned();
            // If an operation failed after publishing but before completing its
            // intent, complete it before removing the owner record.
            const pending = state.readingIntent ?? state.owner.revisionIntent;
            if (pending !== undefined) {
              await completeIntent(storeDir, pending, () => verifyOwned());
              state.readingIntent = undefined;
            }
            await verifyOwned();
            await removeDirectoryNoFollow(lockDir);
          } finally {
            stopHeartbeat();
          }
        },
      };
      return handle;
    }

    let inspection: LockInspection;
    try {
      inspection = await inspectLockDirectory(lockDir, leaseMs, ownerGraceMs, localHost, localBoot);
    } catch (error) {
      if (error instanceof StoreLockError) throw error;
      throw new StoreLockError(`Cannot inspect memory store lock ${JSON.stringify(lockDir)}: ${errorMessage(error)}`);
    }
    if (inspection.status === "absent") continue;
    if (inspection.status === "stale") {
      const stalePath = join(storeDir, `${STALE_LOCK_PREFIX}${randomUUID()}`);
      try {
        await rename(lockDir, stalePath);
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        if (errorCode(error) === "EEXIST") { await delay(pollMinMs); continue; }
        throw new StoreLockError(`Cannot clean stale memory store lock ${JSON.stringify(lockDir)}: ${errorMessage(error)}`);
      }
      // Atomic rename-to-stale cleanup must recheck: a heartbeat or a new owner
      // may have refreshed the lock between inspection and rename.
      let recheck: LockInspection;
      try {
        recheck = await inspectLockDirectory(stalePath, leaseMs, ownerGraceMs, localHost, localBoot);
      } catch {
        recheck = { status: "stale", reason: "recheck failed after rename" };
      }
      if (recheck.status !== "stale") {
        try { await rename(stalePath, lockDir); } catch { /* another writer already took the path */ }
        attempts++;
        const wait = Math.min(pollMaxMs, pollMinMs * 2 ** Math.min(attempts, 6));
        await delay(Math.min(wait, Math.max(0, deadline - Date.now())));
        continue;
      }
      continue;
    }

    attempts++;
    const wait = Math.min(pollMaxMs, pollMinMs * 2 ** Math.min(attempts, 6));
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(wait / 4)));
    await delay(Math.max(1, Math.min(wait + jitter, Math.max(1, deadline - Date.now()))));
  }
}

async function withProcessQueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = processQueues.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const held = new Promise<void>((resolveHeld) => { releaseQueue = resolveHeld; });
  const tail = previous.then(() => held);
  processQueues.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    releaseQueue();
    if (processQueues.get(key) === tail) processQueues.delete(key);
  }
}

/**
 * Serialize one mutation across this process and other processes using the
 * same store: process-local queue first, cross-process lock second. Callers
 * must not acquire the same store lock recursively.
 */
export async function withStoreMutation<T>(
  storeDir: string,
  operation: (handle: StoreLockHandle) => Promise<T>,
  options: StoreLockOptions = {},
): Promise<T> {
  const key = resolve(storeDir);
  const active = lockContext.getStore();
  if (active?.has(key)) {
    throw new StoreLockError(`Recursive memory store lock requested for ${JSON.stringify(storeDir)}; refusing to deadlock.`);
  }
  return withProcessQueue(key, async () => {
    const handle = await acquireStoreLock(storeDir, options);
    const next = new Set(active ?? []);
    next.add(key);
    let failed = false;
    try {
      return await lockContext.run(next, () => operation(handle));
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        await handle.release();
      } catch (releaseError) {
        if (!failed) throw releaseError;
      }
    }
  });
}
