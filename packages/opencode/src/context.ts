import { homedir } from "node:os";
import { join } from "node:path";
import {
  parseProjectRootPolicy,
  resolveProjectStores,
  type ProjectRootPolicy,
  type ProjectStoresResolution,
  type ResolvedProjectStores,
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
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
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
    autoInject: options.autoInject === undefined ? true : options.autoInject !== false,
    projectRootPolicy: parseProjectRootPolicy(stringOption(options, "projectRootPolicy")),
    nested: options.nested === undefined ? true : options.nested !== false,
    nestedDepth: Math.min(8, intOption(options, "nestedDepth", 2)),
    injectCharsNested: intOption(options, "injectCharsNested", 600),
    deltaChars: intOption(options, "deltaChars", 900),
    autoInit: options.autoInit === undefined ? true : options.autoInit !== false,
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
