import { existsSync, lstatSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  advertisedNestedScan, assertCurrentStoreVersion, CURRENT_VERSION, DEFAULT_SNAPSHOT_BUDGETS, describeCounts, discoverNestedStores, entryId, noteReference, parseEntries, parseMemoId,
  parseNote, parseProjectRootPolicy, readCatalogueWithEntries, readMemo, readMemoryText, readNotes, readStoreRevision, readStoreSnapshot, readStoreVersion, renderSnapshot as renderCoreSnapshot, resolveNotePath, SNAPSHOT_OVERFLOW_TEXT, storeHasPendingMutation,
  resolveProjectStores, searchStores, shadowWarnings, statMemory, storeHasContent, supersededBy, supersedesIds,
  type Catalogue, type MemoryEntry, type NestedScan, type NoteMetadata, type ProjectRootPolicy, type RenderUsage, type Scope, type SearchHit, type ShadowedBank, type SnapshotBudgets, type StorePaths,
} from "@seangle/remember-core";
import type { ScopeFilter } from "./args.ts";

/** Unusable input or configuration (exit 2). "Nothing found" uses exit 1. */
export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function expandHome(input: string, home = homedir()): string {
  if (input === "~") return home;
  if (input.startsWith("~/")) return join(home, input.slice(2));
  return input;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function optionalIntFromEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function positive(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return Number.isFinite(floored) && floored > 0 ? floored : fallback;
}

/** Build path layout exactly like the adapters, without creating anything. */
export function makeStore(scope: Scope, dir: string): StorePaths {
  return {
    scope,
    dir,
    memoryFile: join(dir, "MEMORY.md"),
    recoveryDir: join(dir, "recovery"),
    notesDir: join(dir, "notes"),
  };
}

/** A path that is intentionally absent: reads against it are empty, never errors. */
function absentStore(scope: Scope, root: string, dirName: string): StorePaths {
  return makeStore(scope, join(root, dirName, ".remember-absent-global"));
}

export interface GlobalCandidate {
  label: string;
  dir: string;
}

/**
 * Known machine-wide store locations, in discovery order. Harness-owned global
 * memory is deliberately not shared, so the CLI probes each and never merges.
 */
export function globalCandidates(env: NodeJS.ProcessEnv = process.env, home = homedir()): GlobalCandidate[] {
  const xdg = env.XDG_DATA_HOME?.trim();
  const dataHome = xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share");
  const dshHome = env.DSH_HOME?.trim();
  const dsh = dshHome && isAbsolute(dshHome) ? dshHome : join(home, ".dsh");
  const candidates: GlobalCandidate[] = [
    { label: "pi", dir: join(home, ".pi", "agent", "memory") },
    { label: "shared", dir: join(home, ".agents", "memory") },
    { label: "opencode", dir: join(dataHome, "opencode", "memory") },
    { label: "dsh", dir: join(dsh, "memory") },
  ];
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.dir)) return false;
    seen.add(candidate.dir);
    return true;
  });
}

/** Presence probe: a marker, an index file or a notes directory is enough. */
export function storePresent(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return existsSync(join(dir, "remember.json")) || existsSync(join(dir, "MEMORY.md")) ||
    existsSync(join(dir, "notes"));
}

export interface CandidateStatus extends GlobalCandidate {
  paths: StorePaths;
  present: boolean;
}

export interface Context {
  root: string;
  target: string;
  dirName: string;
  projectRootPolicy: ProjectRootPolicy;
  shadowed: ShadowedBank[];
  local: StorePaths;
  /** Resolved global store for scoped operations, when unambiguous. */
  global: StorePaths | null;
  globalLabel: string | null;
  ambiguousGlobal: boolean;
  explicitGlobal: boolean;
  candidates: CandidateStatus[];
  /** Store record accepted by core: global falls back to an absent path. */
  stores: Record<Scope, StorePaths>;
  budgets: { global: number; local: number; nested: number };
  /** Core per-section budgets mapped from the scope character settings. */
  snapshotBudgets: SnapshotBudgets;
  /** Nested-bank discovery, as the adapters run it. */
  nested: { on: boolean; depth: number };
}

/**
 * Resolve the workspace store, the global store (explicit, discovered, absent
 * or ambiguous), and the injection budgets. Reads only; nothing is created.
 */
