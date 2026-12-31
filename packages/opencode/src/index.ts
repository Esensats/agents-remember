import { existsSync } from "node:fs";
import { basename } from "node:path";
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
  readStoreVersion,
  type GlobalStateInput,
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

    /** Global options from a snapshot read, for per-entry global diffs. */
    const globalOptionsFor = (inputs: Awaited<ReturnType<typeof readSnapshotInputs>>): GlobalStateInput => ({
      globalText: inputs.global.text,
      globalState: globalStateFromCatalogue(inputs.global),
    });

    const sameRevisions = (a: number | undefined, b: number | undefined): boolean => a === b;
    const sameNestedRevisions = (a: Record<string, number> | undefined, b: Record<string, number> | undefined): boolean => {
      const left = a ?? {};
      const right = b ?? {};
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) if (left[key] !== right[key]) return false;
      return true;
    };
    const deltaUsesOnly = (delta: SnapshotDelta, mutation: MutationInfo): boolean => {
      if (delta.count > mutation.maxChanges) return false;
      if ((delta.pins ?? []).length > 0) return false;
      if (delta.nestedAdded.length + delta.nestedRemoved.length + delta.nestedChanged.length > 0) return false;
      const factIds = new Set(mutation.factIds ?? []);
      const factLines = new Set(mutation.factLines ?? []);
      const noteRels = new Set(mutation.noteRels ?? []);
      const factAllowed = (entry: { meta?: string; line: string }) => {
        const id = entryId(entry);
        return (id !== null && factIds.has(id)) || factLines.has(entry.line);
      };
      for (const entry of [...delta.added, ...delta.changed, ...delta.removed]) {
        if (!factAllowed(entry)) return false;
      }
      for (const note of [...delta.notesAdded, ...delta.notesChanged, ...delta.notesRemoved]) {
        if (!noteRels.has(note.rel)) return false;
      }
      return true;
    };

    const advanceOwnMutation = async (sessionID: string, mutation: MutationInfo): Promise<void> => {
      try {
        const cwd = await cwdOf(sessionID);
        const resolved = await storesFor(cwd, config);
        if (resolved.status !== "resolved") return;
        const baseline = ledger.get(sessionID);
        const baselineRevisions = baseline?.revisions;
        if (baseline === null || baselineRevisions === undefined) return;
        if (mutation.afterRevision !== mutation.beforeRevision + 1) return;
        const [mutationDir, localDir, globalDir] = await Promise.all([
          physicalStoreDir(mutation.dir),
          physicalStoreDir(resolved.stores.local.dir),
          physicalStoreDir(resolved.stores.global.dir),
        ]);
        const scope: "local" | "global" | null = mutationDir === localDir
          ? "local"
          : mutationDir === globalDir ? "global" : null;
        if (scope === null) return;
        const inputs = await readSnapshotInputs(resolved.stores, config, resolved.root);
        if (ledger.get(sessionID) !== baseline) return;
        const currentRevisions = inputs.state.revisions;
        if (currentRevisions === undefined) return;
        if (scope === "local") {
          if (!sameRevisions(baselineRevisions.local, mutation.beforeRevision) ||
              !sameRevisions(currentRevisions.local, mutation.afterRevision)) return;
          if (localDir !== globalDir && !sameRevisions(baselineRevisions.global, currentRevisions.global)) return;
          if (!sameNestedRevisions(baselineRevisions.nested, currentRevisions.nested)) return;
        } else {
          if (!sameRevisions(baselineRevisions.global, mutation.beforeRevision) ||
              !sameRevisions(currentRevisions.global, mutation.afterRevision)) return;
          if (!sameRevisions(baselineRevisions.local, currentRevisions.local)) return;
          if (!sameNestedRevisions(baselineRevisions.nested, currentRevisions.nested)) return;
        }
        const localDelta = diffStates(baseline, inputs.state);
        const currentGlobalState = globalStateFromCatalogue(inputs.global);
        const baselineGlobal = ledger.global(sessionID);
        const globalDelta = baselineGlobal === null ? null : diffStates(baselineGlobal, currentGlobalState);
        if (scope === "local") {
          if (!deltaUsesOnly(localDelta, mutation)) return;
          if (globalDelta !== null && globalDelta.count > 0) return;
        } else {
          if (localDelta.count > 0) return;
          if (globalDelta === null || !deltaUsesOnly(globalDelta, mutation)) return;
        }
        ledger.advance(sessionID, inputs.state, globalOptionsFor(inputs));
        const ackBase = acknowledged.get(sessionID) ?? ledger.snapshotAt(sessionID) ?? currentRevisions;
        acknowledged.set(sessionID, {
          local: scope === "local" ? mutation.afterRevision : ackBase.local,
          global: scope === "global" ? mutation.afterRevision : ackBase.global,
          ...(ackBase.nested === undefined ? {} : { nested: { ...ackBase.nested } }),
        });
      } catch {
        // Advisory: self-write baseline advance must never fail a tool result.
      }
    };

    /** The session's workspace, not the plugin's location: sessions can move. */
    const cwdOf = async (sessionID: string): Promise<string> => {
      const session = await ctx.session.get({ sessionID });
      return session.location.directory;
    };

    const acknowledgeResult = async (sessionID: string, cwd: string, observed: ObservedBanks | undefined): Promise<void> => {
      if (observed === undefined || Object.keys(observed).length === 0) return;
      try {
        const resolved = await storesFor(cwd, config);
        if (resolved.status !== "resolved") return;
        acknowledged.set(sessionID, await acknowledgeObserved(
          resolved.stores, config, acknowledged.get(sessionID) ?? null, ledger.snapshotAt(sessionID), observed,
        ) ?? { local: 0, global: 0, nested: {} });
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
                if (result.mutation !== undefined) await advanceOwnMutation(toolCtx.sessionID, result.mutation);
              }
              if (result.isError !== true && readClearing.has(spec.name)) {
                try {
                  const cwd = await cwdOf(toolCtx.sessionID);
                  await acknowledgeResult(toolCtx.sessionID, cwd, result.observed);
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
              const report = await migrate({ source: detection.source, target: detection.target });
              invalidateNestedScan();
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
