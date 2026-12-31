import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  advertisedNestedScan,
  appendEntry,
  assertCurrentStoreVersion,
  CURRENT_VERSION,
  describeCounts,
  discoverNestedStores,
  entryId,
  ensureStoreVersion,
  FACT_LIMIT,
  factTooLong,
  findSimilar,
  forgetEntries,
  initializeMemory,
  noteReference,
  parseEntries,
  physicalStoreDir,
  prepareWriteTarget,
  readCatalogue,
  readCatalogueWithEntries,
  readMemoryText,
  readMemo,
  readStoreRevision,
  readStoreSnapshot,
  readStoreVersion,
  renderSnapshot as renderCoreSnapshot,
  resolveNotePath,
  restoreEntry,
  ROOT_PARAMETER_TEXT,
  SCOPE_READ_TEXT,
  SCOPE_WRITE_TEXT,
  SUPERSEDES_PARAMETER_TEXT,
  searchStores,
  shadowWarnings,
  statMemory,
  storeHasPendingMutation,
  StoreRevisionError,
  TOOL_COPY,
  resolveSupersedes,
  supersedesTargetError,
  supersededBy,
  supersedesIds,
  stripSupersedesTokens,
  UPDATE_CONTENT_PARAMETER_TEXT,
  UPDATE_FIND_PARAMETER_TEXT,
  UPDATE_REPLACE_PARAMETER_TEXT,
  resolveUpdate,
  updateMemo,
  validNoteSlug,
  workspaceAccessError,
  workspaceRootOf,
  writeNote,
  type Catalogue,
  type MemoryEntry,
  type RenderUsage,
  type NestedScan,
  type Scope,
  type SnapshotRevisions,
  type SnapshotState,
  type StorePaths,
  stateFromCatalogue,
} from "@seangle/remember-core";
import { detectMigrations, migrate, type MigrationReport } from "@seangle/remember-migrators";
import {
  expandHome,
  legacySource,
  snapshotBudgets,
  storesFor,
  type RememberConfig,
  type ResolvedStores,
} from "./context.ts";

const READ_CAP = { maxBytes: 20_000, maxLines: 400 };
const NOTE_CAP = { maxBytes: 30_000, maxLines: 600 };
const MAX_DESCRIPTION = 300;

export interface ToolExec {
  sessionID: string;
  signal?: AbortSignal;
}

export interface ToolContext {
  config: RememberConfig;
  /** The session's workspace directory. Sessions can move, so this is resolved per call. */
  cwdOf(exec: ToolExec): Promise<string>;
}

/** Store directories read by one call, mapped to the revision in that result. */
export type ObservedBanks = Record<string, number>;

export interface MutationInfo {
  /** Scope of the store the successful tool changed. */
  scope: Scope;
  /** Store directory that changed. */
  dir: string;
  beforeRevision: number;
  afterRevision: number;
  /** Fact IDs the tool result says changed. */
  factIds?: string[];
  /** Fact lines without a memo ID that the tool result says changed. */
  factLines?: string[];
  /** Note relative paths the tool result says changed. */
  noteRels?: string[];
  /** Maximum catalogue changes this mutation can account for. */
  maxChanges: number;
  /** Expected revision step; default 1, 0 for a migration that does not bump revisions. */
  revisionStep?: number;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
  /** Banks whose content this successful result actually showed. */
  observed?: ObservedBanks;
  /** True only when the result showed the complete global catalogue, not a filtered view. */
  fullGlobal?: boolean;
  /** Structured description of one successful store mutation, for self-write baseline advance. */
  mutation?: MutationInfo;
}

type JsonSchema = Record<string, unknown>;

const ROOT_PARAMETER: JsonSchema = {
  type: "string",
  minLength: 1,
  description: ROOT_PARAMETER_TEXT,
};

const SCOPE_WRITE: JsonSchema = {
  type: "string",
  enum: ["local", "global"],
  description: SCOPE_WRITE_TEXT,
};

const SCOPE_READ: JsonSchema = {
  type: "string",
  enum: ["local", "global", "both"],
  description: SCOPE_READ_TEXT,
};

/** Plain JSON Schema: OpenCode accepts it directly, so the adapter needs no schema library. */
function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

/** Keep the tail: memory reads are catalogues, where recent entries matter most. */
function truncateTail(
  text: string,
  cap: { maxBytes: number; maxLines: number },
): { text: string; truncated: boolean; lines: number; totalLines: number } {
  const lines = text.split("\n");
  let kept = lines;
  if (lines.length > cap.maxLines) kept = lines.slice(-cap.maxLines);
  const before = kept.join("\n");
  let body = before;
  if (Buffer.byteLength(body, "utf8") > cap.maxBytes) {
    body = body.slice(-cap.maxBytes);
    const firstBreak = body.indexOf("\n");
    if (firstBreak === 0) body = body.slice(1);
    else if (firstBreak > 0) body = body.slice(firstBreak + 1);
  }
  const truncated = kept.length !== lines.length || body !== before;
  const shownLines = body === "" ? 0 : body.split("\n").length;
  return { text: body, truncated, lines: shownLines, totalLines: lines.length };
}

function resolveScopes(param: string | undefined): Scope[] {
  if (param === "global") return ["global"];
  if (param === "local") return ["local"];
  return ["global", "local"];
}

/** Scope list without a second name for the same physical store (local wins). */
async function effectiveReadScopes(
  stores: Record<Scope, StorePaths>,
  scopes: Scope[],
): Promise<Scope[]> {
  if (scopes.length < 2) return scopes;
  const [localKey, globalKey] = await Promise.all([
    physicalStoreDir(stores.local.dir),
    physicalStoreDir(stores.global.dir),
  ]);
  return localKey === globalKey ? scopes.filter((scope) => scope !== "global") : scopes;
}

function formatTruncated(t: ReturnType<typeof truncateTail>): string {
  return t.truncated ? `${t.text}\n[truncated: showing ${t.lines}/${t.totalLines} lines]` : t.text;
}

function formatEntry(entry: MemoryEntry): string {
  const id = entryId(entry);
  return `${id ? `[id=${id}] ` : ""}${entry.line}`;
}

function restoreHint(recoveryId: string, scope: Scope, root?: string): string {
  const args = { recoveryId, scope, ...(scope === "local" && root !== undefined ? { root } : {}) };
  return `Undo with memory_restore(${JSON.stringify(args)}).`;
}

function failure(message: string): ToolResult {
  return { text: message, isError: true };
}

/** Store-directory revision; malformed sidecars propagate, missing is 0. */
async function revisionOfStoreDir(dir: string): Promise<number> {
  return readStoreRevision({ dir });
}

