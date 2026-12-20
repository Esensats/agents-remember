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
 * Deployment policy for the OpenCode adapter.
 *
 * The workspace store is shared with the other harnesses (`.agents/memory`), so
 * knowledge learned in one is visible in the others. The global store stays
 * harness-owned under OpenCode's data directory, like Pi's `~/.pi/agent/memory`.
 */
export interface RememberConfig {
  dirName: string;
  globalDir: string;
  injectCharsGlobal: number;
  injectCharsLocal: number;
  /** Optional per-section character caps; unset falls back to the scope cap. */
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
  /** Directory levels below the session workspace, defaults to 2. */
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

/** OpenCode's per-user data directory; XDG overrides follow the host's own rule. */
export function dataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg && xdg.startsWith("/") ? xdg : join(homedir(), ".local", "share");
  return join(base, "opencode");
}

/** Expand a leading `~`; core's workspace resolver does the same for `root`. */
export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

function stringOption(options: Record<string, unknown>, name: string): string | undefined {
  const value = options[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function intOption(options: Record<string, unknown>, name: string, fallback: number): number {
  const value = options[name];
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return Number.isFinite(floored) && floored > 0 ? floored : fallback;
}

function optionalIntOption(options: Record<string, unknown>, name: string): number | undefined {
  const value = options[name];
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return Number.isFinite(floored) && floored > 0 ? floored : undefined;
}

/**
 * Read plugin options from `opencode.json(c)`. A blank `globalDir` keeps the
 * default, so an omitted option and an empty one behave the same.
 */
export function loadConfig(options: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = process.env): RememberConfig {
  const globalDir = stringOption(options, "globalDir");
  return {
    dirName: stringOption(options, "dirName") ?? ".agents",
    globalDir: globalDir ? expandHome(globalDir) : join(dataDirectory(env), "memory"),
    injectCharsGlobal: intOption(options, "injectCharsGlobal", 3000),
    injectCharsLocal: intOption(options, "injectCharsLocal", 3000),
    injectCharsFactsGlobal: optionalIntOption(options, "injectCharsFactsGlobal"),
    injectCharsNotesGlobal: optionalIntOption(options, "injectCharsNotesGlobal"),
    injectCharsFactsLocal: optionalIntOption(options, "injectCharsFactsLocal"),
    injectCharsNotesLocal: optionalIntOption(options, "injectCharsNotesLocal"),
    injectFactsEntriesGlobal: optionalIntOption(options, "injectFactsEntriesGlobal"),
    injectNotesEntriesGlobal: optionalIntOption(options, "injectNotesEntriesGlobal"),
    injectFactsEntriesLocal: optionalIntOption(options, "injectFactsEntriesLocal"),
    injectNotesEntriesLocal: optionalIntOption(options, "injectNotesEntriesLocal"),
    injectEntriesNested: optionalIntOption(options, "injectEntriesNested"),
    autoInject: options.autoInject === undefined ? true : options.autoInject !== false,
    projectRootPolicy: parseProjectRootPolicy(stringOption(options, "projectRootPolicy")),
    nested: options.nested === undefined ? true : options.nested !== false,
    nestedDepth: Math.min(8, intOption(options, "nestedDepth", 2)),
    injectCharsNested: intOption(options, "injectCharsNested", 600),
    deltaChars: intOption(options, "deltaChars", 900),
    autoInit: options.autoInit === undefined ? true : options.autoInit !== false,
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
