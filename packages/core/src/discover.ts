import { lstat, opendir, open, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseEntries, readNotesWithStatus, type StorePaths } from "./store.ts";
import { CURRENT_VERSION, VERSION_FILE } from "./migration.ts";
import { NESTED_SECTION_HEADER } from "./text.ts";
import { resolveProjectRoot, type ProjectRootPolicy } from "./project-root.ts";

/**
 * Discovery of nested workspaces that keep their own memory bank.
 *
 * A session in a monorepo or a folder of repositories must be able to learn
 * that a child directory has a bank of its own. The walk that finds them runs
 * inside prompt injection, so it is bounded on every axis and cached: depth,
 * visited directories, wall-clock budget, entries per directory, and stores
 * reported. It also never follows a symlink, never runs a subprocess, and never
 * calls a synchronous filesystem function.
 */

/** Names never descended into: build output, dependency trees, and scratch space. */
const SKIPPED = new Set([
  "node_modules", "dist", "build", "out", "target", "vendor", "venv", "__pycache__",
  "coverage", "temp", "tmp",
]);

export interface NestedScanOptions {
  /** Workspace configuration directory, for example `.agents`. */
  dirName: string;
  /** Project-root policy used for the scanned root and linked-worktree checks. */
  policy?: ProjectRootPolicy;
  /**
   * True when `root` is already the canonical workspace root from
   * `resolveProjectStores`. Discovery then scans that exact directory instead
   * of resolving it again, so explicit linked-worktree roots and existing
   * subdirectory banks never climb into an enclosing repository.
   */
  rootIsResolved?: boolean;
  /** Levels below the scanned root to look at. 2 reaches `repos/<repo>`. */
  depth?: number;
  /** Directories probed at most. */
  maxDirectories?: number;
  /** Banks reported at most. */
  maxStores?: number;
  /** Wall-clock budget for one walk; a reached budget returns a partial result. */
  budgetMs?: number;
  /** Bytes of `MEMORY.md` read for the fact count. */
  maxMemoryBytes?: number;
  /** How long a finished walk stays valid. 0 disables the cache. */
  cacheTtlMs?: number;
  /** Extra directory names to skip, on top of the fixed list. */
  skip?: readonly string[];
  /** Stops the walk; a partial result is returned, never an error. */
  signal?: AbortSignal;
  /** Clock, for tests. */
  now?: () => number;
}

export interface NestedStore {
  /** Canonical absolute child workspace root. */
  root: string;
  /**
   * Display label: path relative to the scanned root, with `/` separators.
   * `advertisedNestedScan` appends the absolute root; snapshot state keeps the
   * original relative path in `rawRel` for identity and ancestry comparisons.
   */
  rel: string;
  /** Raw scanned relative path when `rel` carries an advertised display label. */
  rawRel?: string;
  /** Absolute `MEMORY.md` path. */
  memoryFile: string;
  facts: number;
  notes: number;
  bytes: number;
}

export interface NestedScan {
  /** Banks found, sorted by `rel`. */
  stores: NestedStore[];
  /** Directories probed. */
  visited: number;
  /** A depth, directory, store or budget limit was reached. */
  truncated: boolean;
  /** Wall time of the walk. Diagnostics only: never part of injected bytes. */
  ms: number;
}

const DEFAULT_DEPTH = 2;
const DEFAULT_MAX_DIRECTORIES = 256;
const DEFAULT_MAX_STORES = 8;
const DEFAULT_BUDGET_MS = 50;
const DEFAULT_MAX_MEMORY_BYTES = 128 * 1024;
const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_ENTRIES_PER_DIRECTORY = 256;
const CACHE_KEYS = 64;

