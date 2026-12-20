import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SNAPSHOT_BUDGETS,
  parseProjectRootPolicy,
  resolveProjectStores,
  type ProjectRootPolicy,
  type ProjectStoresResolution,
  type ResolvedProjectStores,
  type SnapshotBudgets,
} from "@seangle/remember-core";

export type { ShadowedBank } from "@seangle/remember-core";
export type ResolvedStores = ResolvedProjectStores;
export type StoresResolution = ProjectStoresResolution;

/**
 * Deployment policy for the Pi adapter.
 *
 * The workspace store is shared with the DeepSeek Harness (`.agents/memory`), so
 * both harnesses read and write the same facts and notes. The global store stays
 * in Pi's home: machine-wide memory is harness-owned, not a shared file.
 */
export interface RememberConfig {
  dirName: string;
  globalDir: string;
  injectCharsGlobal: number;
  injectCharsLocal: number;
  /**
   * Optional per-section character caps. When unset, the scope cap
   * (`injectCharsGlobal` / `injectCharsLocal`) applies to facts and notes
   * separately, so one section cannot consume the other's budget.
   */
  injectCharsFactsGlobal?: number;
  injectCharsNotesGlobal?: number;
  injectCharsFactsLocal?: number;
  injectCharsNotesLocal?: number;
  /** Whole entries shown per section; defaults follow `DEFAULT_SNAPSHOT_BUDGETS`. */
  injectFactsEntriesGlobal?: number;
  injectNotesEntriesGlobal?: number;
  injectFactsEntriesLocal?: number;
  injectNotesEntriesLocal?: number;
  injectEntriesNested?: number;
  autoInject: boolean;
  /**
   * Canonical project-root policy. `repo-shared` (default) maps repository
   * subdirectories and linked worktrees to the main working-tree root.
   */
  projectRootPolicy: ProjectRootPolicy;
  /** Look for child workspaces that keep a memory bank of their own. */
  nested: boolean;
  /** Directory levels below the workspace root, defaults to 2. */
  nestedDepth: number;
  /** Budget of the nested-bank section, header included. */
  injectCharsNested: number;
  /** Budget of one `<system_reminder>` block that carries a later change. */
  deltaChars: number;
  /**
   * Create the project store on the first write instead of requiring
   * `memory_init` first. Most workspaces have no store, and a write that fails
   * there teaches the model not to try again.
   */
  autoInit: boolean;
}

function truthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function falsy(value: string | undefined): boolean {
  return value !== undefined && ["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function optionalIntEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Expand a leading `~`; core's workspace resolver does the same for `root`. */
export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RememberConfig {
  const globalDir = env.REMEMBER_GLOBAL_DIR?.trim();
  return {
    dirName: env.REMEMBER_DIR_NAME?.trim() || ".agents",
    globalDir: globalDir ? expandHome(globalDir) : join(homedir(), ".pi", "agent", "memory"),
    injectCharsGlobal: intEnv(env, "REMEMBER_INJECT_CHARS_GLOBAL", 3000),
    injectCharsLocal: intEnv(env, "REMEMBER_INJECT_CHARS_LOCAL", 3000),
    injectCharsFactsGlobal: optionalIntEnv(env, "REMEMBER_INJECT_FACTS_CHARS_GLOBAL"),
    injectCharsNotesGlobal: optionalIntEnv(env, "REMEMBER_INJECT_NOTES_CHARS_GLOBAL"),
    injectCharsFactsLocal: optionalIntEnv(env, "REMEMBER_INJECT_FACTS_CHARS_LOCAL"),
    injectCharsNotesLocal: optionalIntEnv(env, "REMEMBER_INJECT_NOTES_CHARS_LOCAL"),
    injectFactsEntriesGlobal: optionalIntEnv(env, "REMEMBER_INJECT_FACTS_ENTRIES_GLOBAL"),
    injectNotesEntriesGlobal: optionalIntEnv(env, "REMEMBER_INJECT_NOTES_ENTRIES_GLOBAL"),
    injectFactsEntriesLocal: optionalIntEnv(env, "REMEMBER_INJECT_FACTS_ENTRIES_LOCAL"),
    injectNotesEntriesLocal: optionalIntEnv(env, "REMEMBER_INJECT_NOTES_ENTRIES_LOCAL"),
    injectEntriesNested: optionalIntEnv(env, "REMEMBER_INJECT_ENTRIES_NESTED"),
    autoInject: env.REMEMBER_AUTO_INJECT === undefined ? true : truthy(env.REMEMBER_AUTO_INJECT),
    projectRootPolicy: parseProjectRootPolicy(env.REMEMBER_PROJECT_ROOT_POLICY?.trim() || undefined),
    nested: !falsy(env.REMEMBER_NESTED),
    nestedDepth: Math.min(8, intEnv(env, "REMEMBER_NESTED_DEPTH", 2)),
    injectCharsNested: intEnv(env, "REMEMBER_INJECT_CHARS_NESTED", 600),
    deltaChars: intEnv(env, "REMEMBER_DELTA_CHARS", 900),
    autoInit: !falsy(env.REMEMBER_AUTO_INIT),
  };
}

function positive(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return Number.isFinite(floored) && floored > 0 ? floored : fallback;
}

/** Map adapter config onto core's independent per-section snapshot budgets. */
export function snapshotBudgets(config: RememberConfig): SnapshotBudgets {
  const defaults = DEFAULT_SNAPSHOT_BUDGETS;
  const globalCap = positive(config.injectCharsGlobal, 3000);
  const localCap = positive(config.injectCharsLocal, 3000);
  const nestedCap = positive(config.injectCharsNested, 600);
  return {
    global: {
      facts: {
        maxChars: positive(config.injectCharsFactsGlobal, globalCap),
        maxEntries: positive(config.injectFactsEntriesGlobal, defaults.global.facts.maxEntries),
      },
      notes: {
        maxChars: positive(config.injectCharsNotesGlobal, globalCap),
        maxEntries: positive(config.injectNotesEntriesGlobal, defaults.global.notes.maxEntries),
      },
    },
    local: {
      facts: {
        maxChars: positive(config.injectCharsFactsLocal, localCap),
        maxEntries: positive(config.injectFactsEntriesLocal, defaults.local.facts.maxEntries),
      },
      notes: {
        maxChars: positive(config.injectCharsNotesLocal, localCap),
        maxEntries: positive(config.injectNotesEntriesLocal, defaults.local.notes.maxEntries),
      },
    },
    nested: {
      maxChars: nestedCap,
      maxEntries: positive(config.injectEntriesNested, defaults.nested.maxEntries),
    },
  };
}

/** Resolve project stores with the shared policy; nothing is created or changed. */
export async function storesFor(
  cwd: string,
  config: RememberConfig,
  options: { root?: string } = {},
): Promise<StoresResolution> {
  const policy = parseProjectRootPolicy(config.projectRootPolicy);
  return resolveProjectStores(cwd, config.globalDir, config.dirName, {
    policy,
    ...(options.root !== undefined ? { root: options.root, explicit: true } : {}),
  });
}

/** Default legacy source for a workspace: pi-remember's own layout. */
export function legacySource(cwd: string): string {
  return join(cwd, ".pi", "memory");
}