export async function createContext(
  cwd: string,
  options: { root?: string; dirName: string; globalDir?: string; projectRootPolicy?: ProjectRootPolicy },
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<Context> {
  let policy: ProjectRootPolicy;
  try {
    policy = parseProjectRootPolicy(options.projectRootPolicy);
  } catch (error) {
    throw new CliError(errorMessage(error));
  }
  const rootOption = options.root !== undefined
    ? { root: options.root.startsWith("~") ? expandHome(options.root, home) : options.root, explicit: true }
    : {};
  const placeholderGlobal = join(cwd, ".remember-global-placeholder");
  const resolved = await resolveProjectStores(cwd, placeholderGlobal, options.dirName, {
    policy,
    ...rootOption,
  });
  if (resolved.status === "error") throw new CliError(resolved.message);
  const root = resolved.root;
  const target = resolved.target;
  const shadowed = resolved.shadows;
  const local = resolved.stores.local;
  const budgets = {
    global: intFromEnv(env, "REMEMBER_INJECT_CHARS_GLOBAL", 3000),
    local: intFromEnv(env, "REMEMBER_INJECT_CHARS_LOCAL", 3000),
    nested: intFromEnv(env, "REMEMBER_INJECT_CHARS_NESTED", 600),
  };
  const defaults = DEFAULT_SNAPSHOT_BUDGETS;
  const globalCap = positive(budgets.global, 3000);
  const localCap = positive(budgets.local, 3000);
  const nestedCap = positive(budgets.nested, 600);
  const snapshotBudgets: SnapshotBudgets = {
    global: {
      facts: {
        maxChars: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_FACTS_CHARS_GLOBAL"), globalCap),
        maxEntries: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_FACTS_ENTRIES_GLOBAL"), defaults.global.facts.maxEntries),
      },
      notes: {
        maxChars: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_NOTES_CHARS_GLOBAL"), globalCap),
        maxEntries: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_NOTES_ENTRIES_GLOBAL"), defaults.global.notes.maxEntries),
      },
    },
    local: {
      facts: {
        maxChars: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_FACTS_CHARS_LOCAL"), localCap),
        maxEntries: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_FACTS_ENTRIES_LOCAL"), defaults.local.facts.maxEntries),
      },
      notes: {
        maxChars: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_NOTES_CHARS_LOCAL"), localCap),
        maxEntries: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_NOTES_ENTRIES_LOCAL"), defaults.local.notes.maxEntries),
      },
    },
    nested: {
      maxChars: nestedCap,
      maxEntries: positive(optionalIntFromEnv(env, "REMEMBER_INJECT_ENTRIES_NESTED"), defaults.nested.maxEntries),
    },
  };
  const nested = {
    on: env.REMEMBER_NESTED === undefined || !["0", "false", "no", "off"].includes(env.REMEMBER_NESTED.trim().toLowerCase()),
    depth: Math.min(8, intFromEnv(env, "REMEMBER_NESTED_DEPTH", 2)),
  };

  const sameDirectory = (left: string, right: string): boolean => resolve(left) === resolve(right);

  const explicit = options.globalDir?.trim();
  if (explicit) {
    const dir = resolve(cwd, expandHome(explicit, home));
    if (sameDirectory(dir, local.dir)) {
      throw new CliError(`--global-dir must differ from the workspace store (${local.dir}).`);
    }
    const paths = makeStore("global", dir);
    const candidate = { label: "global", dir, paths, present: storePresent(dir) };
    return {
      root, target, dirName: options.dirName, projectRootPolicy: policy, shadowed, local,
      global: paths, globalLabel: "global", ambiguousGlobal: false, explicitGlobal: true,
      candidates: [candidate], stores: { local, global: paths }, budgets, snapshotBudgets, nested,
    };
  }

  // A workspace root equal to $HOME makes ~/.agents/memory both the local store
  // and a discovery candidate; one store must not be read twice.
  const candidates = globalCandidates(env, home)
    .filter((candidate) => !sameDirectory(candidate.dir, local.dir))
    .map((candidate) => ({
      ...candidate,
      paths: makeStore("global", candidate.dir),
      present: storePresent(candidate.dir),
    }));
  const present = candidates.filter((candidate) => candidate.present);
  const chosen = present.length === 1 ? present[0] : null;
  return {
    root, target, dirName: options.dirName, projectRootPolicy: policy, shadowed, local,
    global: chosen?.paths ?? null, globalLabel: chosen?.label ?? null,
    ambiguousGlobal: present.length > 1, explicitGlobal: false,
    candidates,
    stores: { local, global: chosen?.paths ?? absentStore("global", root, options.dirName) },
    budgets, snapshotBudgets, nested,
  };
}

/** Scopes an operation may read; refuses to guess between several global stores. */
export function scopesFor(ctx: Context, filter: ScopeFilter): Scope[] {
  if (filter === "local") return ["local"];
  if (filter === "both") {
    if (ctx.global) return ["local", "global"];
    if (ctx.ambiguousGlobal) return ["local"];
    return ["local"];
  }
  if (ctx.global) return ["global"];
  if (ctx.ambiguousGlobal) {
    const labels = ctx.candidates.filter((candidate) => candidate.present)
      .map((candidate) => `${candidate.label} (${candidate.dir})`).join(", ");
    throw new CliError(`Several global memory stores exist: ${labels}. Choose one with --global-dir <dir>.`);
  }
  throw new CliError("No global memory store found. Pass --global-dir <dir> to select one.");
}

export function scopeLabel(ctx: Context, scope: Scope): string {
  return scope === "local" ? "local" : ctx.globalLabel ?? "global";
}

/** Refuse to render an unmarked or unsupported store from any CLI command. */
async function assertScopesCurrent(ctx: Context, scopes: Scope[]): Promise<void> {
  for (const scope of scopes) {
    try {
      await assertCurrentStoreVersion(ctx.stores[scope]);
      await readStoreRevision({ dir: ctx.stores[scope].dir });
    } catch (error) {
      throw new CliError(`${scopeLabel(ctx, scope)}: ${errorMessage(error)}`, 1);
    }
  }
}

/** Duplicate of the budgets rule so summaries match what an agent would inject. */
export interface SnapshotInfo {
  globalLabel: string;
  text: string;
  chars: number;
  globalChars: number;
  localChars: number;
  nestedChars: number;
  globalBudget: number;
  localBudget: number;
  nestedBudget: number;
  /** Per-section renderer usage; drives status and JSON output. */
  usage: RenderUsage;
  /** Effective per-section budgets after config mapping. */
  budgets: SnapshotBudgets;
  warnings: string[];
}

const EMPTY_CATALOGUE: Catalogue = { text: "", facts: [], notes: [] };

async function catalogueFor(store: StorePaths, label: string): Promise<{ catalogue: Catalogue; warning: string | null }> {
  try {
    await assertCurrentStoreVersion(store);
    await readStoreRevision({ dir: store.dir });
  } catch (error) {
    return { catalogue: EMPTY_CATALOGUE, warning: `${label}: ${errorMessage(error)}` };
  }
  try {
    return { catalogue: await readCatalogueWithEntries(store), warning: null };
  } catch (error) {
    return { catalogue: EMPTY_CATALOGUE, warning: `${label}: ${errorMessage(error)}` };
  }
}

/** Child workspaces that keep a bank of their own, as the adapters find them. */
export async function nestedFor(ctx: Context): Promise<NestedScan | undefined> {
  if (!ctx.nested.on) return undefined;
  return discoverNestedStores(ctx.root, {
    dirName: ctx.dirName,
    depth: ctx.nested.depth,
    policy: ctx.projectRootPolicy,
    rootIsResolved: true,
  });
}

/** Pair each discovered nested bank's catalogue counts with its revision. */
async function nestedConsistent(scan: NestedScan | undefined): Promise<{
  scan: NestedScan | undefined;
  revisions: Record<string, number>;
}> {
  if (scan === undefined) return { scan: undefined, revisions: {} };
  const revisions: Record<string, number> = {};
  const stores = await Promise.all(scan.stores.map(async (store) => {
    const dir = dirname(store.memoryFile);
    const paths: StorePaths = {
      scope: "local",
      dir,
      memoryFile: store.memoryFile,
      recoveryDir: join(dir, "recovery"),
      notesDir: join(dir, "notes"),
    };
    let snapshot: Awaited<ReturnType<typeof readStoreSnapshot>> | null = null;
    let noteFiles = 0;
    for (let attempt = 1; attempt <= 100; attempt++) {
      const candidate = await readStoreSnapshot(paths);
      let count = 0;
      try {
        const entries = await readdir(paths.notesDir, { recursive: true });
        count = entries.filter((entry) => String(entry).endsWith(".md")).length;
      } catch {
        count = 0;
      }
      if (await storeHasPendingMutation(paths)) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 2));
        continue;
      }
      const after = await readStoreRevision({ dir });
      if (after !== candidate.revision) continue;
      if (await storeHasPendingMutation(paths)) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 2));
        continue;
      }
      if (await readStoreRevision({ dir }) !== candidate.revision) continue;
      snapshot = candidate;
      noteFiles = count;
      break;
    }
    if (snapshot === null) throw new Error(`Nested store revision kept changing while reading ${JSON.stringify(dir)}.`);
    revisions[store.rel] = snapshot.revision;
    return { ...store, facts: snapshot.facts.length, notes: noteFiles };
  }));
  return { scan: { ...scan, stores }, revisions };
}