/** Read one store around a non-snapshot read; observe only an unchanged revision. */
async function observeRead<T>(
  store: StorePaths,
  read: () => Promise<T>,
): Promise<{ value: T; observed?: ObservedBanks }> {
  const before = await readStoreRevision({ dir: store.dir });
  const value = await read();
  const after = await readStoreRevision({ dir: store.dir });
  return before === after ? { value, observed: { [store.dir]: after } } : { value };
}

/** Observed revisions for a successful stable search read. */
function observedUnchanged(before: ReadonlyMap<Scope, number>, stores: Record<Scope, StorePaths>, scopes: readonly Scope[], after: ReadonlyMap<Scope, number>): ObservedBanks {
  const observed: ObservedBanks = {};
  for (const scope of scopes) {
    if (before.get(scope) === after.get(scope)) observed[stores[scope].dir] = after.get(scope)!;
  }
  return observed;
}

/** Read nested bank content and revision consistently, with a paired scan copy. */
export async function readNestedConsistent(scan: NestedScan | undefined): Promise<{
  scan: NestedScan | undefined;
  revisions: Record<string, number>;
  observed: ObservedBanks;
}> {
  if (scan === undefined) return { scan: undefined, revisions: {}, observed: {} };
  const revisions: Record<string, number> = {};
  const observed: ObservedBanks = {};
  let indeterminate = false;
  const results = await Promise.all(scan.stores.map(async (store) => {
    const dir = dirname(store.memoryFile);
    // A cached walk entry can outlive the bank. Recheck its marker before
    // reading so a deleted bank is dropped instead of advertised.
    const version = await readStoreVersion({ dir });
    if (version !== CURRENT_VERSION) return null;
    const paths: StorePaths = {
      scope: "local",
      dir,
      memoryFile: store.memoryFile,
      recoveryDir: join(dir, "recovery"),
      notesDir: join(dir, "notes"),
    };
    let snapshot: Awaited<ReturnType<typeof readStoreSnapshot>> | null = null;
    for (let attempt = 1; attempt <= 100; attempt++) {
      const candidate = await readStoreSnapshot(paths);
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
      break;
    }
    if (snapshot === null) {
      throw new StoreRevisionError(`Nested store revision kept changing while reading ${JSON.stringify(dir)}.`);
    }
    if (!existsSync(paths.memoryFile) && snapshot.notes.length === 0 &&
        (snapshot.invalidNotes?.length ?? 0) === 0 && snapshot.notesIncomplete !== true) {
      return null;
    }
    if ((snapshot.invalidNotes?.length ?? 0) > 0 || snapshot.notesIncomplete === true) {
      indeterminate = true;
    }
    revisions[store.rel] = snapshot.revision;
    observed[dir] = snapshot.revision;
    return { ...store, facts: snapshot.facts.length, notes: snapshot.notes.length };
  }));
  const stores = results.filter((store): store is NonNullable<typeof store> => store !== null);
  return {
    scan: { ...scan, stores, ...(indeterminate ? { truncated: true } : {}) },
    revisions,
    observed,
  };
}

/**
 * Find a legacy store this workspace could migrate. Prefers `.pi/memory`, and
 * also recognizes an in-place store (a copied tree missing only the marker).
 */
export async function detectForWorkspace(cwd: string, config: RememberConfig) {
  const target = join(cwd, config.dirName, "memory");
  const source = legacySource(cwd);
  const candidates = await detectMigrations(source, target);
  if (candidates.length > 0) return candidates[0];
  const inPlace = await detectMigrations(target, target);
  return inPlace[0] ?? null;
}

export function formatReport(report: MigrationReport & { plan?: { source: string; target: string; inPlace: boolean } }): string {
  const lines = [
    `${report.dryRun ? "Dry run" : "Migrated"} ${report.plan?.inPlace ? "in place" : `from ${report.source} to ${report.target}`}: ${report.facts} fact(s), ${report.notes} note(s).`,
  ];
  if (report.wrote.length > 0) lines.push(`Wrote: ${report.wrote.join(", ")}`);
  if (report.skipped.length > 0) lines.push(`Skipped:\n${report.skipped.map((item) => `- ${item.rel}: ${item.reason}`).join("\n")}`);
  if (report.warnings.length > 0) lines.push(`Warnings:\n${report.warnings.map((warning) => `- ${warning}`).join("\n")}`);
  return lines.join("\n");
}

export interface StatusInfo {
  text: string;
  /** Banks whose revision and content this status call actually reported. */
  observed: ObservedBanks;
}

export async function statusInfo(resolved: ResolvedStores, config: RememberConfig): Promise<StatusInfo> {
  const stores = resolved.stores;
  const root = resolved.root;
  const lines: string[] = [];
  const observed: ObservedBanks = {};
  for (const scope of ["global", "local"] as const) {
    const stat = await statMemory(stores[scope]);
    observed[stores[scope].dir] = stat.revision;
    lines.push(stat.exists
      ? `${scope}: ${stat.path} — ${stat.entries} facts, ${stat.superseded} superseded, ${stat.notesCount} notes, ${stat.bytes} bytes, ${stat.recoveryCount} recovery file(s), revision ${stat.revision}`
      : `${scope}: ${stat.path} — no memory yet${scope === "local" ? (config.autoInit ? "; the first write creates it" : "; run memory_init first") : ""}, revision ${stat.revision}`);
  }
  for (const warning of shadowWarnings(resolved.shadows, stores.local.dir)) {
    lines.push(`warning: ${warning}`);
  }
  try {
    const snapshot = await snapshotFor(stores, config, basename(root), root);
    lines.push(`injected snapshot (current session: ${resolved.target}): ${snapshot.text.length} chars (global ${snapshot.globalChars}, local ${snapshot.localChars}, nested ${snapshot.nestedChars})`);
    const usage = snapshot.usage;
    const section = (label: string, use: RenderUsage["nested"]) =>
      `${label} ${use.shown}/${use.total}${use.omitted > 0 ? ` (omitted ${use.omitted}${use.omittedPinned > 0 ? `, ${use.omittedPinned} pinned` : ""})` : ""}`;
    const omitted = usage.total - usage.shown;
    lines.push(`snapshot usage: ${section("global facts", usage.global.facts)}, ${section("global notes", usage.global.notes)}, ` +
      `${section("local facts", usage.local.facts)}, ${section("local notes", usage.local.notes)}, ${section("nested", usage.nested)}; ` +
      `${usage.shown}/${usage.total} entries shown, ${omitted} omitted${usage.truncated ? ", truncated" : ""}`);
  } catch (error) {
    lines.push(`injected snapshot unavailable: ${(error as Error).message}`);
  }
  lines.push(`the session keeps its first snapshot and receives later changes as <system_reminder> messages, ${config.deltaChars} chars each at most`);
  const budgets = snapshotBudgets(config);
  lines.push(`config: dirName=${config.dirName}, projectRootPolicy=${config.projectRootPolicy}, autoInject=${config.autoInject ? "on" : "off"}, autoInit=${config.autoInit ? "on" : "off"}, snapshot budgets global/local ${config.injectCharsGlobal}/${config.injectCharsLocal}; ` +
    `effective facts/notes chars global ${budgets.global.facts.maxChars}/${budgets.global.notes.maxChars}, local ${budgets.local.facts.maxChars}/${budgets.local.notes.maxChars}, nested ${budgets.nested.maxChars}; ` +
    `entries global ${budgets.global.facts.maxEntries}/${budgets.global.notes.maxEntries}, local ${budgets.local.facts.maxEntries}/${budgets.local.notes.maxEntries}, nested ${budgets.nested.maxEntries}`);
  const scan = config.nested ? await nestedFor(root, config) : undefined;
  if (config.nested) {
    const nested = await readNestedConsistent(scan);
    Object.assign(observed, nested.observed);
    const shown = nested.scan;
    lines.push(`nested: ${shown?.stores.length ?? 0} bank(s) below ${root}, ${shown?.visited ?? 0} directory/ies scanned in ${shown?.ms ?? 0} ms` +
      `${shown?.truncated === true ? " (scan incomplete: a limit was reached)" : ""}`);
    for (const store of shown?.stores ?? []) {
      const revision = nested.revisions[store.rel];
      lines.push(`  ${store.rel} — ${describeCounts(store.facts, store.notes)}, ${store.bytes} bytes (${store.memoryFile}), revision ${revision}`);
    }
  } else {
    lines.push("nested: off (the nested option turns it on)");
  }
  return { text: lines.join("\n"), observed };
}

