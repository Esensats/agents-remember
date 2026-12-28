import { execFile } from "node:child_process";
import { mkdir, readlink, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectRootPolicy } from "../../src/project-root.ts";

const run = promisify(execFile);

/**
 * Shared conformance fixture for the project-root resolver.
 *
 * The fixture uses Git only while creating repositories, worktrees and the
 * submodule. Runtime resolution never runs Git. Adapters can reuse this
 * fixture and case table for their own parity tests.
 */
export interface ProjectRootConformancePaths {
  repo: string;
  repoSub: string;
  repoWt: string;
  repoWtSub: string;
  nestedRepo: string;
  nestedRepoSub: string;
  nestedNonGit: string;
  plain: string;
  plainSub: string;
  alias: string;
  submodule: string | null;
  submoduleSub: string | null;
  malformed: string;
  malformedSub: string;
  missingGitDir: string;
  missingGitDirSub: string;
  [key: string]: string | null;
}

export interface ProjectRootConformanceFixture {
  base: string;
  paths: ProjectRootConformancePaths;
  /** Relative symlink target read back, for tests that check the fixture itself. */
  aliasTarget: string;
}

export interface ProjectRootConformanceCase {
  id: string;
  /** Key in `fixture.paths` naming the target directory. */
  target: string;
  explicit: boolean;
  policy: ProjectRootPolicy;
  /** Key in `fixture.paths` naming the expected canonical root. */
  expected: string;
}

async function git(cwd: string, args: string[]): Promise<void> {
  await run("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Conformance",
      GIT_AUTHOR_EMAIL: "conformance@example.invalid",
      GIT_COMMITTER_NAME: "Conformance",
      GIT_COMMITTER_EMAIL: "conformance@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    timeout: 20_000,
  });
}

async function initRepo(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-q"]);
  await git(directory, ["config", "user.email", "conformance@example.invalid"]);
  await git(directory, ["config", "user.name", "Conformance"]);
  await writeFile(join(directory, "README.md"), "conformance fixture\n");
  await git(directory, ["add", "README.md"]);
  await git(directory, ["commit", "-qm", "init"]);
}

/** Write a minimal current-version versioned bank for discovery tests. */
export async function writeConformanceBank(
  workspace: string,
  facts: readonly string[] = [],
  notes: readonly string[] = [],
  dirName = ".agents",
): Promise<string> {
  const memory = join(workspace, dirName, "memory");
  await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "MEMORY.md"), facts.map((fact) => `${fact}\n`).join(""));
  await writeFile(join(memory, "remember.json"), JSON.stringify({ version: 1 }) + "\n");
  if (notes.length > 0) {
    await mkdir(join(memory, "notes"), { recursive: true });
    for (const [index, note] of notes.entries()) {
      await writeFile(join(memory, "notes", note), [
        "---",
        "description: \"Conformance note\"",
        `memory-id: "d1d1${String(index + 1).padStart(4, "0")}"`,
        "created-date: 2026-11-01T10:00Z",
        "last-modified-date: 2026-11-01T10:00Z",
        "---",
        "# note",
        "",
      ].join("\n"));
    }
  }
  return join(memory, "MEMORY.md");
}

/** Add a linked worktree using the same test-only Git setup as the fixture. */
export async function addConformanceWorktree(
  repo: string,
  path: string,
  branch: string,
): Promise<void> {
  await git(repo, ["worktree", "add", "-q", "-b", branch, path]);
}