/** One line per nested bank, for the summary view. */
export function nestedLines(scan: NestedScan | undefined): string[] {
  if (scan === undefined) return [];
  if (scan.stores.length === 0) return [];
  const lines = [`nested banks: ${scan.stores.length} (scanned ${scan.visited} directory/ies in ${scan.ms} ms)`];
  for (const store of scan.stores) {
    lines.push(`  ${store.rel} — ${describeCounts(store.facts, store.notes)}, ${store.bytes} bytes`);
  }
  return lines;
}

export async function snapshotFor(
  ctx: Context,
  globalPaths: StorePaths | null,
  globalLabel: string,
  wrap: boolean,
): Promise<SnapshotInfo> {
  const [global, local, rawNested] = await Promise.all([
    globalPaths ? catalogueFor(globalPaths, globalLabel) : Promise.resolve({ catalogue: EMPTY_CATALOGUE, warning: null }),
    catalogueFor(ctx.local, "local"),
    nestedFor(ctx),
  ]);
  let nested = rawNested;
  let nestedWarning: string | null = null;
  try {
    nested = (await nestedConsistent(rawNested)).scan;
  } catch (error) {
    nested = undefined;
    nestedWarning = `nested: ${errorMessage(error)}`;
  }
  const rendered = renderCoreSnapshot(
    { global: global.catalogue, local: local.catalogue, nested: advertisedNestedScan(nested) },
    {
      budgets: ctx.snapshotBudgets,
      projectName: basename(ctx.root),
      wrap,
    },
  );
  const hasContent = local.catalogue.facts.length > 0 || local.catalogue.notes.length > 0 ||
    global.catalogue.facts.length > 0 || global.catalogue.notes.length > 0 ||
    (nested?.stores.length ?? 0) > 0;
  const text = rendered.text === "" && hasContent ? SNAPSHOT_OVERFLOW_TEXT : rendered.text;
  return {
    globalLabel,
    text,
    chars: text.length,
    globalChars: rendered.usage.global.facts.chars + rendered.usage.global.notes.chars,
    localChars: rendered.usage.local.facts.chars + rendered.usage.local.notes.chars,
    nestedChars: rendered.usage.nested.chars,
    globalBudget: ctx.budgets.global,
    localBudget: ctx.budgets.local,
    nestedBudget: ctx.budgets.nested,
    usage: rendered.usage,
    budgets: ctx.snapshotBudgets,
    warnings: [
      ...shadowWarnings(ctx.shadowed, ctx.local.dir),
      global.warning,
      local.warning,
      nestedWarning,
    ].filter((warning): warning is string => warning !== null),
  };
}

