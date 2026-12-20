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
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";

/** Snapshot source tag, used to find our own message when reconciling a resume. */
export const SNAPSHOT_KIND = "remember";

export type { ShadowedBank } from "@seangle/remember-core";
export type ResolvedStores = ResolvedProjectStores;
export type StoresResolution = ProjectStoresResolution;

export interface RememberConfig {
  dirName: string;
  globalDir: string;
  injectCharsGlobal: number;
  injectCharsLocal: number;
  /** Optional per-section character caps; unset or non-positive falls back to the scope cap. */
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
  projectRootPolicy?: ProjectRootPolicy;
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

/** Expand `~` without importing the host's shell helpers. */
function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

/** The global store lives beside the harness home unless the profile overrides it. */
export function globalDirectory(config: RememberConfig): string {
  return config.globalDir.trim() ? expandHome(config.globalDir.trim()) : join(resolveDshHome(), "memory");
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

/** Validate and return the configured policy (default `repo-shared`). */
export function projectRootPolicyOf(config: RememberConfig): ProjectRootPolicy {
  return parseProjectRootPolicy(config.projectRootPolicy, "repo-shared");
}

/** Resolve project stores with the shared policy; nothing is created or changed. */
export async function storesFor(
  cwd: string,
  config: RememberConfig,
  options: { root?: string } = {},
): Promise<StoresResolution> {
  return resolveProjectStores(cwd, globalDirectory(config), config.dirName, {
    policy: projectRootPolicyOf(config),
    ...(options.root !== undefined ? { root: options.root, explicit: true } : {}),
  });
}