export async function statusText(resolved: ResolvedStores, config: RememberConfig): Promise<string> {
  return (await statusInfo(resolved, config)).text;
}

/** Scan the canonical workspace root's children for banks of their own; never throws. */
export async function nestedFor(root: string, config: RememberConfig): Promise<NestedScan | undefined> {
  if (!config.nested) return undefined;
  return discoverNestedStores(root, {
    dirName: config.dirName,
    depth: config.nestedDepth,
    policy: config.projectRootPolicy,
    rootIsResolved: true,
  });
}

/** A rendered snapshot with the renderer's per-section usage. */
export interface Snapshot {
  text: string;
  globalChars: number;
  localChars: number;
  nestedChars: number;
  usage: RenderUsage;
}

const EMPTY_CATALOGUE: Catalogue = { text: "", facts: [], notes: [] };

/** What a snapshot is rendered from, and the state a later change is derived from. */
export interface SnapshotInputs {
  global: Catalogue;
  local: Catalogue;
  state: SnapshotState;
  /** Revisions from the same consistent read as state, local and global. */
  revisions: SnapshotRevisions;
  nested?: NestedScan;
  /** Stale-hint keys whose physical store is already reported under another scope. */
  suppressedHintKeys?: string[];
}

/** Read the revision of one store directory without creating anything. */
export async function revisionOf(dir: string): Promise<number> {
  return revisionOfStoreDir(dir);
}

/** Read current local/global/nested revisions only, without catalogue bodies. */
export async function readCurrentRevisions(
  stores: Record<Scope, StorePaths>,
  nested?: NestedScan,
): Promise<SnapshotRevisions> {
  const nestedRevisions: Record<string, number> = {};
  for (const store of nested?.stores ?? []) {
    nestedRevisions[store.rel] = await readStoreRevision({ dir: dirname(store.memoryFile) });
  }
  const [local, global] = await Promise.all([
    readStoreRevision({ dir: stores.local.dir }),
    readStoreRevision({ dir: stores.global.dir }),
  ]);
  return { local, global, nested: nestedRevisions };
}

/** Read both stores and the nested banks consistently; malformed revisions throw. */
export async function readSnapshotInputs(
  stores: Record<Scope, StorePaths>,
  config: RememberConfig,
  _cwd: string,
): Promise<SnapshotInputs> {
  const read = async (store: StorePaths) => {
    // A validation or I/O failure is not an empty store: propagate it so the
    // caller keeps its baseline instead of reporting every entry as removed.
    await assertCurrentStoreVersion(store);
    return await readStoreSnapshot(store);
  };
  const root = workspaceRootOf(stores.local);
  const [globalSnapshot, localSnapshot, rawNested, localKey, globalKey] = await Promise.all([
    read(stores.global),
    read(stores.local),
    nestedFor(root, config),
    physicalStoreDir(stores.local.dir),
    physicalStoreDir(stores.global.dir),
  ]);
  const globalDuplicate = globalKey === localKey;
  const suppressedHintKeys: string[] = globalDuplicate ? ["global"] : [];
  // A nested scan can point at the session's own physical store through a
  // linked `.agents` directory; keep each physical bank once, local first.
  let filteredNested = rawNested;
  if (rawNested !== undefined) {
    const seenStoreDirs = new Set<string>([localKey]);
    if (!globalDuplicate) seenStoreDirs.add(globalKey);
    const nestedStores: typeof rawNested.stores = [];
    for (const store of rawNested.stores) {
      const storeKey = await physicalStoreDir(dirname(store.memoryFile));
      if (seenStoreDirs.has(storeKey)) continue;
      seenStoreDirs.add(storeKey);
      nestedStores.push(store);
    }
    filteredNested = { ...rawNested, stores: nestedStores };
  }
  const nested = await readNestedConsistent(filteredNested);
  const globalCatalogue: Catalogue = globalDuplicate ? EMPTY_CATALOGUE : globalSnapshot ?? EMPTY_CATALOGUE;
  const localCatalogue: Catalogue = localSnapshot ?? EMPTY_CATALOGUE;
  const localRevision = localSnapshot?.revision ?? await readStoreRevision({ dir: stores.local.dir });
  const revisions: SnapshotRevisions = {
    local: localRevision,
    global: globalDuplicate
      ? localRevision
      : globalSnapshot?.revision ?? await readStoreRevision({ dir: stores.global.dir }),
    nested: nested.revisions,
  };
  return {
    global: globalCatalogue,
    local: localCatalogue,
    revisions,
    ...(suppressedHintKeys.length > 0 ? { suppressedHintKeys } : {}),
    state: stateFromCatalogue(localCatalogue, advertisedNestedScan(nested.scan), revisions),
    nested: nested.scan,
  };
}