export async function gitAvailable(): Promise<boolean> {
  try {
    await run("git", ["--version"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Build one fixture under `input` (a directory, usually a fresh temp dir):
 * a normal repository with a nested directory, an inner linked worktree, an
 * independent nested repository, a non-Git bank, a non-Git workspace with a
 * subdirectory, a symlinked alias, an optional submodule, and malformed or
 * missing `.git` markers.
 */
export async function createProjectRootConformanceFixture(
  input: string,
): Promise<ProjectRootConformanceFixture> {
  await mkdir(input, { recursive: true });
  const base = await realpath(input);

  const repo = join(base, "repo");
  const repoSub = join(repo, "src", "pkg");
  const repoWt = join(repo, "wt");
  const repoWtSub = join(repoWt, "src");
  const nestedRepo = join(repo, "repos", "nested");
  const nestedRepoSub = join(nestedRepo, "src");
  const nestedNonGit = join(repo, "tools", "bank");
  const plain = join(base, "plain");
  const plainSub = join(plain, "sub");
  const alias = join(base, "alias");
  const malformed = join(base, "malformed");
  const malformedSub = join(malformed, "src");
  const missingGitDir = join(base, "missing-gitdir");
  const missingGitDirSub = join(missingGitDir, "src");

  await initRepo(repo);
  await mkdir(repoSub, { recursive: true });

  // Create the submodule before adding a worktree inside the main repository.
  let submodule: string | null = null;
  let submoduleSub: string | null = null;
  const superRepo = join(base, "super");
  await initRepo(superRepo);
  try {
    await git(superRepo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", repo, "sub"]);
    submodule = await realpath(join(superRepo, "sub"));
    submoduleSub = join(submodule, "src");
    await mkdir(submoduleSub, { recursive: true });
  } catch {
    submodule = null;
    submoduleSub = null;
  }

  // A linked worktree inside the main repository: repository discovery from
  // the main root must skip it under repo-shared.
  await git(repo, ["worktree", "add", "-q", "-b", "conformance-wt", repoWt]);
  await mkdir(repoWtSub, { recursive: true });

  await initRepo(nestedRepo);
  await mkdir(nestedRepoSub, { recursive: true });
  await mkdir(nestedNonGit, { recursive: true });

  await mkdir(plainSub, { recursive: true });
  await symlink(repo, alias, "dir");
  const aliasTarget = await readlink(alias);

  await mkdir(malformed, { recursive: true });
  await writeFile(join(malformed, ".git"), "this is not a gitdir\n");
  await mkdir(malformedSub, { recursive: true });

  await mkdir(missingGitDir, { recursive: true });
  await writeFile(join(missingGitDir, ".git"), "gitdir: ../absent-git-directory\n");
  await mkdir(missingGitDirSub, { recursive: true });

  // Banks used by explicit-target and discovery conformance cases.
  await writeConformanceBank(repo, ["Repository fact one.", "Repository fact two."]);
  await writeConformanceBank(repoWt, ["Isolated worktree fact."]);
  await writeConformanceBank(nestedRepo, ["Nested repository fact."], ["2026-11-01-nested.md"]);
  await writeConformanceBank(nestedNonGit, ["Non-Git bank fact one.", "Non-Git bank fact two."]);

  return {
    base,
    aliasTarget,
    paths: {
      repo,
      repoSub,
      repoWt,
      repoWtSub,
      nestedRepo,
      nestedRepoSub,
      nestedNonGit,
      plain,
      plainSub,
      alias,
      submodule,
      submoduleSub,
      malformed,
      malformedSub,
      missingGitDir,
      missingGitDirSub,
    },
  };
}

const policies: readonly ProjectRootPolicy[] = ["repo-shared", "worktree-isolated", "directory"];
const cases: ProjectRootConformanceCase[] = [];

function add(
  id: string,
  target: string,
  explicit: boolean,
  policy: ProjectRootPolicy,
  expected: string,
): void {
  cases.push({ id, target, explicit, policy, expected });
}

function addAllPolicies(target: string, explicit: boolean, expected: string): void {
  for (const policy of policies) {
    add(`${target}/${explicit ? "explicit" : "session"}/${policy}`, target, explicit, policy, expected);
  }
}

// Normal repository, subdirectory and linked worktree under every policy.
addAllPolicies("repo", false, "repo");
add("repoSub/session/repo-shared", "repoSub", false, "repo-shared", "repo");
add("repoSub/session/worktree-isolated", "repoSub", false, "worktree-isolated", "repo");
add("repoSub/session/directory", "repoSub", false, "directory", "repoSub");
add("repoWt/session/repo-shared", "repoWt", false, "repo-shared", "repo");
add("repoWt/session/worktree-isolated", "repoWt", false, "worktree-isolated", "repoWt");
add("repoWt/session/directory", "repoWt", false, "directory", "repoWt");
add("repoWtSub/session/repo-shared", "repoWtSub", false, "repo-shared", "repo");
add("repoWtSub/session/worktree-isolated", "repoWtSub", false, "worktree-isolated", "repoWt");
add("repoWtSub/session/directory", "repoWtSub", false, "directory", "repoWtSub");

// Independent nested repository and ordinary non-Git directories.
addAllPolicies("nestedRepo", false, "nestedRepo");
add("nestedRepoSub/session/repo-shared", "nestedRepoSub", false, "repo-shared", "nestedRepo");
add("nestedRepoSub/session/worktree-isolated", "nestedRepoSub", false, "worktree-isolated", "nestedRepo");
add("nestedRepoSub/session/directory", "nestedRepoSub", false, "directory", "nestedRepoSub");
addAllPolicies("plain", false, "plain");
addAllPolicies("plainSub", false, "plainSub");
addAllPolicies("alias", false, "repo");

// Submodule: its .git file has no commondir, so it is its own repository root.
addAllPolicies("submodule", false, "submodule");
add("submoduleSub/session/repo-shared", "submoduleSub", false, "repo-shared", "submodule");
add("submoduleSub/session/worktree-isolated", "submoduleSub", false, "worktree-isolated", "submodule");
add("submoduleSub/session/directory", "submoduleSub", false, "directory", "submoduleSub");

// Malformed or missing .git markers fall back safely instead of guessing.
addAllPolicies("malformed", false, "malformed");
addAllPolicies("malformedSub", false, "malformedSub");
addAllPolicies("missingGitDir", false, "missingGitDir");
addAllPolicies("missingGitDirSub", false, "missingGitDirSub");

// Explicit targets: a Git working-tree root or existing bank stays the target;
// an explicit subdirectory follows the selected policy.
addAllPolicies("repo", true, "repo");
add("repoSub/explicit/repo-shared", "repoSub", true, "repo-shared", "repo");
add("repoSub/explicit/worktree-isolated", "repoSub", true, "worktree-isolated", "repo");
add("repoSub/explicit/directory", "repoSub", true, "directory", "repoSub");
addAllPolicies("repoWt", true, "repoWt");
add("repoWtSub/explicit/repo-shared", "repoWtSub", true, "repo-shared", "repo");
add("repoWtSub/explicit/worktree-isolated", "repoWtSub", true, "worktree-isolated", "repoWt");
add("repoWtSub/explicit/directory", "repoWtSub", true, "directory", "repoWtSub");
addAllPolicies("nestedRepo", true, "nestedRepo");
add("nestedRepoSub/explicit/repo-shared", "nestedRepoSub", true, "repo-shared", "nestedRepo");
add("nestedRepoSub/explicit/worktree-isolated", "nestedRepoSub", true, "worktree-isolated", "nestedRepo");
add("nestedRepoSub/explicit/directory", "nestedRepoSub", true, "directory", "nestedRepoSub");
addAllPolicies("nestedNonGit", true, "nestedNonGit");
addAllPolicies("plain", true, "plain");
addAllPolicies("plainSub", true, "plainSub");
addAllPolicies("alias", true, "repo");
addAllPolicies("submodule", true, "submodule");
add("submoduleSub/explicit/repo-shared", "submoduleSub", true, "repo-shared", "submodule");
add("submoduleSub/explicit/worktree-isolated", "submoduleSub", true, "worktree-isolated", "submodule");
add("submoduleSub/explicit/directory", "submoduleSub", true, "directory", "submoduleSub");
addAllPolicies("malformed", true, "malformed");
addAllPolicies("malformedSub", true, "malformedSub");
addAllPolicies("missingGitDir", true, "missingGitDir");
addAllPolicies("missingGitDirSub", true, "missingGitDirSub");

export const PROJECT_ROOT_CONFORMANCE_CASES: readonly ProjectRootConformanceCase[] = cases;
