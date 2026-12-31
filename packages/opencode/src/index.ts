import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Context } from "@opencode/plugin";
import {
  acknowledgeHintLines,
  diffStates,
  EMPTY_SNAPSHOT_TEXT,
  entryId,
  globalStateFromCatalogue,
  SNAPSHOT_OVERFLOW_TEXT,
  packStaleHintLines,
  physicalStoreDir,
  invalidateNestedScan,
  planReminder,
  SnapshotLedger,
  staleHintLines,
  ensureStoreVersion,
  readStoreRevision,
  readStoreVersion,
  type GlobalSnapshotOption,
  type SnapshotDelta,
  type SnapshotRevisions,
  type StaleHintLine,
} from "@seangle/remember-core";
import { migrate } from "@seangle/remember-migrators";
import { loadConfig, storesFor, type RememberConfig } from "./context.ts";
import {
  acknowledgeObserved,
  detectForWorkspace,
  formatReport,
  migrationMutationInfo,
  readCurrentRevisions,
  readSnapshotInputs,
  renderSnapshot,
  statusInfo,
  toolSpecs,
  type MutationInfo,
  type ObservedBanks,
} from "./tools.ts";

/**
 * Offer a migration once per session when a legacy store exists and the target
 * is not initialized. The model asks the user; nothing is written without
 * consent.
 */
function createMigrationNotice() {
  const noticed = new Set<string>();
  return async function migrationNotice(sessionID: string, cwd: string, config: RememberConfig): Promise<string> {
    if (noticed.has(sessionID)) return "";
    try {
      const resolved = await storesFor(cwd, config);
      if (resolved.status !== "resolved") return "";
      const detection = await detectForWorkspace(resolved.root, config);
      if (!detection) return "";
      const targetVersion = await readStoreVersion({ dir: detection.target });
      if (targetVersion !== null) return "";
      noticed.add(sessionID);
      const where = detection.source === detection.target
        ? `at ${detection.source}, which is missing only remember.json`
        : `at ${detection.source}; no remember store exists at ${detection.target}`;
      return `<remember-migration>\nLegacy memory detected: ${detection.description} ${where}.\nAsk the user whether to migrate. If they agree, call memory_migrate (dryRun first if unsure). If they decline, continue without it and do not ask again this session.\n</remember-migration>`;
    } catch {
      // Detection is advisory; never block injection on it.
      return "";
    }
  };
}

/**
 * Mount the memory engine: ten model-facing tools, a `/memory` command, and a
 * per-session system snapshot.
 *
 * The snapshot is written once per session and then held byte-identical: the
 * system prompt is the first bytes of every request, so re-rendering it after a
 * memory write would throw away the provider's cached prefix every time. A
 * later change is delivered as a `<system_reminder>` synthetic message, which
 * appends at the end of the conversation and leaves the head untouched.
 */
