import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/**
 * How a project root is chosen from a target directory.
 *
 * - `repo-shared` (default): all working trees of one repository, including
 *   linked worktrees, use the main repository's working-tree root.
 * - `worktree-isolated`: a linked worktree uses its own working-tree root.
 * - `directory`: the target directory itself is the bank root.
 */
export type ProjectRootPolicy = "repo-shared" | "worktree-isolated" | "directory";

export interface ResolveProjectRootOptions {
  /** Root policy. Defaults to `repo-shared`. */
  policy?: ProjectRootPolicy;
  /**
   * True when a tool supplied the target explicitly. An explicit target that
   * is itself a Git working-tree root, lies outside Git, or already has
   * `<configDirName>/memory` stays the target; an explicit subdirectory in a
   * repository follows the selected policy.
   */
  explicit?: boolean;
  /** Workspace configuration directory, for example `.agents`. */
  configDirName?: string;
}

export type ProjectRootResolution =
  | { status: "resolved"; root: string }
  | { status: "error"; message: string };

type GitMarker =
  | { kind: "none" }
  | { kind: "directory" }
  | { kind: "file"; gitDir: string }
  | { kind: "malformed" };

type MarkerScan =
  | { status: "none" }
  | { status: "malformed"; at: string }
  | { status: "found"; at: string; marker: Exclude<GitMarker, { kind: "none" } | { kind: "malformed" }> };

const POLICIES: readonly ProjectRootPolicy[] = ["repo-shared", "worktree-isolated", "directory"];
const DEFAULT_CONFIG_DIR = ".agents";

function isMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function validPolicy(value: unknown): value is ProjectRootPolicy {
  return typeof value === "string" && (POLICIES as readonly string[]).includes(value);
}

/** Read a `.git` marker without following a broken link or guessing its shape. */
async function inspectMarker(directory: string): Promise<GitMarker> {
  const marker = join(directory, ".git");
  let info;
  try {
    info = await lstat(marker);
  } catch (error) {
    return isMissingError(error) ? { kind: "none" } : { kind: "malformed" };
  }
  if (info.isSymbolicLink()) {
    try {
      info = await stat(marker);
    } catch {
      return { kind: "malformed" };
    }
  }
  if (info.isDirectory()) return { kind: "directory" };
  if (!info.isFile()) return { kind: "malformed" };

  let text: string;
  try {
    text = await readFile(marker, "utf8");
  } catch {
    return { kind: "malformed" };
  }
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const match = /^gitdir:\s*(.*?)\s*$/.exec(lines[0] ?? "");
  if (!match || match[1] === "" || match[1].includes("\0")) return { kind: "malformed" };
  if (lines.slice(1).some((line) => line.trim() !== "")) return { kind: "malformed" };

  let gitDir: string;
  try {
    gitDir = await realpath(resolve(directory, match[1]));
    if (!(await stat(gitDir)).isDirectory()) return { kind: "malformed" };
  } catch {
    return { kind: "malformed" };
  }
  return { kind: "file", gitDir };
}

/** Walk from the canonical target to the nearest `.git` marker; stop at malformed markers. */
async function scanUpward(target: string): Promise<MarkerScan> {
  let current = target;
  while (true) {
    const marker = await inspectMarker(current);
    if (marker.kind === "none") {
      const parent = dirname(current);
      if (parent === current) return { status: "none" };
      current = parent;
      continue;
    }
    if (marker.kind === "malformed") return { status: "malformed", at: current };
    return { status: "found", at: current, marker };
  }
}

type CommonResult =
  | { status: "ok"; root: string }
  | { status: "malformed" };

/**
 * Map a `.git` file to its project root. A linked worktree has a `commondir`
 * file pointing at the main repository's `.git` directory, whose parent is the
 * main working-tree root. A submodule's git dir has no `commondir`, so its own
 * working-tree directory is its root.
 */