export interface StoreInfo {
  label: string;
  scope: Scope;
  dir: string;
  exists: boolean;
  version: number | null;
  needsMigration: boolean;
  facts: number;
  superseded: number;
  notes: number;
  recovery: number;
  bytes: number;
  /** Committed mutation revision; missing `.revision` reads 0 and creates nothing. */
  revision: number | null;
  error: string | null;
}

export async function describeStore(label: string, paths: StorePaths): Promise<StoreInfo> {
  try {
    const [version, stat, hasContent] = await Promise.all([
      readStoreVersion(paths),
      statMemory(paths),
      storeHasContent(paths),
    ]);
    if (version !== null && version !== CURRENT_VERSION) {
      throw new Error(`Unsupported store version ${version} at ${JSON.stringify(paths.dir)}.`);
    }
    return {
      label, scope: paths.scope, dir: paths.dir, exists: stat.exists,
      version, needsMigration: version === null && hasContent,
      facts: stat.entries, superseded: stat.superseded, notes: stat.notesCount, recovery: stat.recoveryCount, bytes: stat.bytes,
      revision: stat.revision,
      error: null,
    };
  } catch (error) {
    return {
      label, scope: paths.scope, dir: paths.dir, exists: false,
      version: null, needsMigration: false, facts: 0, superseded: 0, notes: 0, recovery: 0, bytes: 0, revision: null,
      error: errorMessage(error),
    };
  }
}