export default {
  id: "remember",
  async setup(ctx: Context) {
    const config = loadConfig(ctx.options);
    const migrationNotice = createMigrationNotice();
    const readClearing = new Set(["memory_read", "memory_search", "memory_status"]);
    const mutating = new Set([
      "memory_init", "memory_write", "memory_store", "memory_update",
      "memory_forget", "memory_restore", "memory_migrate",
    ]);
    const ledger = new SnapshotLedger({ maxChars: config.deltaChars, maxSessions: 16 });
    /** Reminders already handed to a session, so a change is delivered once. */
    const delivered = new Map<string, string>();
    /** The cwd each session had when its snapshot was frozen. */
    const frozenAt = new Map<string, string>();
    /** Revisions the session already saw in its frozen head, a tail, or a read. */
    const acknowledged = new Map<string, SnapshotRevisions>();

    /** Own successful mutations not yet covered by a moved baseline. */
    const ownMutations = new Map<string, MutationInfo[]>();

    /** Global options from a snapshot read, for per-entry global diffs. */
    const globalOptionsFor = (inputs: Awaited<ReturnType<typeof readSnapshotInputs>>): GlobalSnapshotOption => {
      const indeterminate = inputs.global.notesIncomplete === true ||
        (inputs.global.invalidNotes?.length ?? 0) > 0;
      return {
        globalText: inputs.global.text,
        globalState: globalStateFromCatalogue(inputs.global),
        ...(indeterminate ? { globalIndeterminate: true } : {}),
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
      const factAllowed = (entry: { meta?: string; line: string }) => {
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

    const advanceOwnMutation = async (sessionID: string): Promise<void> => {
      const mutations = ownMutations.get(sessionID);
      if (mutations === undefined || mutations.length === 0) return;
      try {
        const cwd = await cwdOf(sessionID);
        const resolved = await storesFor(cwd, config);
        if (resolved.status !== "resolved") return;
        const baseline = ledger.get(sessionID);
        const baselineGlobal = ledger.global(sessionID);
        const baselineRevisions = baseline?.revisions;
        if (baseline === null || baselineRevisions === undefined) {
          ownMutations.delete(sessionID);
          return;
        }
        const [localDir, globalDir] = await Promise.all([
          physicalStoreDir(resolved.stores.local.dir),
          physicalStoreDir(resolved.stores.global.dir),
        ]);
        const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
        if (ledger.get(sessionID) !== baseline || ledger.global(sessionID) !== baselineGlobal) return;
        const currentRevisions = inputs.state.revisions;
        if (currentRevisions === undefined) return;
        const nestedDirs = new Map<string, string>();
        for (const store of inputs.nested?.stores ?? []) {
          nestedDirs.set(store.rel, await physicalStoreDir(dirname(store.memoryFile)));
        }
        type ResolvedMutation = { mutation: MutationInfo; bank: string; kind: "local" | "global" | "nested"; rel?: string };
        const resolvedMutations: ResolvedMutation[] = [];
        const dropped = new Set<MutationInfo>();
        for (const mutation of mutations) {
          const dir = await physicalStoreDir(mutation.dir);
          if (dir === localDir) {
            resolvedMutations.push({ mutation, bank: "local", kind: "local" });
            continue;
          }
          if (dir === globalDir) {
            resolvedMutations.push({ mutation, bank: "global", kind: "global" });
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
          resolvedMutations.push({ mutation, bank: `nested:${nestedRel}`, kind: "nested", rel: nestedRel });
        }
        if (dropped.size > 0) {
          const current = ownMutations.get(sessionID) ?? [];
          ownMutations.set(sessionID, current.filter((item) => !dropped.has(item)));
        }
        if (resolvedMutations.length === 0) return;
        const groups = new Map<string, { kind: "local" | "global" | "nested"; rel?: string; mutations: MutationInfo[] }>();
        for (const item of resolvedMutations) {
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
          if (baseRev === undefined || curRev === undefined) return;
          const sorted = [...group.mutations].sort((a, b) =>
            a.beforeRevision - b.beforeRevision || a.afterRevision - b.afterRevision);
          let expected = baseRev;
          for (const mutation of sorted) {
            if (mutation.beforeRevision !== expected) return;
            const step = mutation.revisionStep ?? 1;
            if (!Number.isInteger(step) || step < 0 || mutation.afterRevision !== mutation.beforeRevision + step) return;
            expected = mutation.afterRevision;
          }
          if (curRev !== expected) return;
        }
        for (const rel of new Set([...Object.keys(baselineNested), ...Object.keys(currentNested)])) {
          if (groups.has(`nested:${rel}`)) continue;
          if (baselineNested[rel] !== currentNested[rel]) return;
        }
        if (!groups.has("local") && !sameRevisions(baselineRevisions.local, currentRevisions.local)) return;
        if (!aliased && !groups.has("global") &&
            !sameRevisions(baselineRevisions.global, currentRevisions.global)) return;

        const localDelta = diffStates(baseline, inputs.state);
        const currentGlobalState = globalStateFromCatalogue(inputs.global);
        const globalDelta = baselineGlobal === null ? null : diffStates(baselineGlobal, currentGlobalState);
        const localAllowed = accumulateAllowed(groups.get("local")?.mutations ?? []);
        if (!deltaFactsNotesUseOnly(localDelta, localAllowed)) return;
        const globalAllowed = accumulateAllowed(groups.get("global")?.mutations ?? []);
        if (globalDelta === null) {
          if (groups.has("global")) return;
        } else {
          if (globalDelta.nestedAdded.length + globalDelta.nestedRemoved.length + globalDelta.nestedChanged.length > 0) return;
          if (!deltaFactsNotesUseOnly(globalDelta, globalAllowed)) return;
          if (!groups.has("global") && globalDelta.count > 0) return;
        }
        if (localDelta.nestedRemoved.length > 0) return;
        const changedNested = new Set<string>();
        for (const store of localDelta.nestedAdded) {
          const rel = nestedIdentity(store);
          const group = groups.get(`nested:${rel}`);
          if (group === undefined || changedNested.has(rel)) return;
          changedNested.add(rel);
          const allowed = accumulateAllowed(group.mutations);
          const countDelta = Math.abs(store.facts) + Math.abs(store.notes);
          if (countDelta > allowed.maxChanges) return;
        }
        for (const change of localDelta.nestedChanged) {
          const rel = nestedIdentity(change.after);
          const group = groups.get(`nested:${rel}`);
          if (group === undefined || changedNested.has(rel)) return;
          changedNested.add(rel);
          const allowed = accumulateAllowed(group.mutations);
          const countDelta = Math.abs(change.after.facts - change.before.facts) +
            Math.abs(change.after.notes - change.before.notes);
          if (countDelta > allowed.maxChanges) return;
        }
        if (ledger.get(sessionID) !== baseline || ledger.global(sessionID) !== baselineGlobal) return;

        ledger.advance(sessionID, inputs.state, globalOptionsFor(inputs));
        const ackBase = acknowledged.get(sessionID) ?? ledger.snapshotAt(sessionID) ?? currentRevisions;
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
        acknowledged.set(sessionID, nextAck);
        ownMutations.delete(sessionID);
      } catch {
        // Advisory: self-write baseline advance must never fail a tool result.
      }
    };

    /** The session's workspace, not the plugin's location: sessions can move. */
    const cwdOf = async (sessionID: string): Promise<string> => {
      const session = await ctx.session.get({ sessionID });
      return session.location.directory;
    };

    const acknowledgeResult = async (
      sessionID: string,
      cwd: string,
      observed: ObservedBanks | undefined,
      fullGlobal = false,
    ): Promise<void> => {
      if (observed === undefined || Object.keys(observed).length === 0) return;
      try {
        const resolved = await storesFor(cwd, config);
        if (resolved.status !== "resolved") return;
        acknowledged.set(sessionID, await acknowledgeObserved(
          resolved.stores, config, acknowledged.get(sessionID) ?? null, ledger.snapshotAt(sessionID), observed,
        ) ?? { local: 0, global: 0, nested: {} });
        if (fullGlobal) {
          const globalDir = resolved.stores.global.dir;
          const observedGlobal = observed[globalDir];
          if (observedGlobal !== undefined) {
            const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
            if (observedGlobal === inputs.revisions.global && ledger.has(sessionID)) {
              ledger.advanceGlobal(sessionID, globalOptionsFor(inputs), inputs.state.revisions);
            }
          }
        }
      } catch {
        // Advisory: never fail a read over hint tracking.
      }
    };

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "memory",
        description: "Persistent plain-file memory: facts, notes, lexical search, and recovery.",
      });
      for (const spec of toolSpecs({ config, cwdOf: (exec) => cwdOf(exec.sessionID) })) {
        editor.add({
          // "memory" is the namespace, so the effective name stays memory_write.
          name: spec.name.replace(/^memory_/, ""),
          options: { namespace: "memory" },
          description: spec.description,
          input: spec.parameters,
          execute: async (args, toolCtx) => {
            try {
              const result = await spec.execute(args as never, { sessionID: toolCtx.sessionID, signal: toolCtx.signal });
              if (result.isError !== true && mutating.has(spec.name)) {
                invalidateNestedScan();
                if (result.mutation !== undefined) {
                  const list = ownMutations.get(toolCtx.sessionID) ?? [];
                  list.push(result.mutation);
                  ownMutations.set(toolCtx.sessionID, list);
                  await advanceOwnMutation(toolCtx.sessionID);
                }
              }
              if (result.isError !== true && readClearing.has(spec.name)) {
                try {
                  const cwd = await cwdOf(toolCtx.sessionID);
                  await acknowledgeResult(toolCtx.sessionID, cwd, result.observed, result.fullGlobal === true);
                } catch {
                  // Advisory: never fail a read over stale-hint tracking.
                }
              }
              return result.isError
                ? { content: result.text, metadata: { isError: true } }
                : { content: result.text };
            } catch (error) {
              return { content: `remember: ${(error as Error).message}`, metadata: { isError: true } };
            }
          },
        });
      }
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "memory",
        description: "Show memory status, or migrate a legacy store with /memory migrate",
        execute: async ({ sessionID, prompt }) => {
          const input = prompt.text.trim().toLowerCase();
          const reply = async (text: string) => ctx.session.synthetic({ sessionID, text });
          if (input !== "" && input !== "status" && input !== "migrate") {
            return reply("Usage: /memory [status|migrate]");
          }
          let cwd: string;
          try {
            cwd = await cwdOf(sessionID);
          } catch (error) {
            return reply(`remember: cannot resolve this session's workspace: ${(error as Error).message}`);
          }
          const resolved = await storesFor(cwd, config);
          if (resolved.status === "error") return reply(`pi-remember: ${resolved.message}`);
          if (input === "migrate") {
            try {
              const detection = await detectForWorkspace(resolved.root, config);
              if (!detection) return reply(`No legacy memory store found for ${resolved.root}.`);
              let beforeRevision: number | null = null;
              try { beforeRevision = await readStoreRevision({ dir: detection.target }); } catch { /* best effort */ }
              const report = await migrate({ source: detection.source, target: detection.target });
              let afterRevision: number | null = null;
              try { afterRevision = await readStoreRevision({ dir: detection.target }); } catch { /* best effort */ }
              invalidateNestedScan();
              if (beforeRevision !== null && afterRevision !== null) {
                const mutation = await migrationMutationInfo(detection.target, beforeRevision, afterRevision);
                if (mutation !== undefined) {
                  const list = ownMutations.get(sessionID) ?? [];
                  list.push(mutation);
                  ownMutations.set(sessionID, list);
                  await advanceOwnMutation(sessionID);
                }
              }
              return reply(formatReport(report));
            } catch (error) {
              return reply(`Migration refused: ${(error as Error).message}`);
            }
          }
          try {
            const info = await statusInfo(resolved, config);
            await acknowledgeResult(sessionID, cwd, info.observed);
            return reply(info.text);
          } catch (error) {
            return reply(`remember: ${(error as Error).message}`);
          }
        },
      });
    });

    interface ReminderPlanResult {
      text: string;
      hints: StaleHintLine[];
      deltaDelivered: boolean;
    }

    const composeReminder = (
      sessionID: string,
      inputs: Awaited<ReturnType<typeof readSnapshotInputs>>,
    ): ReminderPlanResult => {
      if (!ledger.has(sessionID)) return { text: "", hints: [], deltaDelivered: false };
      const global = globalOptionsFor(inputs);
      const fullDelta = ledger.delta(sessionID, inputs.state, global);
      const suppressed = new Set(inputs.suppressedHintKeys ?? []);
      const hints = staleHintLines(inputs.revisions, ledger.snapshotAt(sessionID), {
        acknowledged: acknowledged.get(sessionID) ?? null,
        maxLineChars: Math.min(240, config.deltaChars),
      }).filter((line) => !suppressed.has(line.key));
      const plan = planReminder(
        fullDelta,
        (maxChars) => ledger.delta(sessionID, inputs.state, { ...global, maxChars }),
        hints,
        config.deltaChars,
      );
      return { text: plan.text, hints: plan.deliveredHints, deltaDelivered: plan.deltaDelivered };
    };

    await ctx.session.hook("context", async (event) => {
      if (!config.autoInject) return;
      try {
        const cwd = await cwdOf(event.sessionID);
        const resolved = await storesFor(cwd, config);
        if (resolved.status !== "resolved") return;
        const stores = resolved.stores;

        // Adopt a copied tree that is missing only its marker; a failure
        // downgrades to "inject nothing", never to a broken request.
        for (const scope of ["global", "local"] as const) {
          try {
            await ensureStoreVersion(stores[scope]);
          } catch {
            return;
          }
        }

        const inputs = await readSnapshotInputs(stores, config, resolved.root);
        // A session that moved workspace starts over: its store is another one.
        if (frozenAt.get(event.sessionID) !== resolved.root) {
          ledger.forget(event.sessionID);
          delivered.delete(event.sessionID);
          acknowledged.delete(event.sessionID);
          ownMutations.delete(event.sessionID);
          frozenAt.set(event.sessionID, resolved.root);
        }

        const live = renderSnapshot(inputs, config, basename(resolved.root)).text;
        let frozen = ledger.text(event.sessionID);
        if (frozen === null) {
          // Freeze only real content: an empty store leaves nothing at the head
          // to protect, and its first real snapshot may appear without waste.
          if (live !== "") {
            // If the store moved between the read and this freeze, the fresh
            // block carries one header hint; its head is not cached yet.
            const after = await readCurrentRevisions(stores, inputs.nested);
            const suppressed = new Set(inputs.suppressedHintKeys ?? []);
            const packed = packStaleHintLines(
              staleHintLines(after, inputs.revisions, { maxLineChars: Math.min(240, config.deltaChars) })
                .filter((line) => !suppressed.has(line.key)),
              Math.min(240, config.deltaChars),
            );
            const header = packed.text;
            const fresh = header === "" ? live : `${header}\n\n${live}`;
            ledger.freeze(event.sessionID, inputs.state, fresh, globalOptionsFor(inputs));
            acknowledged.set(event.sessionID, acknowledgeHintLines(
              inputs.revisions, inputs.revisions, packed.delivered,
            ) ?? inputs.revisions);
            ownMutations.delete(event.sessionID);
            frozen = fresh;
          } else {
            acknowledged.delete(event.sessionID);
          }
        } else {
          const plan = composeReminder(event.sessionID, inputs);
          if (plan.text !== "" && plan.text !== delivered.get(event.sessionID)) {
            // Durable and appended: the transcript itself keeps the change, so
            // the baseline advances and the next block holds only what is new.
            await ctx.session.synthetic({ sessionID: event.sessionID, text: plan.text });
            delivered.set(event.sessionID, plan.text);
            if (plan.deltaDelivered) {
              ledger.advance(event.sessionID, inputs.state, globalOptionsFor(inputs));
              ownMutations.delete(event.sessionID);
            }
            acknowledged.set(event.sessionID, acknowledgeHintLines(
              acknowledged.get(event.sessionID), ledger.snapshotAt(event.sessionID), plan.hints,
            ) ?? { local: 0, global: 0, nested: {} });
          }
        }

        const notice = await migrationNotice(event.sessionID, cwd, config);
        // A workspace with no store at all still needs a cue: otherwise the only
        // sign that memory exists is a tool schema, and a fresh workspace is
        // exactly where a first fact would be worth writing. An unreadable
        // store is not empty, so it never gets this line.
        const storeAbsent = !existsSync(stores.local.memoryFile);
        const hasContent = inputs.local.facts.length > 0 || inputs.local.notes.length > 0 ||
          inputs.global.facts.length > 0 || inputs.global.notes.length > 0 ||
          (inputs.nested?.stores.length ?? 0) > 0;
        const cue = hasContent ? SNAPSHOT_OVERFLOW_TEXT : storeAbsent ? EMPTY_SNAPSHOT_TEXT : "";
        const frozenOrCue = frozen ?? (live === "" ? cue : "");
        const text = [notice, frozenOrCue].filter((part) => part.trim().length > 0).join("\n\n");
        if (!text) return;
        event.system.push({ type: "text", text });
      } catch {
        // Memory is background knowledge; a failed read must not fail a model call.
      }
    });
  },
};
