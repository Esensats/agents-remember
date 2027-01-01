import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  acknowledgeHintLines,
  advertiseRoot,
  CURRENT_VERSION,
  describeCounts,
  diffStates,
  EMPTY_SNAPSHOT_TEXT,
  entryId,
  globalStateFromCatalogue,
  SNAPSHOT_OVERFLOW_TEXT,
  nestedBankReminder,
  packStaleHintLines,
  physicalStoreDir,
  planReminder,
  SnapshotLedger,
  ensureStoreVersion,
  invalidateNestedScan,
  readStoreRevision,
  readStoreVersion,
  staleHintLines,
  type GlobalSnapshotOption,
  type NestedStore,
  type SnapshotBaseline,
  type SnapshotDelta,
  type SnapshotRevisions,
  type SnapshotState,
  type StaleHintLine,
} from "@seangle/remember-core";
import { migrate } from "@seangle/remember-migrators";
import { registerMemoryCommand } from "./command.ts";
import { loadConfig, storesFor, type RememberConfig } from "./context.ts";
import {
  acknowledgeObserved,
  detectForWorkspace,
  formatReport,
  migrationMutationInfo,
  nestedFor,
  readCurrentRevisions,
  readSnapshotInputs,
  renderSnapshot,
  statusInfo,
  toolSpecs,
  type MutationInfo,
  type ObservedBanks,
} from "./tools.ts";

/** System-prompt section name; Pi wraps it in a matching <remember> tag. */
const SNAPSHOT_SECTION = "remember";

/** Custom session-entry type that persists the frozen section across a restart. */
const FROZEN_ENTRY_TYPE = "remember-frozen";
const FROZEN_ENTRY_VERSION = 2;
const FROZEN_ENTRY_VERSION_LEGACY = 1;

/**
 * Custom entry that persists session suppression across reload/resume: nested
 * banks already announced or read, the migration offer, and revision reads.
 */
const SUPPRESSION_ENTRY_TYPE = "remember-suppression";
const SUPPRESSION_ENTRY_VERSION = 1;

/** Larger snapshots stay in memory only; a session entry must not grow without bound. */
const MAX_FROZEN_ENTRY_BYTES = 512 * 1024;
const MAX_SUPPRESSION_ENTRY_BYTES = 64 * 1024;

/** Bounds for the just-in-time nested-bank notices per session. */
const MAX_NESTED_NOTICES = 3;

/** Argument fields that name a workspace file or directory a tool operated on. */
const PATH_INPUT_FIELDS = ["path", "file_path", "filePath", "notebook_path"];

/** Tools whose command argument is a shell command that may name workspace paths. */
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

/** Tools that can change what a snapshot shows. */
const MUTATING = new Set([
  "memory_init", "memory_write", "memory_store", "memory_update",
  "memory_forget", "memory_restore", "memory_migrate",
]);

/** Tools whose result already shows current memory, so an undelivered stale hint clears. */
const READ_CLEARING = new Set(["memory_read", "memory_search", "memory_status"]);

/** The frozen prompt section and its exact advanced baseline. */
interface FrozenEntryData {
  v: 2;
  cwd: string;
  text: string;
  baseline: SnapshotBaseline;
}