const emptyScan = (): NestedScan => ({ stores: [], visited: 0, truncated: false, ms: 0 });

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** Read at most `cap` bytes: a hostile bank must not be able to cost a full read. */
async function readCapped(path: string, size: number, cap: number): Promise<string> {
  if (size <= cap) {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  }
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(cap);
    const { bytesRead } = await handle.read(buffer, 0, cap, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

const MAX_MARKER_JSON_BYTES = 8 * 1024;
const MAX_MARKER_FILE_BYTES = 1024 * 1024;

type MarkerRead = { status: "ok"; text: string } | { status: "too-large" };

/**
 * Read a marker as JSON without being sensitive to whitespace padding around
 * or between tokens. Only insignificant JSON whitespace is dropped, so the
 * byte cap counts real JSON rather than padding.
 */
async function readMarkerJson(path: string, size: number): Promise<MarkerRead> {
  let text = "";
  let inString = false;
  let escaped = false;
  let tooLarge = false;
  const feed = (chunk: string): void => {
    for (const ch of chunk) {
      if (!inString && (ch === " " || ch === "\t" || ch === "\n" || ch === "\r")) continue;
      text += ch;
      if (text.length > MAX_MARKER_JSON_BYTES) {
        tooLarge = true;
        return;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      }
    }
  };
  const smallCap = 64 * 1024;
  if (size <= smallCap) {
    feed(await readFile(path, "utf8"));
    if (tooLarge) return { status: "too-large" };
    return { status: "ok", text };
  }
  const handle = await open(path, "r");
  try {
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(4096);
    let position = 0;
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      total += bytesRead;
      if (total > MAX_MARKER_FILE_BYTES) return { status: "too-large" };
      feed(decoder.write(buffer.subarray(0, bytesRead)));
      if (tooLarge) return { status: "too-large" };
    }
    feed(decoder.end());
    if (tooLarge) return { status: "too-large" };
    return { status: "ok", text };
  } finally {
    await handle.close();
  }
}

/**
 * The root to advertise for a nested bank: absolute and independent of the
 * session's current working directory. Discovery stores an already canonical
 * root; a root string is normalized to an absolute path.
 */
export function advertiseRoot(store: Pick<NestedStore, "root"> | string): string {
  const root = typeof store === "string" ? store : store.root;
  return resolve(root);
}

/**
 * Snapshot display copy: each nested bank line carries the advertised absolute
 * canonical root plus its relative label. Calls built from the line work from
 * any session subdirectory, while the relative label stays readable.
 */
export function advertisedNestedScan(scan: NestedScan | undefined): NestedScan | undefined {
  if (scan === undefined) return undefined;
  return {
    ...scan,
    stores: scan.stores.map((store) => {
      const rawRel = store.rawRel ?? store.rel;
      return {
        ...store,
        rawRel,
        rel: `${rawRel} (${advertiseRoot(store)})`,
      };
    }),
  };
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

interface SummaryResult {
  store: NestedStore | null;
  truncated: boolean;
}

async function summarise(child: string, rel: string, dirName: string, maxMemoryBytes: number): Promise<SummaryResult> {
  const storeDir = join(child, dirName, "memory");
  const markerFile = join(storeDir, VERSION_FILE);
  let markerInfo;
  try {
    markerInfo = await stat(markerFile);
  } catch (error) {
    if (isMissing(error)) return { store: null, truncated: false };
    throw error;
  }
  if (!markerInfo.isFile()) return { store: null, truncated: false };
  const markerRead = await readMarkerJson(markerFile, markerInfo.size);
  if (markerRead.status === "too-large") return { store: null, truncated: true };
  let marker: unknown;
  try {
    marker = JSON.parse(markerRead.text);
  } catch {
    // A malformed marker may be a transient write or corruption; leave the
    // scan incomplete rather than treating the bank as definitively gone.
    return { store: null, truncated: true };
  }
  if (typeof marker !== "object" || marker === null) return { store: null, truncated: true };
  if ((marker as { version?: unknown }).version !== CURRENT_VERSION) return { store: null, truncated: false };

  const memoryFile = join(storeDir, "MEMORY.md");
  let info: Awaited<ReturnType<typeof stat>> | null = null;
  try {
    info = await stat(memoryFile);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (info !== null && !info.isFile()) return { store: null, truncated: false };

  let text = "";
  let capped = false;
  if (info !== null) {
    text = await readCapped(memoryFile, info.size, maxMemoryBytes);
    capped = info.size > maxMemoryBytes;
  }
  const canonical = await canonicalPath(child);
  // Resolve the store directory itself, not only the child: a linked `.agents`
  // directory points at another physical bank and must share its identity.
  const canonicalStoreDir = await canonicalPath(storeDir);
  const paths: StorePaths = {
    scope: "local",
    dir: canonicalStoreDir,
    memoryFile: join(canonicalStoreDir, "MEMORY.md"),
    recoveryDir: join(canonicalStoreDir, "recovery"),
    notesDir: join(canonicalStoreDir, "notes"),
  };
  // Count only notes the catalogue can actually read, matching memory_read.
  // A note that exists but is invalid/unreadable is indeterminate, not gone.
  const notesScan = await readNotesWithStatus(paths);
  const truncated = capped || notesScan.incomplete || notesScan.invalid.length > 0;
  const facts = info === null ? 0 : parseEntries(text).length;
  const notes = notesScan.notes.length;
  // A notes-only store is a real bank; a marker with neither an index file nor
  // a readable note is not advertised.
  if (facts === 0 && notes === 0) return { store: null, truncated };
  return {
    store: {
      root: canonical,
      rel,
      memoryFile: paths.memoryFile,
      facts,
      notes,
      bytes: info?.size ?? 0,
    },
    truncated,
  };
}

/**
 * Under repo-shared, a linked worktree resolves to the main repository root,
 * so the worktree directory must not be advertised as a separate nested bank
 * or descended into.
 */
async function isMappedLinkedWorktree(directory: string, configDirName: string): Promise<boolean> {
  try {
    await lstat(join(directory, ".git"));
  } catch {
    return false;
  }
  const resolved = await resolveProjectRoot(directory, {
    policy: "repo-shared",
    explicit: false,
    configDirName,
  });
  if (resolved.status !== "resolved") return false;
  return resolved.root !== await canonicalPath(directory);
}

async function walk(root: string, options: Required<Pick<NestedScanOptions,
  "dirName" | "depth" | "maxDirectories" | "maxStores" | "budgetMs" | "maxMemoryBytes">> & {
    policy: ProjectRootPolicy;
    skip: ReadonlySet<string>;
    signal?: AbortSignal;
    now: () => number;
  }): Promise<NestedScan> {
  const started = options.now();
  const stores: NestedStore[] = [];
  const seen = new Set<string>();
  const seenStores = new Set<string>();
  let visited = 0;
  let truncated = false;
  // Hard limits stop the walk; recoverable partial observations only mark it
  // incomplete so later children can still be found.
  let halted = false;

  const stop = () => {
    if (halted) return true;
    if (options.signal?.aborted === true) {
      truncated = true;
      halted = true;
      return true;
    }
    if (options.now() - started > options.budgetMs) {
      truncated = true;
      halted = true;
      return true;
    }
    return false;
  };

  async function descend(directory: string, level: number): Promise<void> {
    if (stop() || level > options.depth) return;
    let handle;
    try {
      handle = await opendir(directory);
    } catch {
      truncated = true;
      return;
    }
    const names: string[] = [];
    try {
      for await (const entry of handle) {
        // A symlinked directory is neither probed nor followed: it can leave
        // the tree or loop back into it.
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (entry.name === ".git" || entry.name.startsWith(".") || options.skip.has(entry.name)) continue;
        names.push(entry.name);
        if (names.length > MAX_ENTRIES_PER_DIRECTORY) {
          truncated = true;
          halted = true;
          break;
        }
      }
    } catch {
      // An unreadable directory contributes nothing and makes this a partial scan.
      truncated = true;
    }
    names.sort();
    for (const name of names) {
      if (stop()) return;
      if (visited >= options.maxDirectories) {
        truncated = true;
        halted = true;
        return;
      }
      visited++;
      const child = join(directory, name);
      // Git metadata is never a workspace, and a linked worktree mapped back
      // to the main repository is not a separate nested bank.
      if (options.policy === "repo-shared" &&
          await isMappedLinkedWorktree(child, options.dirName)) continue;
      const rel = relative(root, child).split(sep).join("/");
      let summary: SummaryResult;
      try {
        summary = await summarise(child, rel, options.dirName, options.maxMemoryBytes);
      } catch {
        // A failed probe is unknown, not proof that no bank exists there.
        truncated = true;
        summary = { store: null, truncated: false };
      }
      if (summary.truncated) truncated = true;
      const found = summary.store;
      if (found !== null) {
        // A bank is a leaf: the child's own subdirectories belong to it.
        // Deduplicate by canonical workspace root and canonical physical store,
        // so a linked `.agents` directory is not reported as a second bank.
        const storeKey = dirname(found.memoryFile);
        if (!seen.has(found.root) && !seenStores.has(storeKey)) {
          if (stores.length < options.maxStores) {
            seen.add(found.root);
            seenStores.add(storeKey);
            stores.push(found);
          } else {
            truncated = true;
            halted = true;
          }
        }
        continue;
      }
      await descend(child, level + 1);
    }
  }

  await descend(root, 1);
  stores.sort((a, b) => a.rel.localeCompare(b.rel));
  return { stores, visited, truncated, ms: Math.max(0, options.now() - started) };
}

interface CacheEntry {
  at: number;
  key: string;
  promise: Promise<NestedScan>;
}

const cache = new Map<string, CacheEntry>();

function cacheKey(root: string, options: NestedScanOptions): string {
  const skip = [...new Set(options.skip ?? [])].sort().join("\0");
  return [
    root, options.dirName, options.policy ?? "repo-shared", options.rootIsResolved === true ? "resolved" : "resolve",
    options.depth ?? DEFAULT_DEPTH,
    options.maxDirectories ?? DEFAULT_MAX_DIRECTORIES, options.maxStores ?? DEFAULT_MAX_STORES,
    options.budgetMs ?? DEFAULT_BUDGET_MS, options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES,
    skip,
  ].join("\0");
}

/** Drop the cached walk of one root, or of every root. */
export function invalidateNestedScan(root?: string): void {
  if (root === undefined) {
    cache.clear();
    return;
  }
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${root}\0`)) cache.delete(key);
  }
}

/**
 * Find child workspaces with an initialized bank. Never creates, writes, or
 * throws: a failure is an empty scan, and a reached limit is a partial one.
 */
export function discoverNestedStores(
  root: string,
  options: NestedScanOptions,
): Promise<NestedScan> {
  const now = options.now ?? Date.now;
  const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  // A scan with its own cancellation signal is never shared: its state and
  // partial result belong to that caller only.
  const useCache = ttl > 0 && options.signal === undefined;
  const key = cacheKey(root, options);

  if (useCache) {
    const hit = cache.get(key);
    if (hit !== undefined && now() - hit.at < ttl) {
      cache.delete(key);
      cache.set(key, hit); // Most recently used last.
      return hit.promise;
    }
    cache.delete(key);
  }

  const policy = options.policy ?? "repo-shared";
  let cacheable = useCache;
  let scan: Promise<NestedScan>;
  scan = (async () => {
    // Discovery starts from the resolved workspace root, then never throws:
    // a failure is an empty scan. An already-resolved root is scanned exactly,
    // without a second policy resolution that could climb out of it.
    let scanRoot: string;
    if (options.rootIsResolved === true) {
      scanRoot = await canonicalPath(root);
    } else {
      const resolved = await resolveProjectRoot(root, {
        policy,
        explicit: false,
        configDirName: options.dirName,
      });
      if (resolved.status === "error") {
        cacheable = false;
        return emptyScan();
      }
      scanRoot = resolved.root;
    }
    const result = await walk(scanRoot, {
      dirName: options.dirName,
      policy,
      depth: options.depth ?? DEFAULT_DEPTH,
      maxDirectories: options.maxDirectories ?? DEFAULT_MAX_DIRECTORIES,
      maxStores: options.maxStores ?? DEFAULT_MAX_STORES,
      budgetMs: options.budgetMs ?? DEFAULT_BUDGET_MS,
      maxMemoryBytes: options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES,
      skip: new Set([...SKIPPED, ...(options.skip ?? []), options.dirName]),
      signal: options.signal,
      now,
    });
    if (result.truncated || options.signal?.aborted === true) cacheable = false;
    return result;
  })().catch(() => {
    cacheable = false;
    return emptyScan();
  }).then((result) => {
    // Partial, cancelled, or failed scans are never reused as definitive.
    if (!cacheable && useCache && cache.get(key)?.promise === scan) cache.delete(key);
    return result;
  });

  if (!useCache) return scan;
  cache.set(key, { at: now(), key, promise: scan });
  while (cache.size > CACHE_KEYS) {
    const oldest = cache.keys().next();
    if (oldest.done === true) break;
    cache.delete(oldest.value);
  }
  return scan;
}

export interface NestedFormatOptions {
  /** Whole section, header included, is capped at this many characters. */
  maxChars: number;
  /** Store lines at most in the section. */
  maxStores?: number;
}

/** `52 facts, 1 note`, in the shared one-word-for-one-thing form. */
export function describeCounts(facts: number, notes: number): string {
  return `${facts} ${facts === 1 ? "fact" : "facts"}, ${notes} ${notes === 1 ? "note" : "notes"}`;
}

/**
 * The injected block for nested banks: a two-line header and one line per
 * workspace. Whole lines are kept; the last one counts what did not fit, so a
 * path is never cut in half. Same scan => same bytes.
 */
export function formatNestedStores(
  scan: NestedScan,
  options: NestedFormatOptions,
): string {
  const stores = scan.stores.slice(0, options.maxStores ?? scan.stores.length);
  if (stores.length === 0) return "";
  // Plain sentences, no tool shorthand: the same text reaches every host's prompt.
  const header = "## Nested workspace memory\n" + NESTED_SECTION_HEADER +
    (scan.truncated ? " [scan incomplete]" : "");
  const lines = stores.map((store) => `- ${store.rel} — ${describeCounts(store.facts, store.notes)}`);
  const more = (omitted: number) => `- +${omitted} more (memory_status)`;
  const render = (kept: number) => {
    const omitted = lines.length - kept;
    const tail = omitted > 0 ? `\n${more(omitted)}` : "";
    return `${header}\n${lines.slice(0, kept).join("\n")}${tail}`;
  };

  // Whole lines only: a path must never be cut in half. The count of what did
  // not fit is itself a line, so its room is reserved before choosing.
  let kept = 0;
  for (let candidate = 1; candidate <= lines.length; candidate++) {
    if (render(candidate).length <= options.maxChars) kept = candidate;
    else break;
  }
  if (kept === 0) {
    const only = `${header}\n${more(lines.length)}`;
    return only.length <= options.maxChars ? only : "";
  }
  return render(kept);
}