async function rootForGitFile(workingDir: string, gitDir: string): Promise<CommonResult> {
  const commonFile = join(gitDir, "commondir");
  let commonInfo;
  try {
    commonInfo = await stat(commonFile);
  } catch (error) {
    if (isMissingError(error)) return { status: "ok", root: workingDir };
    return { status: "malformed" };
  }
  if (!commonInfo.isFile()) return { status: "malformed" };

  let text: string;
  try {
    text = await readFile(commonFile, "utf8");
  } catch {
    return { status: "malformed" };
  }
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const common = (lines[0] ?? "").trim();
  if (common === "" || common.includes("\0") || lines.slice(1).some((line) => line.trim() !== "")) {
    return { status: "malformed" };
  }

  let commonDir: string;
  try {
    commonDir = await realpath(resolve(gitDir, common));
    if (!(await stat(commonDir)).isDirectory()) return { status: "malformed" };
  } catch {
    return { status: "malformed" };
  }
  if (basename(commonDir) !== ".git") {
    // A non-standard common directory has no reliably known working-tree root.
    // Keep the working tree isolated instead of writing into Git metadata.
    return { status: "ok", root: workingDir };
  }
  const mainRoot = dirname(commonDir);
  try {
    if (!(await stat(mainRoot)).isDirectory()) return { status: "malformed" };
  } catch {
    return { status: "malformed" };
  }
  return { status: "ok", root: mainRoot };
}

async function hasLocalMemory(target: string, configDirName: string): Promise<boolean> {
  if (configDirName === "" || configDirName.includes("\0")) return false;
  try {
    return (await stat(join(target, configDirName, "memory"))).isDirectory();
  } catch {
    return false;
  }
}

async function applyPolicy(
  target: string,
  policy: ProjectRootPolicy,
  scan: MarkerScan,
  configDirName: string,
  explicit: boolean,
): Promise<ProjectRootResolution> {
  if (policy === "directory" || scan.status === "none" || scan.status === "malformed") {
    return { status: "resolved", root: target };
  }
  if (scan.status === "found") {
    if (explicit) {
      // An explicit target that is itself a Git working-tree root stays itself.
      if (scan.at === target) return { status: "resolved", root: target };
      if (await hasLocalMemory(target, configDirName)) return { status: "resolved", root: target };
    }
    if (scan.marker.kind === "directory" || policy === "worktree-isolated") {
      return { status: "resolved", root: scan.at };
    }
    const common = await rootForGitFile(scan.at, scan.marker.gitDir);
    if (common.status === "malformed") return { status: "resolved", root: target };
    return { status: "resolved", root: common.root };
  }
  return { status: "resolved", root: target };
}

/**
 * Resolve the canonical directory that owns a project's memory bank.
 *
 * Runtime resolution performs filesystem reads only: it never runs Git, never
 * writes, and never inspects or changes an existing store. A malformed `.git`
 * marker stops the upward walk and falls back to the canonical target directory
 * instead of guessing a parent repository.
 */
export async function resolveProjectRoot(
  target: string,
  options: ResolveProjectRootOptions = {},
): Promise<ProjectRootResolution> {
  if (typeof target !== "string" || target.trim() === "") {
    return { status: "error", message: "Project root must not be blank." };
  }
  if (target.includes("\0")) {
    return { status: "error", message: "Project root must not contain NUL characters." };
  }
  const policy = options.policy ?? "repo-shared";
  if (!validPolicy(policy)) {
    return { status: "error", message: `Unknown project root policy: ${JSON.stringify(policy)}.` };
  }
  const configDirName = options.configDirName ?? DEFAULT_CONFIG_DIR;
  const explicit = options.explicit === true;

  const candidate = resolve(target);
  let canonical: string;
  try {
    canonical = await realpath(candidate);
    if (!(await stat(canonical)).isDirectory()) {
      return { status: "error", message: `Project root is not a directory: ${JSON.stringify(candidate)}.` };
    }
  } catch (error) {
    return { status: "error", message: `Cannot resolve project root ${JSON.stringify(candidate)}: ${String(error)}` };
  }

  if (policy === "directory") return { status: "resolved", root: canonical };
  const scan = await scanUpward(canonical);
  return applyPolicy(canonical, policy, scan, configDirName, explicit);
}
