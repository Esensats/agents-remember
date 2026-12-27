import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  acknowledgeHintLines,
  advertiseRoot,
  describeCounts,
  EMPTY_SNAPSHOT_TEXT,
  SNAPSHOT_OVERFLOW_TEXT,
  nestedBankReminder,
  packStaleHintLines,
  planReminder,
  SnapshotLedger,
  ensureStoreVersion,
  readStoreVersion,
  staleHintLines,
  type NestedStore,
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
  readCurrentRevisions,
  readSnapshotInputs,
  renderSnapshot,
  statusInfo,
  toolSpecs,
  type ObservedBanks,
} from "./tools.ts";

/** System-prompt section name; Pi wraps it in a matching <remember> tag. */
const SNAPSHOT_SECTION = "remember";

/** Custom session-entry type that persists the frozen section across a restart. */
const FROZEN_ENTRY_TYPE = "remember-frozen";
const FROZEN_ENTRY_VERSION = 1;

/** Larger snapshots stay in memory only; a session entry must not grow without bound. */
const MAX_FROZEN_ENTRY_BYTES = 512 * 1024;

/** Bounds for the just-in-time nested-bank notices per session. */
const MAX_NESTED_NOTICES = 3;

/** Argument fields that can name a file or directory a tool is about to touch. */
const PATH_FIELDS = ["path", "file_path", "filePath", "command", "pattern", "notebook_path"];

/** Tools that can change what a snapshot shows. */
const MUTATING = new Set([
  "memory_init", "memory_write", "memory_store", "memory_update",
  "memory_forget", "memory_restore", "memory_migrate",
]);

/** Tools whose result already shows current memory, so an undelivered stale hint clears. */
const READ_CLEARING = new Set(["memory_read", "memory_search", "memory_status"]);

/** The frozen prompt section and the baseline it was rendered from. */
interface FrozenEntryData {
  v: 1;
  cwd: string;
  text: string;
  state: SnapshotState;
  globalText: string;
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
    typeof store.facts === "number" && typeof store.notes === "number");
  const revisionsOk = value.revisions === undefined || isFrozenRevisions(value.revisions);
  return factsOk && notesOk && nestedOk && revisionsOk;
}