/** Map store directories to the session's local, global and nested banks. */
export interface SessionBank {
  kind: "local" | "global" | "nested";
  rel?: string;
}

export async function sessionBankDirs(
  stores: Record<Scope, StorePaths>,
  config: RememberConfig,
): Promise<Map<string, SessionBank>> {
  const banks = new Map<string, SessionBank>();
  const localKey = await physicalStoreDir(stores.local.dir);
  banks.set(localKey, { kind: "local" });
  const globalKey = await physicalStoreDir(stores.global.dir);
  if (!banks.has(globalKey)) banks.set(globalKey, { kind: "global" });
  const scan = await nestedFor(workspaceRootOf(stores.local), config);
  for (const store of scan?.stores ?? []) {
    const storeKey = await physicalStoreDir(dirname(store.memoryFile));
    if (!banks.has(storeKey)) banks.set(storeKey, { kind: "nested", rel: store.rel });
  }
  return banks;
}

/** Merge observed bank revisions into acknowledgements only for session banks. */
export async function acknowledgeObserved(
  stores: Record<Scope, StorePaths>,
  config: RememberConfig,
  current: SnapshotRevisions | null,
  snapshotAt: SnapshotRevisions | null,
  observed: ObservedBanks | undefined,
): Promise<SnapshotRevisions | null> {
  const base = current ?? snapshotAt;
  if (observed === undefined || Object.keys(observed).length === 0) return base;
  const banks = await sessionBankDirs(stores, config);
  const next: SnapshotRevisions = base === null
    ? { local: 0, global: 0, nested: {} }
    : { local: base.local, global: base.global, ...(base.nested === undefined ? {} : { nested: { ...base.nested } }) };
  let changed = false;
  for (const [dir, revision] of Object.entries(observed)) {
    const bank = banks.get(await physicalStoreDir(dir));
    if (bank === undefined) continue;
    if (bank.kind === "local") {
      if (next.local !== revision) { next.local = revision; changed = true; }
    } else if (bank.kind === "global") {
      if (next.global !== revision) { next.global = revision; changed = true; }
    } else if (bank.rel !== undefined) {
      if (next.nested?.[bank.rel] !== revision) {
        next.nested = { ...(next.nested ?? {}), [bank.rel]: revision };
        changed = true;
      }
    }
  }
  return changed ? next : base;
}

/** Render a snapshot from inputs the caller chose: live reads, or a frozen state. */
export function renderSnapshot(
  inputs: SnapshotInputs,
  config: RememberConfig,
  projectName: string,
): Snapshot {
  const rendered = renderCoreSnapshot(
    { global: inputs.global, local: inputs.local, nested: advertisedNestedScan(inputs.nested) },
    {
      budgets: snapshotBudgets(config),
      projectName,
    },
  );
  return {
    text: rendered.text,
    globalChars: rendered.usage.global.facts.chars + rendered.usage.global.notes.chars,
    localChars: rendered.usage.local.facts.chars + rendered.usage.local.notes.chars,
    nestedChars: rendered.usage.nested.chars,
    usage: rendered.usage,
  };
}

/** Build the live snapshot from both stores; never throws on a missing or invalid store. */
export async function snapshotFor(
  stores: Record<Scope, StorePaths>,
  config: RememberConfig,
  projectName: string,
  cwd: string,
): Promise<Snapshot> {
  return renderSnapshot(await readSnapshotInputs(stores, config, cwd), config, projectName);
}

/** Map the model-facing tools onto the host-agnostic engine. */
/** Structured mutation information for one successful migration into `target`. */
export async function migrationMutationInfo(
  target: string,
  beforeRevision: number,
  afterRevision: number,
): Promise<MutationInfo | undefined> {
  try {
    const paths: StorePaths = {
      scope: "local",
      dir: target,
      memoryFile: join(target, "MEMORY.md"),
      recoveryDir: join(target, "recovery"),
      notesDir: join(target, "notes"),
    };
    const catalogue = await readCatalogueWithEntries(paths);
    const noteRels = catalogue.notes.map((note) => note.rel);
    const knownNotes = new Set(noteRels);
    const factIds: string[] = [];
    const factLines: string[] = [];
    for (const entry of catalogue.facts) {
      const rel = noteReference(entry);
      if (rel !== null && knownNotes.has(rel)) continue;
      const id = entryId(entry);
      if (id !== null) {
        if (!factIds.includes(id)) factIds.push(id);
      } else if (!factLines.includes(entry.line)) {
        factLines.push(entry.line);
      }
    }
    const uniqueNotes = [...new Set(noteRels)];
    return {
      scope: "local",
      dir: target,
      beforeRevision,
      afterRevision,
      ...(factIds.length === 0 ? {} : { factIds }),
      ...(factLines.length === 0 ? {} : { factLines }),
      ...(uniqueNotes.length === 0 ? {} : { noteRels: uniqueNotes }),
      maxChanges: factIds.length + factLines.length + uniqueNotes.length,
      revisionStep: 0,
    };
  } catch {
    return undefined;
  }
}

