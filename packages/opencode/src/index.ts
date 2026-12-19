import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Context } from "@opencode/plugin";
import { EMPTY_SNAPSHOT_TEXT, SnapshotLedger, ensureStoreVersion, readStoreVersion } from "@seangle/remember-core";
import { migrate } from "@seangle/remember-migrators";
import { loadConfig, storesFor, type RememberConfig } from "./context.ts";
import {
  detectForWorkspace,
  formatReport,
  readSnapshotInputs,
  renderSnapshot,
  statusText,
  toolSpecs,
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

    /** The session's workspace, not the plugin's location: sessions can move. */
    const cwdOf = async (sessionID: string): Promise<string> => {
      const session = await ctx.session.get({ sessionID });
      return session.location.directory;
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
              return reply(formatReport(report));
            } catch (error) {
              return reply(`Migration refused: ${(error as Error).message}`);
            }
          }
          return reply(await statusText(resolved, config));
        },
      });
    });

    const ledger = new SnapshotLedger({ maxChars: config.deltaChars, maxSessions: 16 });
    /** Reminders already handed to a session, so a change is delivered once. */
    const delivered = new Map<string, string>();
    /** The cwd each session had when its snapshot was frozen. */
    const frozenAt = new Map<string, string>();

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
          frozenAt.set(event.sessionID, resolved.root);
        }

        const live = renderSnapshot(inputs, config, basename(resolved.root)).text;
        let frozen = ledger.text(event.sessionID);
        if (frozen === null) {
          // Freeze only real content: an empty store leaves nothing at the head
          // to protect, and its first real snapshot may appear without waste.
          if (live !== "") {
            ledger.freeze(event.sessionID, inputs.state, live, inputs.globalText);
            frozen = live;
          }
        } else {
          const reminder = ledger.delta(event.sessionID, inputs.state, { globalText: inputs.globalText });
          if (reminder !== "" && reminder !== delivered.get(event.sessionID)) {
            // Durable and appended: the transcript itself keeps the change, so
            // the baseline advances and the next block holds only what is new.
            await ctx.session.synthetic({ sessionID: event.sessionID, text: reminder });
            delivered.set(event.sessionID, reminder);
            ledger.freeze(event.sessionID, inputs.state, frozen, inputs.globalText);
          }
        }

        const notice = await migrationNotice(event.sessionID, cwd, config);
        // A workspace with no store at all still needs a cue: otherwise the only
        // sign that memory exists is a tool schema, and a fresh workspace is
        // exactly where a first fact would be worth writing. An unreadable
        // store is not empty, so it never gets this line.
        const storeAbsent = !existsSync(stores.local.memoryFile);
        const frozenOrCue = frozen ?? (live === "" && storeAbsent ? EMPTY_SNAPSHOT_TEXT : "");
        const text = [notice, frozenOrCue].filter((part) => part.trim().length > 0).join("\n\n");
        if (!text) return;
        event.system.push({ type: "text", text });
      } catch {
        // Memory is background knowledge; a failed read must not fail a model call.
      }
    });
  },
};