export interface StoreSummary {
  workspace: string;
  dirName: string;
  local: StoreInfo;
  candidates: StoreInfo[];
  ambiguousGlobal: boolean;
  globalLabel: string | null;
  snapshots: SnapshotInfo[];
  /** Child workspaces with a bank of their own, when discovery is on. */
  nested: { rel: string; facts: number; notes: number; bytes: number; revision: number }[];
  warnings: string[];
}

function storeWarning(info: StoreInfo): string[] {
  if (info.error) return [`${info.label}: ${info.error}`];
  if (info.needsMigration) return [`${info.label}: content without remember.json — needs an explicit migration`];
  return [];
}

export async function summarize(ctx: Context, wrap = true): Promise<StoreSummary> {
  const local = await describeStore("local", ctx.local);
  const candidates = await Promise.all(ctx.candidates.map((candidate) =>
    describeStore(candidate.label, candidate.paths)));
  const present = ctx.candidates.filter((candidate) => candidate.present);
  const targets = ctx.explicitGlobal || ctx.ambiguousGlobal || !ctx.global
    ? present
    : present.filter((candidate) => candidate.label === ctx.globalLabel);
  const snapshots = await Promise.all(targets.map((candidate) =>
    snapshotFor(ctx, candidate.paths, candidate.label, wrap)));
  const scan = await nestedFor(ctx);
  const warnings = [
    ...shadowWarnings(ctx.shadowed, ctx.local.dir),
    ...[local, ...candidates].flatMap(storeWarning),
  ];
  if (ctx.ambiguousGlobal) {
    warnings.push(`several global stores found (${present.map((candidate) => candidate.label).join(", ")}); scoped commands need --global-dir`);
  }
  let nested: { rel: string; facts: number; notes: number; bytes: number; revision: number }[];
  try {
    const paired = await nestedConsistent(scan);
    nested = (paired.scan?.stores ?? []).map((store) => ({
      rel: store.rel,
      facts: store.facts,
      notes: store.notes,
      bytes: store.bytes,
      revision: paired.revisions[store.rel],
    }));
  } catch (error) {
    throw new CliError(`nested: ${errorMessage(error)}`, 2);
  }
  return {
    workspace: ctx.root, dirName: ctx.dirName, local, candidates,
    ambiguousGlobal: ctx.ambiguousGlobal, globalLabel: ctx.globalLabel,
    snapshots,
    nested,
    warnings,
  };
}

export interface FactView {
  scope: Scope;
  id: string | null;
  created: string | null;
  line: string;
  storeLabel: string;
}

export interface NoteView {
  scope: Scope;
  id: string;
  rel: string;
  path: string;
  description: string;
  created: string;
  modified: string;
  storeLabel: string;
}

export interface MissingNoteView {
  scope: Scope;
  ref: string;
  id: string | null;
}

export interface Listing {
  workspace: string;
  scopes: Scope[];
  facts: FactView[];
  notes: NoteView[];
  missing: MissingNoteView[];
  stores: StoreInfo[];
  warnings: string[];
}

const META_TIMESTAMP = /<!--\s*([0-9T:.+Z-]+)\s+\[([a-f0-9]{8})\]/i;

export function entryTimestamp(entry: MemoryEntry): string | null {
  return META_TIMESTAMP.exec(entry.meta ?? "")?.[1] ?? null;
}