export function toolSpecs(ctx: ToolContext) {
  /** Resolve stores for one call without changing the session's injected memory. */
  const targetStores = async (root: string | undefined, scopes: Scope[], exec: ToolExec) => {
    const cwd = await ctx.cwdOf(exec);
    return scopes.includes("local")
      ? storesFor(cwd, ctx.config, root !== undefined ? { root } : {})
      : storesFor(cwd, ctx.config);
  };

  /**
   * Validate before creating a store, check for a no-op, mark a new store, then
   * run the mutation through the core locked API.
   */
  const revisionIfPossible = async (store: Pick<StorePaths, "dir">): Promise<number | null> => {
    try {
      return await readStoreRevision({ dir: store.dir });
    } catch {
      return null;
    }
  };

  const mutationOf = (
    scope: Scope,
    store: StorePaths,
    revision: { before: number; after: number } | undefined,
    expected: {
      factIds?: string[];
      factLines?: string[];
      noteRels?: string[];
      maxChanges: number;
    },
  ): MutationInfo | undefined => revision === undefined ? undefined : {
    scope,
    dir: store.dir,
    beforeRevision: revision.before,
    afterRevision: revision.after,
    ...(expected.factIds === undefined ? {} : { factIds: expected.factIds }),
    ...(expected.factLines === undefined ? {} : { factLines: expected.factLines }),
    ...(expected.noteRels === undefined ? {} : { noteRels: expected.noteRels }),
    maxChanges: expected.maxChanges,
  };

  const entriesMutation = (entries: readonly MemoryEntry[]) => {
    const factIds: string[] = [];
    const factLines: string[] = [];
    const noteRels: string[] = [];
    for (const entry of entries) {
      const rel = noteReference(entry);
      if (rel !== null) {
        if (!noteRels.includes(rel)) noteRels.push(rel);
        continue;
      }
      const id = entryId(entry);
      if (id !== null) {
        if (!factIds.includes(id)) factIds.push(id);
      } else if (!factLines.includes(entry.line)) {
        factLines.push(entry.line);
      }
    }
    return { factIds, factLines, noteRels };
  };

  const mutate = async <T>(
    stores: Record<Scope, StorePaths>,
    scope: Scope,
    operation: () => Promise<T>,
    requireInit = true,
    options: {
      noop?: () => Promise<T | undefined> | T | undefined;
      preflight?: () => Promise<string | null> | string | null;
    } = {},
  ): Promise<{ status: "ok"; value: T; revision?: { before: number; after: number } } | { status: "error"; message: string }> => {
    const store = stores[scope];
    if (requireInit) {
      const createsStore = scope === "local" && ctx.config.autoInit;
      // Root and marker validation first; without autoInit a missing index
      // stays an error. Nothing is created before the no-op check.
      const accessError = workspaceAccessError(stores, [scope], !createsStore);
      if (accessError) return { status: "error", message: accessError };
      try {
        await assertCurrentStoreVersion(store);
      } catch (cause) {
        return { status: "error", message: String(cause) };
      }
      if (options.preflight) {
        const preflightError = await options.preflight();
        if (preflightError) return { status: "error", message: preflightError };
      }
      if (options.noop) {
        const value = await options.noop();
        if (value !== undefined) return { status: "ok", value };
      }
      if (createsStore) {
        const error = await prepareWriteTarget(stores, scope, { autoInit: true });
        if (error) return { status: "error", message: error };
      }
    } else {
      const error = workspaceAccessError(stores, [scope], false);
      if (error) return { status: "error", message: error };
    }
    try {
      // Mark a brand-new store before the first write, otherwise the
      // post-write check sees content without a marker and refuses it.
      await ensureStoreVersion(store, { create: true });
    } catch (cause) {
      return { status: "error", message: String(cause) };
    }
    const beforeRevision = await revisionIfPossible(store);
    const value = await operation();
    await ensureStoreVersion(store);
    const afterRevision = await revisionIfPossible(store);
    const revision = beforeRevision !== null && afterRevision !== null
      ? { before: beforeRevision, after: afterRevision }
      : undefined;
    return { status: "ok", value, ...(revision === undefined ? {} : { revision }) };
  };

  /** Reads validate lazily; a store that does not exist yet reads as empty, not as an error. */
  const prepareReads = async (stores: Record<Scope, StorePaths>, scopes: Scope[]): Promise<string | null> => {
    for (const scope of scopes) {
      // Read access only needs a sound workspace root: an uninitialized project
      // store must not hide global memory or block a first search.
      const error = workspaceAccessError(stores, [scope], false);
      if (error) return error;
      try {
        await assertCurrentStoreVersion(stores[scope]);
      } catch (cause) {
        return String(cause);
      }
    }
    return null;
  };

  /** Similar entries in the other scope of this call, not another workspace. */
  const similarInOtherScope = async (stores: Record<Scope, StorePaths>, store: StorePaths, content: string) => {
    const other = store.scope === "local" ? stores.global : stores.local;
    try {
      return findSimilar(parseEntries(await readCatalogue(other)), content);
    } catch {
      return [];
    }
  };

  const similarWarning = (similar: MemoryEntry[], scope: Scope): string =>
    similar.length > 0
      ? `\nNote: similar entry in ${scope === "local" ? "global" : "local"} memory: ${similar[0].line}\nKeep knowledge in ONE scope — memory_forget the copy that does not belong.`
      : "";

  const sameScopeSimilarNote = (similar: MemoryEntry[], scope: Scope): string =>
    similar.length > 0
      ? `\nSimilar fact(s) already in ${scope} memory:\n${similar.map((entry) => {
        const id = entryId(entry);
        return `- ${id ? `[${id}] ` : ""}${entry.line}`;
      }).join("\n")}\nReview them with memory_read, revise one with memory_update, or pass supersedes: ["<id>"] on memory_write to record a replacement.`
      : "";

  return [
    {
      name: "memory_init",
      label: "Memory Init",
      description: TOOL_COPY.memory_init.description,
      promptSnippet: TOOL_COPY.memory_init.promptSnippet,
      promptGuidelines: [...TOOL_COPY.memory_init.promptGuidelines],
      parameters: objectSchema({ root: ROOT_PARAMETER }),
      async execute(args: { root?: string }, exec: ToolExec): Promise<ToolResult> {
        const target = await targetStores(args.root, ["local"], exec);
        if (target.status === "error") return failure(target.message);
        const store = target.stores.local;
        const mutation = await mutate(target.stores, "local", () => initializeMemory(store), false);
        if (mutation.status === "error") return failure(mutation.message);
        const result = mutation.value;
        if (result.status === "error") return failure(result.message);
        return {
          text: result.status === "initialized"
            ? `Initialized local memory: ${store.memoryFile}`
            : `Local memory already initialized: ${store.memoryFile}. Existing content preserved.`,
        };
      },
    },
    {
      name: "memory_write",
      label: "Memory Write",
      description: TOOL_COPY.memory_write.description,
      promptSnippet: TOOL_COPY.memory_write.promptSnippet,
      promptGuidelines: [...TOOL_COPY.memory_write.promptGuidelines],
      parameters: objectSchema({
        content: { type: "string", description: `Single fact to remember (one line, max ${FACT_LIMIT} chars).` },
        supersedes: {
          type: "array",
          items: { type: "string", pattern: "^[a-fA-F0-9]{8}$" },
          description: SUPERSEDES_PARAMETER_TEXT,
        },
        scope: SCOPE_WRITE,
        root: ROOT_PARAMETER,
      }, ["content"]),
      async execute(args: { content: string; supersedes?: string[]; scope?: Scope; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const lengthError = factTooLong(args.content);
        if (lengthError) return failure(lengthError);
        let supersedes: string[] | undefined;
        if (args.supersedes !== undefined) {
          const resolvedSupersedes = resolveSupersedes(args.supersedes);
          if (resolvedSupersedes.status === "error") return failure(resolvedSupersedes.message);
          supersedes = resolvedSupersedes.ids;
        }
        const scope = args.scope ?? "local";
        const target = await targetStores(args.root, [scope], exec);
        if (target.status === "error") return failure(target.message);
        const store = target.stores[scope];
        const mutation = await mutate(target.stores, scope,
          () => appendEntry(store, args.content, supersedes === undefined ? undefined : { supersedes }), true, {
            preflight: async () => args.content.trim() && supersedes !== undefined
              ? await supersedesTargetError(store, supersedes)
              : null,
            noop: () => (args.content.trim() ? undefined : { duplicate: false, line: "", similar: [], supersedes: [] }),
          });
        if (mutation.status === "error") return failure(mutation.message);
        const result = mutation.value;
        if (result.duplicate) {
          return { text: `Duplicate — already in ${scope} memory:\n${(result.existing ?? []).map((entry) => `- ${formatEntry(entry)}`).join("\n")}` };
        }
        if (!result.line) return { text: "Empty content — nothing saved." };
        const similar = await similarInOtherScope(target.stores, store, result.line);
        const mutationInfo = mutationOf(scope, store, mutation.revision, {
          ...(result.id === undefined ? { factLines: [result.line] } : { factIds: [result.id] }),
          maxChanges: 1,
        });
        return {
          text: `Saved to ${scope} memory (${store.memoryFile}). Memo ID: ${result.id}.${sameScopeSimilarNote(result.similar, scope)}${similarWarning(similar, scope)}`,
          ...(mutationInfo === undefined ? {} : { mutation: mutationInfo }),
        };
      },
    },
    {
      name: "memory_store",
      label: "Memory Store Note",
      description: TOOL_COPY.memory_store.description,
      promptSnippet: TOOL_COPY.memory_store.promptSnippet,
      parameters: objectSchema({
        title: { type: "string", description: "Short note description stored in frontmatter and injected into context (max 300 chars). Not a heading." },
        content: { type: "string", description: "Markdown body only; no frontmatter. Include your own heading if useful." },
        slug: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "Concise filename slug: letters/digits separated by hyphens, no date/path/extension. UTC date is prepended.",
        },
        scope: SCOPE_WRITE,
        root: ROOT_PARAMETER,
      }, ["title", "content"]),
      async execute(args: { title: string; content: string; slug?: string; scope?: Scope; root?: string }, exec: ToolExec): Promise<ToolResult> {
        if (!args.title.trim() || /[\x00-\x1f\x7f]/.test(args.title)) return failure("Description must be a nonempty single line.");
        if (!args.content.trim()) return failure("Empty note body — nothing saved.");
        if (args.slug !== undefined && !validNoteSlug(args.slug)) return failure("Invalid slug: use 1–80 letters/digits separated by hyphens, without date, path or extension.");
        if (args.title.length > MAX_DESCRIPTION) return failure(`Title too long (${args.title.length} chars, max ${MAX_DESCRIPTION}).`);
        const scope = args.scope ?? "local";
        const target = await targetStores(args.root, [scope], exec);
        if (target.status === "error") return failure(target.message);
        const store = target.stores[scope];
        const mutation = await mutate(target.stores, scope, () => writeNote(store, args.title, args.content, args.slug));
        if (mutation.status === "error") return failure(mutation.message);
        const result = mutation.value;
        if (result.duplicate) {
          return { text: `Already indexed in ${scope} memory; no note created or overwritten:\n${(result.existing ?? []).map((entry) => `- ${formatEntry(entry)}`).join("\n")}\nRead the existing memo and use memory_update to revise it.` };
        }
        const similar = await similarInOtherScope(target.stores, store, result.indexLine);
        const mutationInfo = result.noteRel === undefined
          ? undefined
          : mutationOf(scope, store, mutation.revision, { noteRels: [result.noteRel], maxChanges: 1 });
        return {
          text: `Stored note: ${result.noteRel}\nMemory file: ${store.memoryFile}\nMemo ID: ${result.id}\nDescription: ${result.indexLine}\nMetadata is stored in the note, not duplicated in MEMORY.md.${similarWarning(similar, scope)}`,
          ...(mutationInfo === undefined ? {} : { mutation: mutationInfo }),
        };
      },
    },
    {
      name: "memory_update",
      label: "Memory Update",
      description: TOOL_COPY.memory_update.description,
      promptSnippet: TOOL_COPY.memory_update.promptSnippet,
      parameters: objectSchema({
        id: { type: "string", pattern: "^[a-fA-F0-9]{8}$", description: "Exact memo ID from index metadata or a tool result (not a recovery ID)." },
        content: { type: "string", description: UPDATE_CONTENT_PARAMETER_TEXT },
        find: { type: "string", description: UPDATE_FIND_PARAMETER_TEXT },
        replace: { type: "string", description: UPDATE_REPLACE_PARAMETER_TEXT },
        supersedes: {
          type: "array",
          items: { type: "string", pattern: "^[a-fA-F0-9]{8}$" },
          description: SUPERSEDES_PARAMETER_TEXT,
        },
        scope: SCOPE_WRITE,
        root: ROOT_PARAMETER,
      }, ["id"]),
      async execute(args: { id: string; content?: string; find?: string; replace?: string; supersedes?: string[]; scope?: Scope; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const resolved = resolveUpdate(args);
        if (resolved.status === "error") return failure(resolved.message);
        const scope = args.scope ?? "local";
        const target = await targetStores(args.root, [scope], exec);
        if (target.status === "error") return failure(target.message);
        const store = target.stores[scope];
        const mutation = await mutate(target.stores, scope, () => updateMemo(store, args.id, resolved.update));
        if (mutation.status === "error") return failure(mutation.message);
        const result = mutation.value;
        if (result.status === "error") return failure(result.message);
        const noteRel = result.status === "updated" ? noteReference(result.entry) : null;
        const mutationInfo = result.status === "updated"
          ? mutationOf(scope, store, mutation.revision, {
            ...(noteRel === null ? { factIds: [args.id] } : { noteRels: [noteRel] }),
            maxChanges: 1,
          })
          : undefined;
        return {
          text: result.status === "unchanged"
            ? `Memo ${args.id} unchanged; nothing written.`
            : `Updated memo ${args.id} in ${scope} memory (${store.dir}). ID, creation date and note reference preserved; note last-modified-date updated.\nRecovery ID: ${result.recoveryId}\n${restoreHint(result.recoveryId, scope, args.root)}`,
          ...(mutationInfo === undefined ? {} : { mutation: mutationInfo }),
        };
      },
    },
    {
      name: "memory_read",
      label: "Memory Read",
      description: TOOL_COPY.memory_read.description,
      promptSnippet: TOOL_COPY.memory_read.promptSnippet,
      promptGuidelines: [...TOOL_COPY.memory_read.promptGuidelines],
      parameters: objectSchema({
        id: { type: "string", pattern: "^[a-fA-F0-9]{8}$", description: "Exact memo ID; returns the index entry and linked note contents." },
        query: { type: "string", description: "Case-insensitive substring filter over catalogue lines." },
        path: { type: "string", description: "Note path to read, e.g. 'notes/2026-08-27-foo.md'." },
        scope: SCOPE_READ,
        root: ROOT_PARAMETER,
      }),
      async execute(args: { id?: string; query?: string; path?: string; scope?: string; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const scopes = resolveScopes(args.scope);
        const target = await targetStores(args.root, scopes, exec);
        if (target.status === "error") return failure(target.message);
        const readScopes = await effectiveReadScopes(target.stores, scopes);
        const preparationError = await prepareReads(target.stores, readScopes);
        if (preparationError) return failure(preparationError);

        if (args.id !== undefined) {
          if (args.query !== undefined || args.path !== undefined) return failure("Specify id alone, or use query/path without id.");
          const before = new Map<Scope, number>();
          for (const scope of readScopes) before.set(scope, await readStoreRevision({ dir: target.stores[scope].dir }));
          const memo = await readMemo(target.stores, args.id, readScopes);
          if (memo.status === "error") return failure(memo.message);
          const linkLines: string[] = [];
          if (memo.noteText === undefined) {
            for (const targetId of supersedesIds(memo.entry)) linkLines.push(`Supersedes [${targetId}].`);
            const ownId = entryId(memo.entry);
            if (ownId !== null) {
              const entries = parseEntries(await readMemoryText(memo.store));
              for (const newer of supersededBy(entries, ownId)) {
                const newerId = entryId(newer);
                if (newerId !== null) linkLines.push(`Superseded by [${newerId}].`);
              }
            }
          }
          const after = await readStoreRevision({ dir: memo.store.dir });
          const observed: ObservedBanks = after === before.get(memo.store.scope) ? { [memo.store.dir]: after } : {};
          const out = `## ${memo.store.scope} memo ${args.id} — ${memo.store.memoryFile}\n\n${memo.entry.meta ?? ""}\n${memo.entry.line}` +
            (linkLines.length > 0 ? `\n\n${linkLines.join("\n")}` : "") +
            (memo.noteText !== undefined ? `\n\n## Note: ${memo.noteRel}\n\n${memo.noteText}` : "");
          return { text: formatTruncated(truncateTail(out, NOTE_CAP)), observed };
        }

        if (args.path !== undefined) {
          const resolved = resolveNotePath(target.stores, args.path, readScopes);
          if (resolved.status === "error") return failure(resolved.message);
          const read = await observeRead(resolved.store, () => readFile(resolved.absPath, "utf8"));
          return {
            text: formatTruncated(truncateTail(`## ${resolved.store.scope} note: ${resolved.rel}\n\n${read.value}`, NOTE_CAP)),
            ...(read.observed === undefined ? {} : { observed: read.observed }),
          };
        }

        const sections: string[] = [];
        const observed: ObservedBanks = {};
        for (const scope of readScopes) {
          const store = target.stores[scope];
          const snapshot = await readStoreSnapshot(store);
          const text = snapshot.text;
          let body = text;
          if (args.query) {
            const q = args.query.toLowerCase();
            body = parseEntries(text)
              .filter((entry) => entry.line.toLowerCase().includes(q) || (entry.meta ?? "").toLowerCase().includes(q))
              .map((entry) => `${entry.meta ? `${entry.meta}\n` : ""}${entry.line}`)
              .join("\n");
          }
          if (!args.query || body.trim().length > 0) observed[store.dir] = snapshot.revision;
          const label = scope === "local" ? `local (${basename(target.root)})` : "global";
          sections.push(`## ${label} memory — ${store.memoryFile}${existsSync(store.memoryFile) ? "" : " (missing)"}\n\n${body.trim() || "(empty)"}`);
        }
        const fullGlobal = !args.query && scopes.includes("global");
        return {
          text: formatTruncated(truncateTail(sections.join("\n\n"), READ_CAP)),
          observed,
          ...(fullGlobal ? { fullGlobal: true } : {}),
        };
      },
    },
    {
      name: "memory_search",
      label: "Memory Search",
      description: TOOL_COPY.memory_search.description,
      promptSnippet: TOOL_COPY.memory_search.promptSnippet,
      parameters: objectSchema({
        query: { type: "string", description: "Search terms." },
        scope: SCOPE_READ,
        root: ROOT_PARAMETER,
      }, ["query"]),
      async execute(args: { query: string; scope?: string; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const scopes = resolveScopes(args.scope);
        const target = await targetStores(args.root, scopes, exec);
        if (target.status === "error") return failure(target.message);
        const readScopes = await effectiveReadScopes(target.stores, scopes);
        const preparationError = await prepareReads(target.stores, readScopes);
        if (preparationError) return failure(preparationError);
        const before = new Map<Scope, number>();
        for (const scope of readScopes) before.set(scope, await readStoreRevision({ dir: target.stores[scope].dir }));
        const hits = await searchStores(target.stores, args.query, readScopes, 20);
        const after = new Map<Scope, number>();
        for (const scope of readScopes) after.set(scope, await readStoreRevision({ dir: target.stores[scope].dir }));
        const hitScopes = new Set(hits.map((hit) => hit.scope));
        const observed = observedUnchanged(
          before, target.stores, readScopes.filter((scope) => hitScopes.has(scope)), after,
        );
        if (hits.length === 0) return { text: "No matches in memory.", observed };
        const lines = hits.map((hit) =>
          `[${hit.scope}/${hit.file}] ${hit.id ? `[id=${hit.id}] ` : ""}${hit.line}${hit.matchLines > 1 ? ` (+${hit.matchLines - 1} more matching lines)` : ""}`,
        );
        return { text: formatTruncated(truncateTail(lines.join("\n"), READ_CAP)), observed };
      },
    },
    {
      name: "memory_forget",
      label: "Memory Forget",
      description: TOOL_COPY.memory_forget.description,
      promptSnippet: TOOL_COPY.memory_forget.promptSnippet,
      parameters: objectSchema({
        text: { type: "string", description: "Text that identifies entries to delete." },
        scope: SCOPE_WRITE,
        root: ROOT_PARAMETER,
      }, ["text"]),
      async execute(args: { text: string; scope?: Scope; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const scope = args.scope ?? "local";
        const target = await targetStores(args.root, [scope], exec);
        if (target.status === "error") return failure(target.message);
        const store = target.stores[scope];
        const mutation = await mutate(target.stores, scope, () => forgetEntries(store, args.text), true, {
          noop: async () => {
            if (!args.text.trim()) return { removed: [], recoveryId: null };
            const q = args.text.toLowerCase();
            const catalogue = await readCatalogueWithEntries(store);
            const matches = catalogue.facts.some((entry) =>
              entry.line.toLowerCase().includes(q) || stripSupersedesTokens(entry.meta).toLowerCase().includes(q)) ||
              catalogue.notes.some((note) =>
                note.entry.line.toLowerCase().includes(q) || stripSupersedesTokens(note.entry.meta).toLowerCase().includes(q));
            return matches ? undefined : { removed: [], recoveryId: null };
          },
        });
        if (mutation.status === "error") return failure(mutation.message);
        const result = mutation.value;
        if (result.recoveryId === null) return { text: `No entries matching "${args.text}" in ${scope} memory.` };
        const expected = entriesMutation(result.removed);
        const mutationInfo = mutationOf(scope, store, mutation.revision, {
          ...(expected.factIds.length === 0 ? {} : { factIds: expected.factIds }),
          ...(expected.factLines.length === 0 ? {} : { factLines: expected.factLines }),
          ...(expected.noteRels.length === 0 ? {} : { noteRels: expected.noteRels }),
          maxChanges: result.removed.length,
        });
        return {
          text: `Removed ${result.removed.length} entr(y/ies) from ${scope} memory (${store.memoryFile}). Recovery id: ${result.recoveryId}\n${restoreHint(result.recoveryId, scope, args.root)}`,
          ...(mutationInfo === undefined ? {} : { mutation: mutationInfo }),
        };
      },
    },
    {
      name: "memory_restore",
      label: "Memory Restore",
      description: TOOL_COPY.memory_restore.description,
      promptSnippet: TOOL_COPY.memory_restore.promptSnippet,
      parameters: objectSchema({
        recoveryId: { type: "string", description: "Recovery id returned by memory_forget or memory_update." },
        scope: SCOPE_READ,
        root: ROOT_PARAMETER,
      }, ["recoveryId"]),
      async execute(args: { recoveryId: string; scope?: string; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const scopes = resolveScopes(args.scope);
        const target = await targetStores(args.root, scopes, exec);
        if (target.status === "error") return failure(target.message);
        const beforeRevisions = new Map<Scope, number>();
        for (const scope of scopes) {
          const revision = await revisionIfPossible(target.stores[scope]);
          if (revision !== null) beforeRevisions.set(scope, revision);
        }
        const result = await restoreEntry(
          target.stores,
          args.recoveryId,
          undefined,
          scopes,
          (store) => workspaceAccessError(target.stores, [store.scope]),
          ensureStoreVersion,
        );
        if (!result) return { text: `No recovery record found for id ${args.recoveryId}.` };
        if (result.status === "error") return failure(result.message);
        const store = target.stores[result.scope];
        const before = beforeRevisions.get(result.scope);
        const after = await revisionIfPossible(store);
        const expected = entriesMutation(result.entries);
        const mutationInfo = before === undefined || after === null
          ? undefined
          : mutationOf(result.scope, store, { before, after }, {
            ...(expected.factIds.length === 0 ? {} : { factIds: expected.factIds }),
            ...(expected.factLines.length === 0 ? {} : { factLines: expected.factLines }),
            ...(expected.noteRels.length === 0 ? {} : { noteRels: expected.noteRels }),
            maxChanges: result.entries.length,
          });
        return {
          text: `Restored ${result.entries.length} entr(y/ies) to ${result.scope} memory:\n${result.entries.map((entry) => `- ${entry.line}`).join("\n")}`,
          ...(mutationInfo === undefined ? {} : { mutation: mutationInfo }),
        };
      },
    },
    {
      name: "memory_status",
      label: "Memory Status",
      description: TOOL_COPY.memory_status.description,
      promptSnippet: TOOL_COPY.memory_status.promptSnippet,
      parameters: objectSchema({ root: ROOT_PARAMETER }),
      async execute(args: { root?: string }, exec: ToolExec): Promise<ToolResult> {
        const target = await targetStores(args.root, ["local"], exec);
        if (target.status === "error") return failure(target.message);
        const info = await statusInfo(target, ctx.config);
        return { text: info.text, observed: info.observed };
      },
    },
    {
      name: "memory_migrate",
      label: "Memory Migrate",
      description: TOOL_COPY.memory_migrate.description,
      promptSnippet: TOOL_COPY.memory_migrate.promptSnippet,
      parameters: objectSchema({
        source: { type: "string", description: "Legacy store directory. Defaults to <workspace>/.pi/memory." },
        target: { type: "string", description: `Destination store directory. Defaults to <workspace>/${ctx.config.dirName}/memory.` },
        dryRun: { type: "boolean", description: "Plan and report without writing anything." },
        root: ROOT_PARAMETER,
      }),
      async execute(args: { source?: string; target?: string; dryRun?: boolean; root?: string }, exec: ToolExec): Promise<ToolResult> {
        const base = await ctx.cwdOf(exec);
        const resolved = await storesFor(base, ctx.config, args.root !== undefined ? { root: args.root } : {});
        if (resolved.status === "error") return failure(resolved.message);
        const cwd = resolved.root;
        const explicit = Boolean(args.source?.trim() || args.target?.trim());
        let source = args.source?.trim() ? resolve(cwd, expandHome(args.source.trim())) : legacySource(cwd);
        let target = args.target?.trim() ? resolve(cwd, expandHome(args.target.trim())) : join(cwd, ctx.config.dirName, "memory");
        if (!explicit) {
          const detection = await detectForWorkspace(cwd, ctx.config);
          if (!detection) return { text: `No legacy memory store found for ${cwd} (looked for ${legacySource(cwd)} and an in-place marker in ${target}).` };
          source = detection.source;
          target = detection.target;
        }
        const beforeRevision = args.dryRun === true ? null : await revisionIfPossible({ dir: target });
        try {
          const report = await migrate({ source, target, dryRun: args.dryRun === true });
          if (args.dryRun === true) return { text: formatReport(report) };
          const afterRevision = await revisionIfPossible({ dir: target });
          const mutation = beforeRevision !== null && afterRevision !== null
            ? await migrationMutationInfo(target, beforeRevision, afterRevision)
            : undefined;
          return {
            text: formatReport(report),
            ...(mutation === undefined ? {} : { mutation }),
          };
        } catch (error) {
          return failure(`Migration refused: ${(error as Error).message}`);
        }
      },
    },
  ];
}