/** Per-workspace session suppression that must survive reload/resume. */
interface SuppressionEntryData {
  v: 1;
  session: string;
  cwd: string;
  covered: string[];
  announced?: string[];
  migrationOffered: boolean;
  acknowledged?: SnapshotRevisions;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** UTF-8 bytes of a value's JSON form, or infinity when it cannot be serialized. */
function jsonByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isRevisionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFrozenRevisions(value: unknown): value is SnapshotRevisions {
  if (!isRecord(value) || !isRevisionNumber(value.local) || !isRevisionNumber(value.global)) return false;
  if (value.nested === undefined) return true;
  return isRecord(value.nested) &&
    Object.values(value.nested).every((revision) => isRevisionNumber(revision));
}

/** Validate the persisted diff state before a resumed session can use it. */
function isFrozenState(value: unknown): value is SnapshotState {
  if (!isRecord(value) || !Array.isArray(value.facts) || !Array.isArray(value.notes) || !Array.isArray(value.nested)) {
    return false;
  }
  const factsOk = value.facts.every((fact) =>
    isRecord(fact) && typeof fact.line === "string" && (fact.meta === undefined || typeof fact.meta === "string"));
  const notesOk = value.notes.every((note) =>
    isRecord(note) &&
    typeof note.id === "string" && typeof note.rel === "string" && typeof note.description === "string" &&
    typeof note.created === "string" && typeof note.modified === "string");
  const nestedOk = value.nested.every((store) =>
    isRecord(store) && typeof store.rel === "string" &&
    (store.rawRel === undefined || typeof store.rawRel === "string") &&
    typeof store.facts === "number" && typeof store.notes === "number");
  const revisionsOk = value.revisions === undefined || isFrozenRevisions(value.revisions);
  const flagsOk = (value.invalidNotes === undefined ||
      (Array.isArray(value.invalidNotes) && value.invalidNotes.every((rel) => typeof rel === "string"))) &&
    (value.notesIncomplete === undefined || typeof value.notesIncomplete === "boolean") &&
    (value.nestedTruncated === undefined || typeof value.nestedTruncated === "boolean");
  return factsOk && notesOk && nestedOk && revisionsOk && flagsOk;
}

/** Validate one serializable baseline DTO from a persisted frozen entry. */
function parseBaseline(value: unknown, fallbackText?: string): SnapshotBaseline | null {
  if (!isRecord(value)) return null;
  const text = typeof value.text === "string" && value.text.length > 0 ? value.text : fallbackText;
  if (typeof text !== "string" || text.length === 0) return null;
  if (!isFrozenState(value.state)) return null;
  const rawSnapshotAt = value.snapshotAt === null ? undefined : value.snapshotAt;
  if (rawSnapshotAt !== undefined && !isFrozenRevisions(rawSnapshotAt)) return null;
  if (value.globalText !== undefined && typeof value.globalText !== "string") return null;
  if (value.globalKey !== undefined && typeof value.globalKey !== "string") return null;
  if (value.globalParseable !== undefined && typeof value.globalParseable !== "boolean") return null;
  if (value.globalState !== undefined && !isFrozenState(value.globalState)) return null;
  return {
    state: value.state,
    ...(rawSnapshotAt === undefined ? {} : { snapshotAt: rawSnapshotAt }),
    text,
    ...(value.globalText === undefined ? {} : { globalText: value.globalText }),
    ...(value.globalKey === undefined ? {} : { globalKey: value.globalKey }),
    ...(value.globalState === undefined ? {} : { globalState: value.globalState }),
    ...(value.globalParseable === undefined ? {} : { globalParseable: value.globalParseable }),
  };
}

/** Parse one custom entry's payload; `null` means ignore it and freeze afresh. */
function parseFrozenEntry(data: unknown, cwd: string): FrozenEntryData | null {
  if (!isRecord(data)) return null;
  if (jsonByteLength(data) > MAX_FROZEN_ENTRY_BYTES) return null;
  if (data.cwd !== cwd) return null;
  if (data.v === FROZEN_ENTRY_VERSION) {
    const topText = data.text;
    if (topText !== undefined && (typeof topText !== "string" || topText.length === 0)) return null;
    // Nested `baseline` is the canonical v2 shape; accept a flat copy or a
    // baseline-only entry whose text lives in the DTO as well.
    const baseline = data.baseline === undefined
      ? parseBaseline(data, topText)
      : parseBaseline(data.baseline, topText);
    if (baseline === null) return null;
    if (topText !== undefined && baseline.text !== topText) return null;
    return { v: FROZEN_ENTRY_VERSION, cwd, text: baseline.text, baseline };
  }
  if (data.v === FROZEN_ENTRY_VERSION_LEGACY) {
    if (typeof data.text !== "string" || data.text.length === 0) return null;
    if (typeof data.globalText !== "string") return null;
    if (!isFrozenState(data.state)) return null;
    const revisions = data.state.revisions;
    const snapshotAt = revisions === undefined
      ? undefined
      : {
        local: revisions.local,
        global: revisions.global,
        ...(revisions.nested === undefined ? {} : { nested: { ...revisions.nested } }),
      };
    const baseline: SnapshotBaseline = {
      state: data.state,
      ...(snapshotAt === undefined ? {} : { snapshotAt }),
      text: data.text,
      globalText: data.globalText,
    };
    return { v: FROZEN_ENTRY_VERSION, cwd, text: data.text, baseline };
  }
  return null;
}

/** Validate one persisted suppression entry; `null` means ignore it. */
function parseSuppressionEntry(data: unknown, cwd: string): SuppressionEntryData | null {
  if (!isRecord(data)) return null;
  if (jsonByteLength(data) > MAX_SUPPRESSION_ENTRY_BYTES) return null;
  if (data.v !== SUPPRESSION_ENTRY_VERSION || data.cwd !== cwd) return null;
  if (typeof data.session !== "string" || data.session.length === 0) return null;
  if (!Array.isArray(data.covered) || !data.covered.every((rel) => typeof rel === "string")) return null;
  if (data.announced !== undefined &&
      (!Array.isArray(data.announced) || !data.announced.every((rel) => typeof rel === "string"))) return null;
  if (typeof data.migrationOffered !== "boolean") return null;
  if (data.acknowledged !== undefined && !isFrozenRevisions(data.acknowledged)) return null;
  return {
    v: SUPPRESSION_ENTRY_VERSION,
    session: data.session,
    cwd,
    covered: data.covered,
    ...(data.announced === undefined ? {} : { announced: data.announced }),
    migrationOffered: data.migrationOffered,
    ...(data.acknowledged === undefined ? {} : { acknowledged: data.acknowledged }),
  };
}

/** Pi stores wrapped named sections in the transcript; a raw value is accepted too. */
function matchesProjectedSection(current: string, expected: string): boolean {
  if (current === expected) return true;
  const open = `<${SNAPSHOT_SECTION}>\n`;
  const close = `\n</${SNAPSHOT_SECTION}>`;
  return current.startsWith(open) && current.endsWith(close) &&
    current.slice(open.length, -close.length) === expected;
}

/**
 * Confirm the session head really carries the frozen section before adopting
 * its baseline. Without the projection API the check cannot pass, so a missing
 * API fails closed to a fresh freeze.
 */
function projectedRememberMatches(sessionManager: unknown, expected: string): boolean {
  const manager = sessionManager as { buildSessionProjection?: () => unknown } | null | undefined;
  if (typeof manager?.buildSessionProjection !== "function") return false;
  try {
    const projection = manager.buildSessionProjection();
    if (!isRecord(projection) || !Array.isArray(projection.messages)) return false;
    let current: string | null = null;
    for (const message of projection.messages) {
      if (!isRecord(message) || message.role !== "system" || !isRecord(message.sections)) continue;
      if (!Object.prototype.hasOwnProperty.call(message.sections, SNAPSHOT_SECTION)) continue;
      const value = message.sections[SNAPSHOT_SECTION];
      current = typeof value === "string" ? value : null;
    }
    return current !== null && matchesProjectedSection(current, expected);
  } catch {
    return false;
  }
}

/**
 * Offer a migration once per workspace and session when a legacy store exists
 * and the target is not initialized. The model asks the user; nothing is
 * written without consent.
 */
async function migrationNotice(workspace: string, config: RememberConfig): Promise<string> {
  try {
    const detection = await detectForWorkspace(workspace, config);
    if (!detection) return "";
    const targetVersion = await readStoreVersion({ dir: detection.target });
    if (targetVersion !== null) return "";
    const where = detection.source === detection.target
      ? `at ${detection.source}, which is missing only remember.json`
      : `at ${detection.source}; no remember store exists at ${detection.target}`;
    return `<remember-migration>\nLegacy memory detected: ${detection.description} ${where}.\nAsk the user whether to migrate. If they agree, call memory_migrate (dryRun first if unsure). If they decline, continue without it and do not ask again this session.\n</remember-migration>`;
  } catch {
    // Detection is advisory; never block injection on it.
    return "";
  }
}

/**
 * Mount the memory engine: ten model-facing tools, a `/memory` command, and one
 * system-prompt section.
 *
 * The section is written once per session and then held byte-identical. A
 * provider caches the request prefix and the system prompt is its first bytes,
 * so re-rendering the section after every memory write would discard that cache
 * every time. Later changes therefore travel as a `<system_reminder>` appended
 * to the end of one request, where no earlier byte moves, and the baseline
 * advances past that block so the next request names only newer changes.
 */
export default function (pi: ExtensionAPI) {
  const config = loadConfig();
  const ledger = new SnapshotLedger({ maxChars: config.deltaChars, maxSessions: 8 });
  /** Canonical workspaces already offered a migration, per session. */
  const migrationOffers = new Map<string, Set<string>>();
  const migrationOffered = (session: string, workspace: string): boolean =>
    migrationOffers.get(session)?.has(workspace) === true;
  const markMigrationOffered = (session: string, workspace: string): void => {
    let workspaces = migrationOffers.get(session);
    if (workspaces === undefined) {
      workspaces = new Set();
      migrationOffers.set(session, workspaces);
    }
    workspaces.add(workspace);
  };
  /** Last known host session id, used only when the manager cannot report one. */
  let baseSessionKey = "session";
  /** Resolved project root of the active context and the composite ledger key. */
  let activeWorkspace: string | null = null;
  let sessionKey = "";
  /** Invalidates async work across lifecycle changes and workspace switches. */
  let lifecycle = 0;
  /** Orders overlapping snapshot/read updates; only the newest may commit. */
  let operationSeq = 0;
  let noticeWorkspace: string | null = null;
  let pendingNotice = "";
  let migrationOfferSuppressed = false;
  let reminder = "";
  /** Own successful mutations not yet covered by a moved baseline. */
  let ownMutations: MutationInfo[] = [];
  /** Global state/options from a snapshot read, for per-entry global diffs. */
  const globalOptionsFor = (inputs: Awaited<ReturnType<typeof readSnapshotInputs>>): GlobalSnapshotOption => {
    const indeterminate = inputs.global.notesIncomplete === true ||
      (inputs.global.invalidNotes?.length ?? 0) > 0;
    return {
      globalText: inputs.global.text,
      globalState: globalStateFromCatalogue(inputs.global),
      ...(indeterminate ? { globalIndeterminate: true } : {}),
    };
  };
  /** The state `reminder` was rendered from, so a delivered block moves the baseline. */
  let pending: {
    state: SnapshotState;
    global?: GlobalSnapshotOption;
    /** Every pending hint line, so the plan can be re-rendered around nested notices. */
    allHints: StaleHintLine[];
  } | null = null;
  /** Revisions the model has already been given (frozen head, delivered tail, or a read). */
  let acknowledged: SnapshotRevisions | null = null;
  /** Nested banks seen by the last snapshot, and the ones this session heard about. */
  let nestedStores: NestedStore[] = [];
  /** Pending one-shot notices keyed by bank rel. */
  const nestedNotices = new Map<string, string>();
  /** Banks already announced or read this session; never announce them again. */
  const nestedCovered = new Set<string>();
  /** Banks queued or read this session, persisted suppression loaded included. */
  const nestedSettled = new Set<string>();
  /** Banks queued for a notice this session; bounds total notices per session. */
  const nestedAnnounced = new Set<string>();
  /** Canonical store directories whose content this session successfully read. */
  const nestedReadDirs = new Set<string>();
  let lastPersistedSuppression = "";
  /** Last persisted frozen baseline serialization, for append dedupe. */
  let lastPersistedFrozen = "";
  /** Context cwd the frozen entry was written for, reused by later updates. */
  let frozenCwd: string | null = null;

  const nestedKey = (store: Pick<NestedStore, "rel">): string => store.rel;
  const nestedStoreDir = (store: Pick<NestedStore, "memoryFile">): string => resolve(dirname(store.memoryFile));

  const compositeKey = (base: string, workspace: string): string => `${base}\u0000${workspace}`;

  const keyOf = (ctx: { sessionManager?: { getSessionId?: () => string } }): string => {
    try {
      return ctx.sessionManager?.getSessionId?.() ?? baseSessionKey;
    } catch {
      return baseSessionKey;
    }
  };

  /** Drop the just-in-time notices: their bytes belong to the conversation so far. */
  const clearNestedNotices = (): void => {
    nestedStores = [];
    nestedNotices.clear();
    nestedCovered.clear();
    nestedSettled.clear();
    nestedAnnounced.clear();
    nestedReadDirs.clear();
  };

  /** Persist per-workspace session suppression; best effort like frozen entries. */
  const persistSuppression = (): void => {
    if (!config.autoInject || activeWorkspace === null) return;
    const append = (pi as { appendEntry?: (customType: string, data?: unknown) => void }).appendEntry;
    if (typeof append !== "function") return;
    const data: SuppressionEntryData = {
      v: SUPPRESSION_ENTRY_VERSION,
      session: baseSessionKey,
      cwd: activeWorkspace,
      covered: [...nestedCovered].sort(),
      ...(nestedAnnounced.size === 0 ? {} : { announced: [...nestedAnnounced].sort() }),
      migrationOffered: migrationOfferSuppressed,
      ...(acknowledged === null ? {} : {
        acknowledged: {
          local: acknowledged.local,
          global: acknowledged.global,
          ...(acknowledged.nested === undefined ? {} : { nested: { ...acknowledged.nested } }),
        },
      }),
    };
    try {
      if (jsonByteLength(data) > MAX_SUPPRESSION_ENTRY_BYTES) return;
      const serialized = JSON.stringify(data);
      if (serialized === lastPersistedSuppression) return;
      append.call(pi, SUPPRESSION_ENTRY_TYPE, data);
      lastPersistedSuppression = serialized;
    } catch {
      // Session persistence is best effort: an unwritable session never blocks a prompt.
    }
  };

  /** Merge acknowledged revisions, keeping the newest number per bank. */
  const mergeRevisions = (base: SnapshotRevisions | null, incoming: SnapshotRevisions): SnapshotRevisions => {
    if (base === null) {
      return {
        local: incoming.local,
        global: incoming.global,
        ...(incoming.nested === undefined ? {} : { nested: { ...incoming.nested } }),
      };
    }
    const nested: Record<string, number> = { ...(base.nested ?? {}) };
    for (const [rel, revision] of Object.entries(incoming.nested ?? {})) {
      const prior = nested[rel];
      nested[rel] = prior === undefined ? revision : Math.max(prior, revision);
    }
    return {
      local: Math.max(base.local, incoming.local),
      global: Math.max(base.global, incoming.global),
      nested,
    };
  };

  /** Clear transient delivery state; keeps persisted suppression for the workspace. */
  const clearTransient = (): void => {
    reminder = "";
    pending = null;
    acknowledged = null;
    ownMutations = [];
    pendingNotice = "";
    nestedStores = [];
    nestedNotices.clear();
    nestedSettled.clear();
    nestedAnnounced.clear();
    nestedReadDirs.clear();
  };

  /**
   * Bind in-memory state to one host session key and resolved workspace. A
   * workspace switch or session-key change starts with a fresh baseline and
   * never compares one project's snapshot against another's.
   */
  const enterContext = (base: string, workspace: string): {
    key: string;
    changed: boolean;
    changedSession: boolean;
    changedWorkspace: boolean;
  } => {
    const next = compositeKey(base, workspace);
    if (next === sessionKey) {
      return { key: sessionKey, changed: false, changedSession: false, changedWorkspace: false };
    }
    if (sessionKey !== "") ledger.forget(sessionKey);
    const changedSession = base !== baseSessionKey;
    const changedWorkspace = workspace !== activeWorkspace;
    sessionKey = next;
    baseSessionKey = base;
    activeWorkspace = workspace;
    lifecycle++;
    operationSeq++;
    clearTransient();
    nestedCovered.clear();
    noticeWorkspace = null;
    migrationOfferSuppressed = false;
    lastPersistedSuppression = "";
    lastPersistedFrozen = "";
    frozenCwd = null;
    return { key: sessionKey, changed: true, changedSession, changedWorkspace };
  };

  /** Forget the active context entirely, for shutdown or a lifecycle reset. */
  const releaseContext = (): void => {
    if (sessionKey !== "") ledger.forget(sessionKey);
    sessionKey = "";
    activeWorkspace = null;
    lifecycle++;
    operationSeq++;
    clearTransient();
    nestedCovered.clear();
    noticeWorkspace = null;
    migrationOfferSuppressed = false;
    lastPersistedSuppression = "";
    lastPersistedFrozen = "";
    frozenCwd = null;
  };

  const nestingReset = (): void => {
    nestedStores = [];
    nestedNotices.clear();
  };

  /** Forget the snapshot baseline after compaction, keeping session suppression. */
  const forgetBaseline = (): void => {
    if (sessionKey !== "") ledger.forget(sessionKey);
    lifecycle++;
    operationSeq++;
    reminder = "";
    pending = null;
    acknowledged = null;
    ownMutations = [];
    pendingNotice = "";
    lastPersistedFrozen = "";
    frozenCwd = null;
    nestingReset();
  };

  /** Restore the newest persisted suppression entry for the active workspace. */
  const restoreSuppression = (ctx: { cwd: string; sessionManager?: unknown }): boolean => {
    if (activeWorkspace === null) return false;
    try {
      const manager = ctx.sessionManager as { getBranch?: () => unknown } | null | undefined;
      if (typeof manager?.getBranch !== "function") return false;
      const branch = manager.getBranch();
      if (!Array.isArray(branch)) return false;
      for (let index = branch.length - 1; index >= 0; index--) {
        const entry = branch[index];
        if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== SUPPRESSION_ENTRY_TYPE) continue;
        const data = parseSuppressionEntry(entry.data, activeWorkspace);
        if (data === null || data.session !== baseSessionKey) continue;
        nestedCovered.clear();
        nestedSettled.clear();
        nestedAnnounced.clear();
        nestedReadDirs.clear();
        for (const rel of data.covered) {
          nestedCovered.add(rel);
          nestedSettled.add(rel);
        }
        for (const rel of data.announced ?? []) nestedAnnounced.add(rel);
        migrationOfferSuppressed = data.migrationOffered;
        if (migrationOfferSuppressed) noticeWorkspace = activeWorkspace;
        if (data.acknowledged !== undefined && ledger.snapshotAt(sessionKey) !== null) {
          acknowledged = mergeRevisions(acknowledged, data.acknowledged);
        }
        lastPersistedSuppression = JSON.stringify(data);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  /** Canonicalize a path-like tool value against the session workspace. */
  const canonicalInputPath = async (cwd: string, value: string): Promise<string> => {
    const candidate = resolve(cwd, value);
    try {
      return await realpath(candidate);
    } catch {
      // The path may not exist yet: canonicalize the nearest existing ancestor.
      const remainder: string[] = [];
      let current = candidate;
      while (true) {
        const parent = dirname(current);
        if (parent === current) return candidate;
        remainder.unshift(basename(current));
        current = parent;
        try {
          return join(await realpath(current), ...remainder);
        } catch {
          // Keep walking up.
        }
      }
    }
  };

  /**
   * Reconcile pending notices with the newest scan: refresh counts in place,
   * drop notices for vanished or emptied banks, and honor earlier reads.
   */
  const reconcileNestedStores = (stores: NestedStore[]): void => {
    nestedStores = stores;
    const byKey = new Map<string, NestedStore>();
    let persistNeeded = false;
    for (const store of stores) {
      const key = nestedKey(store);
      byKey.set(key, store);
      if (store.facts + store.notes === 0) continue;
      if (nestedReadDirs.has(nestedStoreDir(store)) || nestedCovered.has(key)) {
        if (!nestedCovered.has(key)) {
          nestedCovered.add(key);
          persistNeeded = true;
        }
        nestedSettled.add(key);
        nestedNotices.delete(key);
      }
    }
    for (const [key, text] of [...nestedNotices]) {
      const store = byKey.get(key);
      if (store === undefined || store.facts + store.notes === 0) {
        nestedNotices.delete(key);
        continue;
      }
      const next = nestedBankReminder(store.rel, describeCounts(store.facts, store.notes), advertiseRoot(store));
      if (next !== text) nestedNotices.set(key, next);
    }
    if (persistNeeded) persistSuppression();
  };

  /** Paths a successful tool result actually operated on, resolved canonically. */
  const canonicalTouchedPaths = async (
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): Promise<string[]> => {
    // Memory tools use store-relative note paths and a separate workspace root;
    // their reads are reconciled from the actual store directories observed.
    if (toolName.startsWith("memory_")) return [];
    const values: string[] = [];
    for (const field of PATH_INPUT_FIELDS) {
      const value = input[field];
      if (typeof value === "string" && value.trim().length > 0) values.push(value);
    }
    if (COMMAND_TOOLS.has(toolName) && typeof input.command === "string") {
      for (const token of input.command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
        const cleaned = token.replace(/^["']|["']$/g, "");
        if (!cleaned || cleaned.startsWith("-")) continue;
        // URLs and other scheme-bearing words are strings, not workspace paths.
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) continue;
        const candidate = resolve(cwd, cleaned);
        const pathLike = /[\\/]/.test(cleaned) || cleaned.startsWith(".") ||
          cleaned.startsWith("~") || existsSync(candidate);
        if (pathLike) values.push(cleaned);
      }
    }
    return Promise.all(values.map((value) => canonicalInputPath(cwd, value)));
  };

  /** Record the nested banks whose content a successful memory_read showed. */
  const retireNestedRead = async (cwd: string, observed: ObservedBanks | undefined): Promise<void> => {
    if (!config.nested || observed === undefined) return;
    let coveredChanged = false;
    for (const dir of Object.keys(observed)) {
      const canonical = await canonicalInputPath(cwd, dir);
      nestedReadDirs.add(canonical);
      for (const store of nestedStores) {
        if (nestedStoreDir(store) !== canonical) continue;
        const key = nestedKey(store);
        nestedSettled.add(key);
        nestedNotices.delete(key);
        if (!nestedCovered.has(key)) {
          nestedCovered.add(key);
          coveredChanged = true;
        }
      }
    }
    if (coveredChanged) persistSuppression();
  };

  /**
   * Tell the model once about the bank of a nested workspace a successful tool
   * result just touched, never after the session read that bank or when the
   * notice was already delivered. A nested bank is invisible otherwise: the
   * snapshot only lists its path and counts.
   */
  /** Re-read the nested scan (cached until TTL or invalidation) and keep only live banks. */
  const liveNestedStores = async (cwd: string): Promise<NestedStore[]> => {
    if (!config.nested) return [];
    try {
      const resolved = await storesFor(cwd, config);
      if (resolved.status !== "resolved") return [];
      const scan = await nestedFor(resolved.root, config);
      if (scan === undefined) return [];
      const alive: NestedStore[] = [];
      for (const store of scan.stores) {
        try {
          if (await readStoreVersion({ dir: dirname(store.memoryFile) }) === CURRENT_VERSION) alive.push(store);
        } catch {
          // An unreadable or replaced bank is not a notice target.
        }
      }
      return alive;
    } catch {
      return [];
    }
  };

  const noteTouchedBanks = async (
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): Promise<void> => {
    if (!config.nested || nestedStores.length === 0) return;
    const touchedPaths = await canonicalTouchedPaths(toolName, input, cwd);
    if (touchedPaths.length === 0) return;
    const inside = (value: string, root: string): boolean =>
      value === root || value.startsWith(root + sep);
    for (const store of nestedStores) {
      const key = nestedKey(store);
      if (store.facts + store.notes === 0) continue;
      if (nestedSettled.has(key) || nestedCovered.has(key) || nestedNotices.has(key)) continue;
      if (nestedAnnounced.size >= MAX_NESTED_NOTICES) continue;
      const root = resolve(store.root);
      if (touchedPaths.some((path) => inside(path, root))) {
        nestedNotices.set(
          key,
          nestedBankReminder(store.rel, describeCounts(store.facts, store.notes), advertiseRoot(store)),
        );
        nestedAnnounced.add(key);
        nestedSettled.add(key);
      }
    }
  };

  pi.on("tool_result", async (event, ctx) => {
    try {
      const record = event as unknown as {
        toolName?: string;
        input?: Record<string, unknown>;
        isError?: unknown;
        cwd?: unknown;
      };
      // Blocked calls skip tool_result entirely; failed calls are not touches.
      if (record.isError === true) return;
      const context = ctx as unknown as { cwd?: unknown } | undefined;
      const cwd = typeof context?.cwd === "string" ? context.cwd
        : typeof record.cwd === "string" ? record.cwd
        : process.cwd();
      // A long tool loop can outlive the discovery TTL or the old bank list.
      if (config.nested) {
        nestedStores = await liveNestedStores(cwd);
        for (const rel of [...nestedNotices.keys()]) {
          if (!nestedStores.some((store) => store.rel === rel)) nestedNotices.delete(rel);
        }
      }
      await noteTouchedBanks(record.toolName ?? "", record.input ?? {}, cwd);
    } catch {
      // Advisory only: never affect a tool result.
    }
  });

  /**
   * Persist the exact current baseline as a custom entry that never enters LLM
   * context. Serialized dedupe keeps repeated prompts from appending copies.
   */
  const persistFrozen = (cwd?: string): void => {
    try {
      if (!config.autoInject || activeWorkspace === null || sessionKey === "") return;
      const append = (pi as { appendEntry?: (customType: string, data?: unknown) => void }).appendEntry;
      if (typeof append !== "function") return;
      const baseline = ledger.exportBaseline(sessionKey);
      if (baseline === null || typeof baseline.text !== "string" || baseline.text.length === 0) return;
      const entryCwd = cwd ?? frozenCwd ?? activeWorkspace;
      const data: FrozenEntryData = {
        v: FROZEN_ENTRY_VERSION,
        cwd: entryCwd,
        text: baseline.text,
        baseline,
      };
      if (jsonByteLength(data) > MAX_FROZEN_ENTRY_BYTES) return;
      const serialized = JSON.stringify(data);
      if (serialized === lastPersistedFrozen) return;
      append.call(pi, FROZEN_ENTRY_TYPE, data);
      lastPersistedFrozen = serialized;
      frozenCwd = entryCwd;
    } catch {
      // Session persistence is best effort: an unwritable session never blocks a prompt.
    }
  };

  /** Adopt the newest valid frozen entry after the latest compaction on the active branch. */
  const restoreFrozen = (ctx: { cwd: string; sessionManager?: unknown }): boolean => {
    try {
      const manager = ctx.sessionManager as { getBranch?: () => unknown } | null | undefined;
      if (typeof manager?.getBranch !== "function") return false;
      const branch = manager.getBranch();
      if (!Array.isArray(branch)) return false;
      let lastCompaction = -1;
      for (let index = 0; index < branch.length; index++) {
        const entry = branch[index];
        if (isRecord(entry) && entry.type === "compaction") lastCompaction = index;
      }
      let data: FrozenEntryData | null = null;
      let frozenIndex = -1;
      for (let index = branch.length - 1; index >= 0; index--) {
        const entry = branch[index];
        if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== FROZEN_ENTRY_TYPE) continue;
        frozenIndex = index;
        data = parseFrozenEntry(entry.data, ctx.cwd);
        break;
      }
      if (data === null || frozenIndex <= lastCompaction) return false;
      if (!projectedRememberMatches(manager, data.text)) return false;
      ledger.restoreBaseline(sessionKey, data.baseline);
      frozenCwd = ctx.cwd;
      lastPersistedFrozen = JSON.stringify(data);
      acknowledged = ledger.snapshotAt(sessionKey);
      return true;
    } catch {
      return false;
    }
  };

  interface ReminderPlanResult {
    text: string;
    allHints: StaleHintLine[];
  }

  /** Bounded tail block: change delta plus whole stale-hint lines that fit. */
  const deltaForState = (
    session: string,
    state: SnapshotState,
    global: GlobalSnapshotOption | undefined,
    maxChars?: number,
  ): string => {
    const options = { ...(global ?? {}), ...(maxChars === undefined ? {} : { maxChars }) };
    return ledger.delta(session, state, options);
  };

  const composeReminder = (inputs: Awaited<ReturnType<typeof readSnapshotInputs>>): ReminderPlanResult => {
    if (sessionKey === "" || !ledger.has(sessionKey)) return { text: "", allHints: [] };
    const global = globalOptionsFor(inputs);
    const deltaAt = (maxChars?: number): string =>
      deltaForState(sessionKey, inputs.state, global, maxChars);
    const fullDelta = deltaAt();
    const suppressed = new Set(inputs.suppressedHintKeys ?? []);
    const hints = staleHintLines(inputs.revisions, ledger.snapshotAt(sessionKey), {
      acknowledged,
      maxLineChars: Math.min(240, config.deltaChars),
    }).filter((line) => !suppressed.has(line.key));
    const plan = planReminder(
      fullDelta,
      (maxChars) => deltaAt(maxChars),
      hints,
      config.deltaChars,
    );
    return { text: plan.text, allHints: hints };
  };

  /** Remember what plan the live state produced, so delivery advances to it. */
  const setPendingPlan = (inputs: Awaited<ReturnType<typeof readSnapshotInputs>>, plan: ReminderPlanResult): void => {
    reminder = plan.text;
    pending = reminder === ""
      ? null
      : {
        state: inputs.state,
        global: globalOptionsFor(inputs),
        allHints: plan.allHints,
      };
  };

  const sameRevisions = (a: number | undefined, b: number | undefined): boolean => a === b;

  interface AllowedMutationEntries {
    factIds: Set<string>;
    factLines: Set<string>;
    noteRels: Set<string>;
    maxChanges: number;
  }

  const accumulateAllowed = (mutations: readonly MutationInfo[]): AllowedMutationEntries => {
    const factIds = new Set<string>();
    const factLines = new Set<string>();
    const noteRels = new Set<string>();
    let maxChanges = 0;
    for (const mutation of mutations) {
      for (const id of mutation.factIds ?? []) factIds.add(id);
      for (const line of mutation.factLines ?? []) factLines.add(line);
      for (const rel of mutation.noteRels ?? []) noteRels.add(rel);
      maxChanges += mutation.maxChanges;
    }
    return { factIds, factLines, noteRels, maxChanges };
  };

  const deltaFactsNotesUseOnly = (delta: SnapshotDelta, allowed: AllowedMutationEntries): boolean => {
    if ((delta.pins ?? []).length > 0) return false;
    const factAllowed = (entry: SnapshotState["facts"][number]) => {
      const id = entryId(entry);
      return (id !== null && allowed.factIds.has(id)) || allowed.factLines.has(entry.line);
    };
    let count = 0;
    for (const entry of [...delta.added, ...delta.changed, ...delta.removed]) {
      if (!factAllowed(entry)) return false;
      count++;
    }
    for (const note of [...delta.notesAdded, ...delta.notesChanged, ...delta.notesRemoved]) {
      if (!allowed.noteRels.has(note.rel)) return false;
      count++;
    }
    return count <= allowed.maxChanges;
  };

  const nestedIdentity = (entry: { rel: string; rawRel?: string }): string => {
    if (typeof entry.rawRel === "string") return entry.rawRel;
    const match = /^(.*) \(([\\/][^]*|[A-Za-z]:[\\/][^]*)\)$/.exec(entry.rel);
    return match === null ? entry.rel : match[1];
  };

  /**
   * Advance past this session's own successful writes only when every
   * affected bank moved by the expected revision steps from the baseline, no
   * other bank moved, and the diffs account for only the entries the tools
   * wrote. Pending mutations may overlap; their revision chains are checked in
   * order, so two concurrent own writes advance together while any foreign
   * change keeps the baseline and is still reported.
   */
  const advanceOwnMutation = async (
    key: string,
    stores: Record<"local" | "global", { dir: string }>,
    inputs: Awaited<ReturnType<typeof readSnapshotInputs>>,
    isCurrent: (baseline: SnapshotState | null, baselineGlobal: SnapshotState | null) => boolean,
  ): Promise<boolean> => {
    if (ownMutations.length === 0) return false;
    const baseline = ledger.get(key);
    const baselineGlobal = ledger.global(key);
    const baselineRevisions = baseline?.revisions;
    const currentRevisions = inputs.state.revisions;
    if (baseline === null || baselineRevisions === undefined) {
      ownMutations = [];
      return false;
    }
    if (currentRevisions === undefined) return false;
    const [localDir, globalDir] = await Promise.all([
      physicalStoreDir(stores.local.dir),
      physicalStoreDir(stores.global.dir),
    ]);
    const nestedDirs = new Map<string, string>();
    for (const store of inputs.nested?.stores ?? []) {
      nestedDirs.set(store.rel, await physicalStoreDir(dirname(store.memoryFile)));
    }
    type ResolvedMutation = { mutation: MutationInfo; bank: string; kind: "local" | "global" | "nested"; rel?: string };
    const resolved: ResolvedMutation[] = [];
    const dropped = new Set<MutationInfo>();
    for (const mutation of ownMutations) {
      const dir = await physicalStoreDir(mutation.dir);
      if (dir === localDir) {
        resolved.push({ mutation, bank: "local", kind: "local" });
        continue;
      }
      if (dir === globalDir) {
        resolved.push({ mutation, bank: "global", kind: "global" });
        continue;
      }
      let nestedRel: string | undefined;
      for (const [rel, nestedDir] of nestedDirs) {
        if (nestedDir === dir) { nestedRel = rel; break; }
      }
      if (nestedRel === undefined) {
        dropped.add(mutation);
        continue;
      }
      resolved.push({ mutation, bank: `nested:${nestedRel}`, kind: "nested", rel: nestedRel });
    }
    if (dropped.size > 0) ownMutations = ownMutations.filter((item) => !dropped.has(item));
    if (resolved.length === 0) return false;
    if (!isCurrent(baseline, baselineGlobal)) return false;
    const groups = new Map<string, { kind: "local" | "global" | "nested"; rel?: string; mutations: MutationInfo[] }>();
    for (const item of resolved) {
      const existing = groups.get(item.bank) ?? {
        kind: item.kind,
        ...(item.rel === undefined ? {} : { rel: item.rel }),
        mutations: [],
      };
      existing.mutations.push(item.mutation);
      groups.set(item.bank, existing);
    }
    const aliased = localDir === globalDir;
    const baselineNested = baselineRevisions.nested ?? {};
    const currentNested = currentRevisions.nested ?? {};
    for (const group of groups.values()) {
      const baseRev = group.kind === "local"
        ? baselineRevisions.local
        : group.kind === "global" ? baselineRevisions.global : (baselineNested[group.rel!] ?? 0);
      const curRev = group.kind === "local"
        ? currentRevisions.local
        : group.kind === "global" ? currentRevisions.global : currentNested[group.rel!];
      if (baseRev === undefined || curRev === undefined) return false;
      const sorted = [...group.mutations].sort((a, b) =>
        a.beforeRevision - b.beforeRevision || a.afterRevision - b.afterRevision);
      let expected = baseRev;
      for (const mutation of sorted) {
        if (mutation.beforeRevision !== expected) return false;
        const step = mutation.revisionStep ?? 1;
        if (!Number.isInteger(step) || step < 0 || mutation.afterRevision !== mutation.beforeRevision + step) return false;
        expected = mutation.afterRevision;
      }
      if (curRev !== expected) return false;
    }
    for (const rel of new Set([...Object.keys(baselineNested), ...Object.keys(currentNested)])) {
      if (groups.has(`nested:${rel}`)) continue;
      if (baselineNested[rel] !== currentNested[rel]) return false;
    }
    if (!groups.has("local") && !sameRevisions(baselineRevisions.local, currentRevisions.local)) return false;
    if (!aliased && !groups.has("global") && !sameRevisions(baselineRevisions.global, currentRevisions.global)) return false;

    const localDelta = diffStates(baseline, inputs.state);
    const currentGlobalState = globalStateFromCatalogue(inputs.global);
    const globalDelta = baselineGlobal === null ? null : diffStates(baselineGlobal, currentGlobalState);
    const localAllowed = accumulateAllowed(groups.get("local")?.mutations ?? []);
    if (!deltaFactsNotesUseOnly(localDelta, localAllowed)) return false;
    const globalAllowed = accumulateAllowed(groups.get("global")?.mutations ?? []);
    if (globalDelta === null) {
      if (groups.has("global")) return false;
    } else {
      if (globalDelta.nestedAdded.length + globalDelta.nestedRemoved.length + globalDelta.nestedChanged.length > 0) return false;
      if (!deltaFactsNotesUseOnly(globalDelta, globalAllowed)) return false;
      if (!groups.has("global") && globalDelta.count > 0) return false;
    }
    if (localDelta.nestedRemoved.length > 0) return false;
    const changedNested = new Set<string>();
    for (const store of localDelta.nestedAdded) {
      const rel = nestedIdentity(store);
      const group = groups.get(`nested:${rel}`);
      if (group === undefined || changedNested.has(rel)) return false;
      changedNested.add(rel);
      const allowed = accumulateAllowed(group.mutations);
      const countDelta = Math.abs(store.facts) + Math.abs(store.notes);
      if (countDelta > allowed.maxChanges) return false;
    }
    for (const change of localDelta.nestedChanged) {
      const rel = nestedIdentity(change.after);
      const group = groups.get(`nested:${rel}`);
      if (group === undefined || changedNested.has(rel)) return false;
      changedNested.add(rel);
      const allowed = accumulateAllowed(group.mutations);
      const countDelta = Math.abs(change.after.facts - change.before.facts) +
        Math.abs(change.after.notes - change.before.notes);
      if (countDelta > allowed.maxChanges) return false;
    }
    if (!isCurrent(baseline, baselineGlobal)) return false;

    ledger.advance(key, inputs.state, globalOptionsFor(inputs));
    const ackBase = acknowledged ?? ledger.snapshotAt(key) ?? currentRevisions;
    const nextAck: SnapshotRevisions = {
      local: ackBase.local,
      global: ackBase.global,
      ...(ackBase.nested === undefined ? {} : { nested: { ...ackBase.nested } }),
    };
    for (const group of groups.values()) {
      if (group.kind === "local") {
        nextAck.local = currentRevisions.local;
        if (aliased) nextAck.global = currentRevisions.global;
      } else if (group.kind === "global") {
        nextAck.global = currentRevisions.global;
      } else {
        nextAck.nested = { ...(nextAck.nested ?? {}), [group.rel!]: currentNested[group.rel!] };
      }
    }
    acknowledged = nextAck;
    ownMutations = [];
    persistFrozen();
    persistSuppression();
    return true;
  };

  /** Recompute the change block after a memory write, so the next request is current. */
  const refreshReminder = async (cwd: string): Promise<void> => {
    const token = ++operationSeq;
    const base = baseSessionKey;
    try {
      const resolved = await storesFor(cwd, config);
      if (token !== operationSeq || base !== baseSessionKey) return;
      if (resolved.status !== "resolved") {
        reminder = "";
        pending = null;
        return;
      }
      const { key } = enterContext(base, resolved.root);
      const life = lifecycle;
      // A mutation may have created or emptied a nested bank; scan afresh.
      invalidateNestedScan();
      const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
      // A newer refresh, read, lifecycle reset, or workspace switch owns the state now.
      if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
      reconcileNestedStores(inputs.nested?.stores ?? []);
      if (ownMutations.length > 0) {
        await advanceOwnMutation(key, resolved.stores, inputs, (baseline, baselineGlobal) =>
          token === operationSeq && life === lifecycle && key === sessionKey &&
          ledger.get(key) === baseline && ledger.global(key) === baselineGlobal);
      }
      if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
      setPendingPlan(inputs, composeReminder(inputs));
    } catch {
      if (token === operationSeq && base === baseSessionKey) {
        reminder = "";
        pending = null;
      }
    }
  };

  /** Merge revisions actually observed by a successful read/status result. */
  const acknowledgeResult = async (
    cwd: string,
    observed: ObservedBanks | undefined,
    fullGlobal = false,
  ): Promise<void> => {
    if (observed === undefined || Object.keys(observed).length === 0) return;
    const token = ++operationSeq;
    const base = baseSessionKey;
    try {
      const resolved = await storesFor(cwd, config);
      if (token !== operationSeq || base !== baseSessionKey) return;
      if (resolved.status !== "resolved") return;
      const { key } = enterContext(base, resolved.root);
      const life = lifecycle;
      const globalDir = resolved.stores.global.dir;
      const observedGlobal = Object.prototype.hasOwnProperty.call(observed, globalDir);
      const nextAck = await acknowledgeObserved(
        resolved.stores, config, acknowledged, ledger.snapshotAt(key), observed,
      );
      if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
      acknowledged = nextAck;
      const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
      if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
      if (fullGlobal && observedGlobal && observed[globalDir] === inputs.revisions.global) {
        ledger.advanceGlobal(key, globalOptionsFor(inputs), inputs.state.revisions);
        persistFrozen();
      }
      setPendingPlan(inputs, composeReminder(inputs));
      persistSuppression();
    } catch {
      // Advisory: never fail a read over hint tracking.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    const base = keyOf(ctx);
    // Adopt a store that already exists without a marker (e.g. a copied tree),
    // and surface an invalid version instead of injecting nothing silently.
    const resolved = await storesFor(ctx.cwd, config);
    const workspace = resolved.status === "resolved" ? resolved.root : ctx.cwd;
    releaseContext();
    enterContext(base, workspace);
    if (config.autoInject) {
      restoreFrozen(ctx);
      restoreSuppression(ctx);
    }
    if (resolved.status === "error") {
      if (ctx.hasUI) ctx.ui.notify(`pi-remember: local memory unavailable: ${resolved.message}`, "warning");
      return;
    }
    const stores = resolved.stores;
    for (const scope of ["global", "local"] as const) {
      try {
        await ensureStoreVersion(stores[scope]);
      } catch (error) {
        if (ctx.hasUI) ctx.ui.notify(`pi-remember: ${scope} memory unavailable: ${String(error)}`, "warning");
      }
    }
  });

  /** A rebuilt conversation head costs the cache anyway: freeze afresh. */
  pi.on("session_compact", async () => {
    forgetBaseline();
  });

  /** A branch switch changes which conversation the notices belong to. */
  pi.on("session_tree", async () => {
    clearNestedNotices();
  });

  pi.on("session_shutdown", async () => {
    releaseContext();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!config.autoInject) {
      delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
      return;
    }
    const base = keyOf(ctx);
    const resolved = await storesFor(ctx.cwd, config);
    const workspace = resolved.status === "resolved" ? resolved.root : ctx.cwd;
    const { key, changedWorkspace, changedSession } = enterContext(base, workspace);
    if (changedWorkspace && !changedSession) restoreSuppression(ctx);
    const token = ++operationSeq;
    const life = lifecycle;
    const clearInjection = (): void => {
      // Clear only undelivered output. Acknowledgements describe what the model
      // already read; a transient resolution/validation/read failure must not
      // replay cleared revisions or global-changed reminders after recovery.
      delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
      reminder = "";
      pending = null;
      pendingNotice = "";
    };
    if (resolved.status === "error") {
      clearInjection();
      return;
    }
    let inputs: Awaited<ReturnType<typeof readSnapshotInputs>> | undefined;
    try {
      inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
    } catch {
      // A malformed revision, unreadable marker or store I/O error never
      // injects a false empty snapshot or moves the baseline.
      clearInjection();
    }
    if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
    let live = "";
    let frozen: string | null = null;
    if (inputs !== undefined) {
      reconcileNestedStores(inputs.nested?.stores ?? []);

      live = renderSnapshot(inputs, config, basename(resolved.root)).text;
      frozen = ledger.text(key);
      if (frozen === null) {
        // Freeze only real content: an empty store leaves nothing at the head to
        // protect, and its first real snapshot may then appear without waste.
        if (live !== "") {
          // If the store advanced between the read and this freeze, tell the
          // model in the fresh block's header once; the head is not cached yet.
          let after = inputs.revisions;
          let header = "";
          let freshAck: SnapshotRevisions | null = inputs.revisions;
          try {
            after = await readCurrentRevisions(resolved.stores, inputs.nested);
            const suppressed = new Set(inputs.suppressedHintKeys ?? []);
            const packed = packStaleHintLines(
              staleHintLines(after, inputs.revisions, { maxLineChars: Math.min(240, config.deltaChars) })
                .filter((line) => !suppressed.has(line.key)),
              Math.min(240, config.deltaChars),
            );
            header = packed.text;
            freshAck = acknowledgeHintLines(inputs.revisions, inputs.revisions, packed.delivered);
          } catch {
            clearInjection();
            return;
          }
          if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
          const fresh = header === "" ? live : `${header}\n\n${live}`;
          ledger.freeze(key, inputs.state, fresh, globalOptionsFor(inputs));
          acknowledged = freshAck;
          ownMutations = [];
          persistFrozen(ctx.cwd);
          // Normally the freeze acknowledged exactly the frozen revision and
          // restore derives it from snapshotAt; a header hint moves it further.
          if (JSON.stringify(acknowledged) !== JSON.stringify(ledger.snapshotAt(key))) {
            persistSuppression();
          }
          frozen = fresh;
        } else {
          acknowledged = null;
        }
        reminder = "";
        pending = null;
      } else {
        // A legacy persisted frozen entry has no captured revisions; adopt the
        // current revisions as its baseline on first use, then hint on later moves.
        if (ledger.snapshotAt(key) === null) {
          ledger.adoptSnapshotRevisions(key, inputs.revisions);
          acknowledged = inputs.revisions;
          persistFrozen();
        }
        setPendingPlan(inputs, composeReminder(inputs));
      }
    }

    const workspaceId = activeWorkspace ?? ctx.cwd;
    if (!migrationOffered(baseSessionKey, resolved.root) &&
        !migrationOfferSuppressed && noticeWorkspace !== workspaceId) {
      const notice = await migrationNotice(resolved.root, config);
      if (token !== operationSeq || life !== lifecycle || key !== sessionKey) return;
      if (notice) {
        markMigrationOffered(baseSessionKey, resolved.root);
        noticeWorkspace = workspaceId;
        pendingNotice = notice;
      }
    }

    if (inputs !== undefined) {
      // A workspace with no store at all still needs a cue: otherwise the only
      // sign that memory exists is a tool schema, and a fresh workspace is exactly
      // where a first fact would be worth writing. An unreadable store is not
      // empty, so it never gets this line.
      const storeAbsent = !existsSync(resolved.stores.local.memoryFile);
      const hasContent = inputs.local.facts.length > 0 || inputs.local.notes.length > 0 ||
        inputs.global.facts.length > 0 || inputs.global.notes.length > 0 ||
        (inputs.nested?.stores.length ?? 0) > 0;
      const cue = hasContent ? SNAPSHOT_OVERFLOW_TEXT : storeAbsent ? EMPTY_SNAPSHOT_TEXT : "";
      const text = frozen ?? (live === "" ? cue : "");
      if (text) event.systemPromptOptions.sections[SNAPSHOT_SECTION] = text;
      else delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
    }
  });

  /**
   * One provider request: the change block rides at the end as a context
   * message, which Pi sends as a user message and keeps out of the transcript.
   * Nothing is stored twice, and the block is never appended twice.
   *
   * It is `context_with_system`, not `context`: a `context` handler that changes
   * the conversation makes Pi replay the current prompt sections and tool
   * declarations into one leading system message, so the head moves to index 0
   * and every cached byte behind it is rewritten. On a session that opened with
   * a `!` execution — a user message before the first system message — that is
   * a full prompt-cache miss and, on OpenAI Responses, the loss of all replayed
   * reasoning items (issue #2). This hook's list is sent as returned, so only
   * the tail grows.
   *
   * The block goes out once: Pi re-renders the delta from the frozen head on
   * every request, so the baseline advances past what this request carried.
   * A change is then announced when it happens instead of standing in every
   * later request until the session ends.
   */
  pi.on("context_with_system", async (event, ctx) => {
    if (!config.autoInject) return;
    let planText = reminder;
    let planAllHints = pending?.allHints ?? [];
    let deliveryState: SnapshotState | null = pending?.state ?? null;
    let deliveryGlobal: GlobalSnapshotOption | null = pending?.global ?? null;
    let reconciled = false;
    let superseded = false;
    const dropPreparedPlan = (): void => {
      planText = "";
      planAllHints = [];
      deliveryState = null;
      deliveryGlobal = null;
      superseded = true;
    };
    if (pending !== null || reminder !== "") {
      const token = ++operationSeq;
      const context = ctx as unknown as { cwd?: unknown; sessionManager?: { getSessionId?: () => string } } | undefined;
      const cwd = typeof context?.cwd === "string" ? context.cwd : activeWorkspace ?? process.cwd();
      const base = context !== undefined && typeof context.cwd === "string"
        ? keyOf(context as { sessionManager?: { getSessionId?: () => string } })
        : baseSessionKey;
      try {
        const resolved = await storesFor(cwd, config);
        if (token !== operationSeq || base !== baseSessionKey) {
          // A newer operation owns pending/reminder now; never deliver the older plan.
          dropPreparedPlan();
        } else if (resolved.status === "resolved") {
          if (activeWorkspace !== null && resolved.root !== activeWorkspace) {
            // The workspace moved without a prompt: the old report belongs to another bank.
            const entered = enterContext(base, resolved.root);
            if (entered.changed && config.autoInject) restoreSuppression(ctx);
            planText = "";
            planAllHints = [];
            deliveryState = null;
            deliveryGlobal = null;
            pending = null;
            reminder = "";
            reconciled = true;
          } else {
            const key = activeWorkspace === null ? enterContext(base, resolved.root).key : sessionKey;
            const life = lifecycle;
            const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
            if (token === operationSeq && life === lifecycle && key === sessionKey) {
              const plan = composeReminder(inputs);
              planText = plan.text;
              planAllHints = plan.allHints;
              deliveryState = planText === "" ? null : inputs.state;
              deliveryGlobal = planText === "" ? null : globalOptionsFor(inputs);
              reconciled = true;
            } else {
              dropPreparedPlan();
            }
          }
        }
      } catch {
        // Keep the prepared report when the live state cannot be read, unless
        // a newer operation has already superseded it.
        if (token !== operationSeq || base !== baseSessionKey) dropPreparedPlan();
      }
    }
    const budget = config.deltaChars;
    const joinBlocks = (parts: readonly string[]): string =>
      parts.filter((part) => part.trim().length > 0).join("\n\n");
    const notices = [...nestedNotices.entries()];
    let block = "";
    let deliveredHints: StaleHintLine[] = [];
    let deltaDelivered = false;
    let deliveredNoticeCount = 0;
    let pendingNoticeDelivered = false;
    if (planText !== "" && deliveryState !== null) {
      const planAt = (limit: number) => planReminder(
        deltaForState(sessionKey, deliveryState, deliveryGlobal ?? undefined),
        (maxChars) => deltaForState(sessionKey, deliveryState, deliveryGlobal ?? undefined, maxChars),
        planAllHints,
        limit,
      );
      // Prefer keeping all whole nested notices and re-rendering the delta in
      // the space left. Drop trailing notices only when the delta needs the room.
      for (let count = notices.length; count >= 0; count--) {
        const fixed = joinBlocks([...notices.slice(0, count).map(([, text]) => text), pendingNotice]);
        const remaining = budget - fixed.length - (fixed === "" ? 0 : 2);
        if (remaining <= 0) continue;
        const plan = planAt(remaining);
        if (plan.text === "") continue;
        const candidate = joinBlocks([fixed, plan.text]);
        if (candidate.length <= budget) {
          block = candidate;
          deliveredHints = plan.deliveredHints;
          deltaDelivered = plan.deltaDelivered;
          deliveredNoticeCount = count;
          pendingNoticeDelivered = pendingNotice.trim().length > 0;
          break;
        }
      }
    } else {
      // Notices and a non-delta prefix (for example a migration notice) still
      // share the message budget; whole notice blocks only.
      for (let count = notices.length; count >= 0; count--) {
        const candidate = joinBlocks([
          ...notices.slice(0, count).map(([, text]) => text), pendingNotice, planText,
        ]);
        if (candidate === "") continue;
        if (candidate.length <= budget) {
          block = candidate;
          deliveredNoticeCount = count;
          pendingNoticeDelivered = pendingNotice.trim().length > 0;
          break;
        }
      }
    }
    if (!block) {
      if (!superseded && planText === "" && (reconciled || pending !== null || reminder !== "")) {
        pending = null;
        reminder = "";
      }
      return;
    }
    // Every notice in this delivered block is now covered for the session.
    let persistNeeded = false;
    for (const [rel] of notices.slice(0, deliveredNoticeCount)) {
      nestedSettled.add(rel);
      if (!nestedCovered.has(rel)) {
        nestedCovered.add(rel);
        persistNeeded = true;
      }
      // Nested-bank notices are one-shot: the bytes just delivered belong to the
      // conversation, so later requests carry only newer notices or changes.
      nestedNotices.delete(rel);
    }
    if (pendingNoticeDelivered) {
      migrationOfferSuppressed = true;
      pendingNotice = "";
      persistNeeded = true;
    }
    if (persistNeeded) persistSuppression();
    // The block is returned, not pushed: this hook's documented result is the
    // transcript to send, and a host may hand in a copy. Pushing would work only
    // while Pi passes that list by reference, and a copy would swallow the block
    // *after* the baseline below had already moved past it.
    const messages = [
      ...event.messages,
      {
        role: "custom",
        customType: "remember-change",
        content: block,
        display: false,
        timestamp: Date.now(),
      } as never,
    ];
    if (!superseded) {
      if (planText !== "" && sessionKey !== "") {
        let baselineMoved = false;
        if (deltaDelivered && deliveryState !== null) {
          ledger.advance(sessionKey, deliveryState, deliveryGlobal ?? {});
          ownMutations = [];
          baselineMoved = true;
        }
        acknowledged = acknowledgeHintLines(acknowledged, ledger.snapshotAt(sessionKey), deliveredHints);
        if (baselineMoved) persistFrozen();
        persistSuppression();
      }
      pending = null;
      // The block, whether a delta or a one-shot migration offer, goes out once.
      reminder = "";
    }
    return { messages };
  });

  for (const spec of toolSpecs({ config })) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      promptSnippet: spec.promptSnippet,
      promptGuidelines: spec.promptGuidelines,
      parameters: spec.parameters,
      async execute(
        _toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        _onUpdate: unknown,
        toolCtx: { cwd: string },
      ) {
        try {
          const result = await (spec.execute as (args: unknown, exec: { cwd: string; signal?: AbortSignal }) => Promise<{ text: string; isError?: boolean; observed?: ObservedBanks; fullGlobal?: boolean; mutation?: MutationInfo }>)(
            params, { cwd: toolCtx.cwd, signal },
          );
          if (result.isError !== true) {
            if (spec.name === "memory_read") await retireNestedRead(toolCtx.cwd, result.observed);
            if (MUTATING.has(spec.name)) {
              if (result.mutation !== undefined) ownMutations.push(result.mutation);
              await refreshReminder(toolCtx.cwd);
            } else if (READ_CLEARING.has(spec.name)) {
              await acknowledgeResult(toolCtx.cwd, result.observed, result.fullGlobal === true);
            }
          }
          return {
            content: [{ type: "text" as const, text: result.text }],
            details: {},
            ...(result.isError ? { isError: true } : {}),
          };
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: `remember: ${(error as Error).message}` }],
            details: {},
            isError: true,
          };
        }
      },
    });
  }

  registerMemoryCommand(pi, {
    status: async (ctx) => {
      const resolved = await storesFor(ctx.cwd, config);
      if (resolved.status === "error") return `pi-remember: ${resolved.message}`;
      try {
        const info = await statusInfo(resolved, config);
        await acknowledgeResult(ctx.cwd, info.observed);
        return info.text;
      } catch (error) {
        return `pi-remember: ${(error as Error).message}`;
      }
    },
    migrate: async (ctx) => {
      const resolved = await storesFor(ctx.cwd, config);
      if (resolved.status === "error") return `pi-remember: ${resolved.message}`;
      const detection = await detectForWorkspace(resolved.root, config);
      if (!detection) return `No legacy memory store found for ${resolved.root}.`;
      try {
        let beforeRevision: number | null = null;
        try { beforeRevision = await readStoreRevision({ dir: detection.target }); } catch { /* best effort */ }
        const report = await migrate({ source: detection.source, target: detection.target });
        let afterRevision: number | null = null;
        try { afterRevision = await readStoreRevision({ dir: detection.target }); } catch { /* best effort */ }
        if (beforeRevision !== null && afterRevision !== null) {
          const mutation = await migrationMutationInfo(detection.target, beforeRevision, afterRevision);
          if (mutation !== undefined) ownMutations.push(mutation);
        }
        pendingNotice = "";
        migrationOfferSuppressed = true;
        markMigrationOffered(baseSessionKey, resolved.root);
        await refreshReminder(ctx.cwd);
        return formatReport(report);
      } catch (error) {
        return `Migration refused: ${(error as Error).message}`;
      }
    },
  });
}