function relPath(path: string): string {
  return path.split(sep).join("/");
}

export async function loadListing(ctx: Context, filter: ScopeFilter): Promise<Listing> {
  const scopes = scopesFor(ctx, filter);
  const facts: FactView[] = [];
  const notes: NoteView[] = [];
  const missing: MissingNoteView[] = [];
  const warnings: string[] = [...shadowWarnings(ctx.shadowed, ctx.local.dir)];
  const stores: StoreInfo[] = [];

  if (ctx.ambiguousGlobal && filter !== "local") {
    warnings.push(`several global stores found; showing local memory only (use --global-dir)`);
  }

  for (const scope of scopes) {
    const paths = ctx.stores[scope];
    const label = scopeLabel(ctx, scope);
    const info = await describeStore(label, paths);
    stores.push(info);
    warnings.push(...storeWarning(info));
    if (info.needsMigration || info.error) continue; // Never present unversioned or unsupported content as current.
    try {
      const entries = parseEntries(await readMemoryText(paths));
      const records = await readNotes(paths);
      const byRel = new Map(records.map((record) => [record.rel, record]));
      for (const entry of entries) {
        if (noteReference(entry) !== null) continue;
        facts.push({
          scope, id: entryId(entry), created: entryTimestamp(entry), line: entry.line,
          storeLabel: label,
        });
      }
      for (const ref of entries.map(noteReference).filter((rel): rel is string => rel !== null)) {
        if (!byRel.has(ref)) missing.push({ scope, ref, id: entries.filter((entry) =>
          noteReference(entry) === ref).map(entryId).find((id) => id !== null) ?? null });
      }
      for (const record of records) {
        notes.push({
          scope, id: record.metadata.id, rel: record.rel, path: record.path,
          description: record.metadata.description, created: record.metadata.created,
          modified: record.metadata.modified, storeLabel: label,
        });
      }
    } catch (error) {
      warnings.push(`${label}: ${errorMessage(error)}`);
    }
  }
  return { workspace: ctx.root, scopes, facts, notes, missing, stores, warnings };
}

/** Read note bodies only for hosts that need them (browse). Keyed `scope:rel`. */
export async function loadBodies(listing: Listing): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();
  await Promise.all(listing.notes.map(async (note) => {
    try {
      const parsed = parseNote(await readFile(note.path, "utf8"));
      bodies.set(`${note.scope}:${note.rel}`, (parsed?.body ?? "").replace(/\s+$/, ""));
    } catch {
      bodies.set(`${note.scope}:${note.rel}`, "");
    }
  }));
  return bodies;
}

export type ShowResult =
  | {
      kind: "note"; id: string; scope: Scope; rel: string; path: string;
      description: string; created: string; modified: string; body: string;
      storeLabel: string; revision: number;
    }
  | {
      kind: "fact"; scope: Scope; id: string | null; created: string | null;
      line: string; meta: string | null; storePath: string; storeLabel: string;
      supersedes: string[]; supersededBy: string[]; revision: number;
    };

function requireFound<T extends { status: string }>(result: T, fallback: string): Extract<T, { status: "found" }> {
  if (result.status !== "found") {
    throw new CliError((result as unknown as { message: string }).message ?? fallback, 1);
  }
  return result as Extract<T, { status: "found" }>;
}