/** Parse one custom entry's payload; `null` means ignore it and freeze afresh. */
function parseFrozenEntry(data: unknown, cwd: string): FrozenEntryData | null {
  if (!isRecord(data)) return null;
  if (jsonByteLength(data) > MAX_FROZEN_ENTRY_BYTES) return null;
  if (data.v !== FROZEN_ENTRY_VERSION || data.cwd !== cwd) return null;
  if (typeof data.text !== "string" || data.text.length === 0) return null;
  if (typeof data.globalText !== "string") return null;
  if (!isFrozenState(data.state)) return null;
  return { v: FROZEN_ENTRY_VERSION, cwd, text: data.text, state: data.state, globalText: data.globalText };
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
  /** Pi runs one session at a time; this is its key and its pending change block. */
  let sessionKey = "session";
  let reminder = "";
  /** The state `reminder` was rendered from, so a delivered block moves the baseline. */
  let pending: {
    state: SnapshotState;
    globalText: string;
    hints: StaleHintLine[];
    deltaDelivered: boolean;
  } | null = null;
  /** Revisions the model has already been given (frozen head, delivered tail, or a read). */
  let acknowledged: SnapshotRevisions | null = null;
  /** Nested banks seen by the last snapshot, and the ones this session heard about. */
  let nestedStores: NestedStore[] = [];
  const nestedNotices = new Map<string, string>();

  /** Drop the just-in-time notices: their bytes belong to the conversation so far. */
  const clearNestedNotices = (): void => {
    nestedStores = [];
    nestedNotices.clear();
  };

  /** The notices, oldest first, as one block; `""` when there are none. */
  const nestedBlock = (): string => [...nestedNotices.values()].join("\n\n");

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
   * Tell the model about the bank of a nested workspace it just started
   * touching, once per session and never after it has read that bank. A nested
   * bank is invisible otherwise: the snapshot only lists its path and counts,
   * and a model does not read a bank it was never told it is inside.
   */
  const noteTouchedBanks = async (
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): Promise<void> => {
    if (!config.nested || nestedStores.length === 0) return;
    const inside = (value: string, root: string): boolean =>
      value === root || value.startsWith(root + sep);
    // A read of a bank is the goal: the notice did its work and goes away.
    const readRoot = toolName.startsWith("memory_") && typeof input.root === "string" ? input.root.trim() : "";
    if (readRoot) {
      const canonicalRead = await canonicalInputPath(cwd, readRoot);
      for (const store of nestedStores) {
        if (inside(canonicalRead, store.root)) nestedNotices.delete(store.rel);
      }
    }
    const values = PATH_FIELDS.map((field) => input[field])
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (values.length === 0) return;
    const touchedPaths = new Set<string>();
    for (const field of PATH_FIELDS) {
      const value = input[field];
      if (typeof value !== "string" || value.trim().length === 0) continue;
      if (field === "command") {
        for (const token of value.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
          const cleaned = token.replace(/^["']|["']$/g, "");
          if (!cleaned || cleaned.startsWith("-")) continue;
          touchedPaths.add(await canonicalInputPath(cwd, cleaned));
        }
      } else {
        touchedPaths.add(await canonicalInputPath(cwd, value));
      }
    }
    for (const store of nestedStores) {
      if (nestedNotices.has(store.rel) || nestedNotices.size >= MAX_NESTED_NOTICES) continue;
      const touched = [...touchedPaths].some((path) => inside(path, store.root));
      if (touched) {
        nestedNotices.set(store.rel, nestedBankReminder(store.rel, describeCounts(store.facts, store.notes), advertiseRoot(store)));
      }
    }
  };

  pi.on("tool_call", async (event, ctx) => {
    try {
      // The event union is host-defined per tool; only these fields matter here.
      const record = event as unknown as {
        toolName?: string;
        input?: Record<string, unknown>;
        cwd?: unknown;
      };
      const context = ctx as unknown as { cwd?: unknown } | undefined;
      const cwd = typeof context?.cwd === "string" ? context.cwd
        : typeof record.cwd === "string" ? record.cwd
        : process.cwd();
      await noteTouchedBanks(record.toolName ?? "", record.input ?? {}, cwd);
    } catch {
      // Advisory only: never block a tool call on it.
    }
  });

  const keyOf = (ctx: { sessionManager?: { getSessionId?: () => string } }): string => {
    try {
      return ctx.sessionManager?.getSessionId?.() ?? sessionKey;
    } catch {
      return sessionKey;
    }
  };

  /** Persist the frozen snapshot as a custom entry that never enters LLM context. */
  const persistFrozen = (cwd: string, state: SnapshotState, text: string, globalText: string): void => {
    try {
      const data: FrozenEntryData = { v: FROZEN_ENTRY_VERSION, cwd, text, state, globalText };
      if (jsonByteLength(data) > MAX_FROZEN_ENTRY_BYTES) return;
      (pi as { appendEntry?: (customType: string, data?: unknown) => void }).appendEntry?.(FROZEN_ENTRY_TYPE, data);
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
      ledger.freeze(sessionKey, data.state, data.text, data.globalText);
      acknowledged = ledger.snapshotAt(sessionKey);
      return true;
    } catch {
      return false;
    }
  };

  interface ReminderPlanResult {
    text: string;
    hints: StaleHintLine[];
    deltaDelivered: boolean;
  }

  /** Bounded tail block: change delta plus whole stale-hint lines that fit. */
  const composeReminder = (inputs: Awaited<ReturnType<typeof readSnapshotInputs>>): ReminderPlanResult => {
    if (!ledger.has(sessionKey)) return { text: "", hints: [], deltaDelivered: false };
    const fullDelta = ledger.delta(sessionKey, inputs.state, { globalText: inputs.global.text });
    const hints = staleHintLines(inputs.revisions, ledger.snapshotAt(sessionKey), {
      acknowledged,
      maxLineChars: Math.min(240, config.deltaChars),
    });
    const plan = planReminder(
      fullDelta,
      (maxChars) => ledger.delta(sessionKey, inputs.state, { globalText: inputs.global.text, maxChars }),
      hints,
      config.deltaChars,
    );
    return { text: plan.text, hints: plan.deliveredHints, deltaDelivered: plan.deltaDelivered };
  };

  /** Recompute the change block after a memory write, so the next request is current. */
  const refreshReminder = async (cwd: string): Promise<void> => {
    try {
      const resolved = await storesFor(cwd, config);
      if (resolved.status !== "resolved") {
        reminder = "";
        pending = null;
        return;
      }
      const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
      const plan = composeReminder(inputs);
      reminder = plan.text;
      pending = reminder === ""
        ? null
        : { state: inputs.state, globalText: inputs.global.text, hints: plan.hints, deltaDelivered: plan.deltaDelivered };
    } catch {
      reminder = "";
      pending = null;
    }
  };

  /** Merge revisions actually observed by a successful read/status result. */
  const acknowledgeResult = async (cwd: string, observed: ObservedBanks | undefined): Promise<void> => {
    if (observed === undefined || Object.keys(observed).length === 0) return;
    try {
      const resolved = await storesFor(cwd, config);
      if (resolved.status !== "resolved") return;
      acknowledged = await acknowledgeObserved(
        resolved.stores, config, acknowledged, ledger.snapshotAt(sessionKey), observed,
      );
      await refreshReminder(cwd);
    } catch {
      // Advisory: never fail a read over hint tracking.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    const previousKey = sessionKey;
    sessionKey = keyOf(ctx);
    if (previousKey !== sessionKey) ledger.forget(previousKey);
    ledger.forget(sessionKey);
    reminder = "";
    pending = null;
    acknowledged = null;
    clearNestedNotices();
    if (config.autoInject) restoreFrozen(ctx);
    // Adopt a store that already exists without a marker (e.g. a copied tree),
    // and surface an invalid version instead of injecting nothing silently.
    const resolved = await storesFor(ctx.cwd, config);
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
  pi.on("session_compact", async (_event, ctx) => {
    ledger.forget(keyOf(ctx));
    reminder = "";
    pending = null;
    acknowledged = null;
    clearNestedNotices();
  });

  pi.on("session_shutdown", async () => {
    ledger.forget(sessionKey);
    reminder = "";
    pending = null;
    acknowledged = null;
    clearNestedNotices();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!config.autoInject) {
      delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
      return;
    }
    sessionKey = keyOf(ctx);
    const resolved = await storesFor(ctx.cwd, config);
    if (resolved.status === "error") {
      delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
      reminder = "";
      pending = null;
      acknowledged = null;
      return;
    }
    let inputs: Awaited<ReturnType<typeof readSnapshotInputs>>;
    try {
      inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
    } catch {
      // A malformed revision sidecar never injects a false empty snapshot.
      delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
      reminder = "";
      pending = null;
      acknowledged = null;
      return;
    }
    nestedStores = inputs.nested?.stores ?? [];

    const live = renderSnapshot(inputs, config, basename(resolved.root)).text;
    let frozen = ledger.text(sessionKey);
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
          const packed = packStaleHintLines(
            staleHintLines(after, inputs.revisions, { maxLineChars: Math.min(240, config.deltaChars) }),
            Math.min(240, config.deltaChars),
          );
          header = packed.text;
          freshAck = acknowledgeHintLines(inputs.revisions, inputs.revisions, packed.delivered);
        } catch {
          delete event.systemPromptOptions.sections[SNAPSHOT_SECTION];
          reminder = "";
          pending = null;
          acknowledged = null;
          return;
        }
        const fresh = header === "" ? live : `${header}\n\n${live}`;
        ledger.freeze(sessionKey, inputs.state, fresh, inputs.global.text);
        acknowledged = freshAck;
        persistFrozen(ctx.cwd, inputs.state, fresh, inputs.global.text);
        frozen = fresh;
      } else {
        acknowledged = null;
      }
      reminder = "";
      pending = null;
    } else {
      // A legacy persisted frozen entry has no captured revisions; adopt the
      // current revisions as its baseline on first use, then hint on later moves.
      if (ledger.snapshotAt(sessionKey) === null) {
        ledger.adoptSnapshotRevisions(sessionKey, inputs.revisions);
        acknowledged = inputs.revisions;
      }
      const plan = composeReminder(inputs);
      reminder = plan.text;
      pending = reminder === ""
        ? null
        : { state: inputs.state, globalText: inputs.global.text, hints: plan.hints, deltaDelivered: plan.deltaDelivered };
    }

    let notice = "";
    if (!migrationOffered(sessionKey, resolved.root)) {
      notice = await migrationNotice(resolved.root, config);
      if (notice) markMigrationOffered(sessionKey, resolved.root);
    }
    // The migration notice is not memory: it rides with the reminder, so the
    // section stays byte-identical for the whole session.
    reminder = [notice, reminder].filter((part) => part.trim().length > 0).join("\n\n");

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
  pi.on("context_with_system", async (event) => {
    if (!config.autoInject) return;
    const block = [nestedBlock(), reminder].filter((part) => part.trim().length > 0).join("\n\n");
    if (!block) return;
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
    if (pending !== null) {
      if (pending.deltaDelivered) {
        ledger.advance(sessionKey, pending.state, { globalText: pending.globalText });
      }
      acknowledged = acknowledgeHintLines(acknowledged, ledger.snapshotAt(sessionKey), pending.hints);
      pending = null;
    }
    // The block, whether a delta or a one-shot migration offer, goes out once.
    reminder = "";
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
          const result = await (spec.execute as (args: unknown, exec: { cwd: string; signal?: AbortSignal }) => Promise<{ text: string; isError?: boolean }>)(
            params, { cwd: toolCtx.cwd, signal },
          );
          if (result.isError !== true) {
            if (MUTATING.has(spec.name)) await refreshReminder(toolCtx.cwd);
            else if (READ_CLEARING.has(spec.name)) await acknowledgeResult(toolCtx.cwd, result.observed);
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
        const report = await migrate({ source: detection.source, target: detection.target });
        await refreshReminder(ctx.cwd);
        return formatReport(report);
      } catch (error) {
        return `Migration refused: ${(error as Error).message}`;
      }
    },
  });
}