export async function readItem(ctx: Context, input: string, filter: ScopeFilter): Promise<ShowResult> {
  const scopes = scopesFor(ctx, filter);
  await assertScopesCurrent(ctx, scopes);
  const id = parseMemoId(input);
  if (id) {
    const found = requireFound(await readMemo(ctx.stores, input, scopes), `Memo not found: ${input}.`);
    const label = scopeLabel(ctx, found.store.scope);
    const revision = await readStoreRevision({ dir: found.store.dir });
    if (found.noteRel && found.notePath) {
      const parsed = parseNote(found.noteText ?? "");
      const metadata: NoteMetadata | undefined = parsed?.metadata;
      return {
        kind: "note", id, scope: found.store.scope, rel: found.noteRel, path: found.notePath,
        description: metadata?.description ?? found.entry.line,
        created: metadata?.created ?? "", modified: metadata?.modified ?? "",
        body: (parsed?.body ?? found.noteText ?? "").replace(/\s+$/, ""),
        storeLabel: label, revision,
      };
    }
    const factId = entryId(found.entry);
    const entries = parseEntries(found.text);
    return {
      kind: "fact", scope: found.store.scope, id: factId,
      created: entryTimestamp(found.entry), line: found.entry.line,
      meta: found.entry.meta ?? null, storePath: found.store.memoryFile, storeLabel: label,
      supersedes: supersedesIds(found.entry),
      supersededBy: factId === null ? [] : supersededBy(entries, factId)
        .map((entry) => entryId(entry)).filter((value): value is NonNullable<typeof value> => value !== null),
      revision,
    };
  }

  const resolved = resolveNotePath(ctx.stores, input, scopes);
  if (resolved.status === "error") throw new CliError(resolved.message, 1);
  const text = await readFile(resolved.absPath, "utf8");
  const parsed = parseNote(text);
  if (!parsed) throw new CliError(`Note has no valid frontmatter: ${input}`, 1);
  const revision = await readStoreRevision({ dir: resolved.store.dir });
  return {
    kind: "note", id: parsed.metadata.id, scope: resolved.store.scope,
    rel: relPath(resolved.rel), path: resolved.absPath,
    description: parsed.metadata.description, created: parsed.metadata.created,
    modified: parsed.metadata.modified, body: parsed.body.replace(/\s+$/, ""),
    storeLabel: scopeLabel(ctx, resolved.store.scope), revision,
  };
}

export interface SearchResult {
  query: string;
  scopes: Scope[];
  hits: SearchHit[];
}

export async function runSearch(ctx: Context, query: string, filter: ScopeFilter, limit: number): Promise<SearchResult> {
  const scopes = scopesFor(ctx, filter);
  await assertScopesCurrent(ctx, scopes);
  const hits = await searchStores(ctx.stores, query, scopes, limit);
  return { query, scopes, hits };
}

export interface RecoveryView {
  id: string;
  scope: Scope;
  kind: "forget" | "update" | "unknown";
  timestamp: string | null;
  entries: number;
  notes: number;
  memoId: string | null;
  error: string | null;
}

export interface RecoveryResult {
  records: RecoveryView[];
  warnings: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read-only inventory of recovery records; the schema is core's public format. */
export async function readRecovery(ctx: Context, filter: ScopeFilter): Promise<RecoveryResult> {
  const scopes = scopesFor(ctx, filter);
  await assertScopesCurrent(ctx, scopes);
  const records: RecoveryView[] = [];
  const warnings: string[] = [];
  if (ctx.ambiguousGlobal && filter !== "local") {
    warnings.push("several global stores found; showing local memory only (use --global-dir)");
  }
  for (const scope of scopes) {
    const store = ctx.stores[scope];
    if (!existsSync(store.recoveryDir)) continue;
    try {
      if (lstatSync(store.recoveryDir).isSymbolicLink()) {
        warnings.push(`${scopeLabel(ctx, scope)}: recovery directory is a symlink; not listed`);
        continue;
      }
    } catch (error) {
      warnings.push(`${scopeLabel(ctx, scope)}: ${errorMessage(error)}`);
      continue;
    }
    const files = (await readdir(store.recoveryDir)).filter((file) => file.endsWith(".json")).sort();
    for (const file of files) {
      const id = file.slice(0, -".json".length);
      const base: RecoveryView = {
        id, scope, kind: "unknown", timestamp: null, entries: 0, notes: 0, memoId: null, error: null,
      };
      try {
        const value: unknown = JSON.parse(await readFile(join(store.recoveryDir, file), "utf8"));
        if (!isObject(value)) throw new Error("record is not an object");
        const kind = value.kind === "update" ? "update" : value.kind === undefined || value.kind === "forget"
          ? "forget" : "unknown";
        records.push({
          ...base, kind,
          timestamp: typeof value.timestamp === "string" ? value.timestamp : null,
          entries: Array.isArray(value.entries) ? value.entries.length : 0,
          notes: Array.isArray(value.notes) ? value.notes.length : 0,
          memoId: typeof value.memoId === "string" ? value.memoId : null,
        });
      } catch (error) {
        records.push({ ...base, error: errorMessage(error) });
      }
    }
  }
  return { records, warnings };
}
