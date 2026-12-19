import { strict as assert } from "node:assert";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import {
  parseProjectRootPolicy,
  projectRootPolicyError,
  resolveProjectRoot,
  type ProjectRootPolicy,
} from "../src/project-root.ts";
import { resolveStores } from "../src/store.ts";
import { resolveProjectStores, shadowWarnings, workspaceRootOf } from "../src/workspace.ts";
import {
  createProjectRootConformanceFixture,
  gitAvailable,
  PROJECT_ROOT_CONFORMANCE_CASES,
  writeConformanceBank,
} from "./fixtures/project-root-conformance.ts";

async function tempBase(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "remember-project-root-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function conformanceFixture(t: TestContext) {
  if (!(await gitAvailable())) {
    t.skip("git is not available for conformance fixture setup");
    return null;
  }
  const base = await tempBase(t);
  return createProjectRootConformanceFixture(base);
}

async function assertAbsent(path: string) {
  await assert.rejects(lstat(path), { code: "ENOENT" });
}

test("project root: shared conformance cases resolve one store target per case", async (t) => {
  const fixture = await conformanceFixture(t);
  if (!fixture) return;
  const globalDir = join(fixture.base, "global-store");
  const { paths } = fixture;
  const active = PROJECT_ROOT_CONFORMANCE_CASES.filter((row) =>
    paths[row.target] !== null && paths[row.expected] !== null);
  assert.ok(active.length >= 50, "conformance table exercises both policies and explicit targets");

  for (const row of active) {
    const target = paths[row.target]!;
    const expected = paths[row.expected]!;
    const resolved = await resolveProjectRoot(target, {
      policy: row.policy,
      explicit: row.explicit,
      configDirName: ".agents",
    });
    assert.equal(resolved.status, "resolved", row.id);
    if (resolved.status !== "resolved") continue;
    assert.equal(resolved.root, expected, `${row.id}: root`);
    const again = await resolveProjectRoot(target, {
      policy: row.policy,
      explicit: row.explicit,
      configDirName: ".agents",
    });
    assert.deepEqual(again, resolved, `${row.id}: deterministic`);

    const stores = await resolveProjectStores(target, globalDir, ".agents", {
      policy: row.policy,
      explicit: row.explicit,
    });
    assert.equal(stores.status, "resolved", row.id);
    if (stores.status !== "resolved") continue;
    assert.equal(stores.root, expected, `${row.id}: stores root`);
    assert.equal(stores.stores.local.dir, join(expected, ".agents", "memory"), `${row.id}: one local target`);
    assert.equal(workspaceRootOf(stores.stores.local), expected, `${row.id}: attached canonical root`);
    assert.deepEqual(stores.stores.global, resolveStores(fixture.base, globalDir, ".agents").global,
      `${row.id}: global path is independent`);
  }
});

test("project root: explicit roots work from a parent cwd and from repo/sub", async (t) => {
  const fixture = await conformanceFixture(t);
  if (!fixture) return;
  const globalDir = join(fixture.base, "global-store");
  const { paths, base } = fixture;
  const policies: readonly ProjectRootPolicy[] = ["repo-shared", "worktree-isolated"];

  for (const policy of policies) {
    // Explicit repository root from the non-Git parent directory.
    const fromParent = await resolveProjectStores(base, globalDir, ".agents", {
      policy,
      root: relative(base, paths.repo!),
    });
    assert.equal(fromParent.status, "resolved");
    if (fromParent.status === "resolved") {
      assert.equal(fromParent.root, paths.repo);
      assert.equal(workspaceRootOf(fromParent.stores.local), paths.repo);
    }

    // Explicit repository subdirectory from the parent still lands on the repo bank.
    const explicitSub = await resolveProjectStores(base, globalDir, ".agents", {
      policy,
      root: relative(base, paths.repoSub!),
    });
    assert.equal(explicitSub.status, "resolved");
    if (explicitSub.status === "resolved") {
      assert.equal(explicitSub.root, paths.repo);
      assert.equal(explicitSub.stores.local.dir, join(paths.repo!, ".agents", "memory"));
    }

    // Relative explicit target from inside the repository root.
    const fromRepo = await resolveProjectStores(paths.repo!, globalDir, ".agents", {
      policy,
      root: "src/pkg",
    });
    assert.equal(fromRepo.status, "resolved");
    if (fromRepo.status === "resolved") assert.equal(fromRepo.root, paths.repo);

    // A nested bank path supplied from the parent stays that exact bank.
    const nestedBank = await resolveProjectStores(paths.repo!, globalDir, ".agents", {
      policy,
      root: "tools/bank",
    });
    assert.equal(nestedBank.status, "resolved");
    if (nestedBank.status === "resolved") {
      assert.equal(nestedBank.root, paths.nestedNonGit);
      assert.equal(workspaceRootOf(nestedBank.stores.local), paths.nestedNonGit);
    }
  }

  // Explicit linked worktree subdirectory follows the selected policy.
  const wtRepoShared = await resolveProjectStores(paths.repo!, globalDir, ".agents", {
    policy: "repo-shared",
    root: "wt/src",
  });
  assert.equal(wtRepoShared.status, "resolved");
  if (wtRepoShared.status === "resolved") assert.equal(wtRepoShared.root, paths.repo);
  const wtIsolated = await resolveProjectStores(paths.repo!, globalDir, ".agents", {
    policy: "worktree-isolated",
    root: "wt/src",
  });
  assert.equal(wtIsolated.status, "resolved");
  if (wtIsolated.status === "resolved") assert.equal(wtIsolated.root, paths.repoWt);
});

test("project root: global path and existing store bytes are unaffected; resolution writes nothing", async (t) => {
  const fixture = await conformanceFixture(t);
  if (!fixture) return;
  const { paths, base } = fixture;
  const globalDir = join(base, "never-created-global");
  const expectedGlobal = resolveStores(base, globalDir, ".agents").global;

  // Put distinct bytes into existing stores and read them back after resolution.
  const repoMemory = join(paths.repo!, ".agents", "memory", "MEMORY.md");
  const wtMemory = join(paths.repoWt!, ".agents", "memory", "MEMORY.md");
  const nestedMemory = join(paths.nestedRepo!, ".agents", "memory", "MEMORY.md");
  const bankMemory = join(paths.nestedNonGit!, ".agents", "memory", "MEMORY.md");
  const sentinels = new Map<string, Buffer>([
    [repoMemory, Buffer.from("\uFEFFexisting repo bytes\r\n\0", "utf8")],
    [wtMemory, Buffer.from("worktree bytes stay\r\n", "utf8")],
    [nestedMemory, Buffer.from("nested repo bytes stay\n", "utf8")],
    [bankMemory, Buffer.from("non-Git bank bytes stay\n", "utf8")],
  ]);
  for (const [file, bytes] of sentinels) await writeFile(file, bytes);

  const absent = [
    join(paths.repoSub!, ".agents"),
    join(paths.plain!, ".agents"),
    join(paths.nestedRepoSub!, ".agents"),
    join(paths.malformed!, ".agents"),
    join(paths.missingGitDirSub!, ".agents"),
    globalDir,
  ];
  for (const path of absent) await assertAbsent(path);

  const active = PROJECT_ROOT_CONFORMANCE_CASES.filter((row) =>
    paths[row.target] !== null && paths[row.expected] !== null);
  for (const row of active) {
    const stores = await resolveProjectStores(paths[row.target]!, globalDir, ".agents", {
      policy: row.policy,
      explicit: row.explicit,
    });
    assert.equal(stores.status, "resolved", row.id);
    if (stores.status === "resolved") {
      assert.deepEqual(stores.stores.global, expectedGlobal, `${row.id}: global store unchanged`);
      assert.equal(stores.stores.global.dir, globalDir);
    }
  }

  for (const [file, bytes] of sentinels) {
    assert.deepEqual(await readFile(file), bytes, `existing store bytes stay exact: ${file}`);
  }
  for (const path of absent) await assertAbsent(path);
});

test("project root: malformed marker never climbs into an enclosing repository", async (t) => {
  const base = await tempBase(t);
  await mkdir(join(base, ".git"), { recursive: true });
  const child = join(base, "child");
  await mkdir(child);
  await writeFile(join(child, ".git"), "malformed marker\n");
  const sub = join(child, "src");
  await mkdir(sub);
  for (const policy of ["repo-shared", "worktree-isolated", "directory"] as const) {
    const atChild = await resolveProjectRoot(child, { policy });
    assert.equal(atChild.status, "resolved");
    if (atChild.status === "resolved") assert.equal(atChild.root, child, `${policy}: child fallback`);
    const atSub = await resolveProjectRoot(sub, { policy });
    assert.equal(atSub.status, "resolved");
    if (atSub.status === "resolved") assert.equal(atSub.root, sub, `${policy}: subdirectory fallback`);
  }
});

test("project root: explicit existing bank uses the configured config directory name", async (t) => {
  const base = await tempBase(t);
  await mkdir(join(base, ".git"), { recursive: true });
  const nested = join(base, "nested");
  await mkdir(join(nested, ".custom", "memory"), { recursive: true });
  const custom = await resolveProjectRoot(nested, {
    explicit: true,
    configDirName: ".custom",
  });
  assert.equal(custom.status, "resolved");
  if (custom.status === "resolved") assert.equal(custom.root, nested);
  const defaultName = await resolveProjectRoot(nested, { explicit: true });
  assert.equal(defaultName.status, "resolved");
  if (defaultName.status === "resolved") assert.equal(defaultName.root, base);
});

test("project root: missing, file, dangling and invalid targets fail without creation", async (t) => {
  const base = await tempBase(t);
  const missing = join(base, "missing", "nested");
  const file = join(base, "file");
  const dangling = join(base, "dangling");
  await writeFile(file, "original bytes\r\n");
  await symlink(missing, dangling, "dir");
  for (const target of [missing, file, join(file, "child"), dangling]) {
    const result = await resolveProjectRoot(target);
    assert.equal(result.status, "error");
    if (result.status === "error") assert.match(result.message, /directory|resolve/i);
  }
  for (const target of ["", " ", "\t\n", "bad\0root"]) {
    const result = await resolveProjectRoot(target);
    assert.equal(result.status, "error");
    if (result.status === "error") assert.match(result.message, /blank|NUL/i);
  }
  const badPolicy = await resolveProjectRoot(base, { policy: "unknown" as ProjectRootPolicy });
  assert.equal(badPolicy.status, "error");
  if (badPolicy.status === "error") assert.match(badPolicy.message, /policy/i);
  assert.equal(await readFile(file, "utf8"), "original bytes\r\n");
  await assertAbsent(join(base, "missing"));
});

test("project root: symlinked workspace resolves to the canonical repository root", async (t) => {
  const base = await tempBase(t);
  await mkdir(join(base, "repo", ".git"), { recursive: true });
  await mkdir(join(base, "repo", "sub"), { recursive: true });
  const alias = join(base, "alias");
  await symlink(join(base, "repo"), alias, "dir");
  const globalDir = join(base, "global");
  const resolved = await resolveProjectStores(alias, globalDir, ".agents", { root: join(alias, "sub") });
  assert.equal(resolved.status, "resolved");
  const session = await resolveProjectStores(alias, globalDir, ".agents");
  assert.equal(session.status, "resolved");
  if (resolved.status === "resolved" && session.status === "resolved") {
    const canonicalRepo = await realpath(join(base, "repo"));
    assert.equal(resolved.root, canonicalRepo);
    assert.equal(resolved.stores.local.dir, join(canonicalRepo, ".agents", "memory"));
    assert.equal(workspaceRootOf(resolved.stores.local), canonicalRepo);
    assert.equal(session.root, canonicalRepo);
    assert.deepEqual(session.stores, resolved.stores);
    assert.equal(resolved.explicit, true);
    assert.equal(session.explicit, false);
    assert.equal(resolved.target, join(canonicalRepo, "sub"));
    assert.equal(session.target, canonicalRepo);
  }
});

test("project root: shared policy validation reports unknown values clearly", () => {
  assert.equal(parseProjectRootPolicy(undefined), "repo-shared");
  assert.equal(parseProjectRootPolicy(null), "repo-shared");
  assert.equal(parseProjectRootPolicy("worktree-isolated"), "worktree-isolated");
  assert.equal(projectRootPolicyError("directory"), null);
  const message = projectRootPolicyError("bogus");
  assert.ok(message);
  assert.match(message!, /Unknown project root policy: "bogus"/);
  assert.match(message!, /repo-shared, worktree-isolated, directory/);
  assert.throws(() => parseProjectRootPolicy("bogus"), /Unknown project root policy/);
  assert.throws(() => parseProjectRootPolicy(""), /Unknown project root policy/);
  assert.throws(() => parseProjectRootPolicy(42), /Unknown project root policy/);
});

test("project root: repo-shared shadows report worktree and subdirectory banks accurately without writes", async (t) => {
  const fixture = await conformanceFixture(t);
  if (!fixture) return;
  const { paths, base } = fixture;
  const globalDir = join(base, "global-unused");
  const wtDir = join(paths.repoWt!, ".agents", "memory");
  const wtBefore = await readFile(join(wtDir, "MEMORY.md"));

  const wt = await resolveProjectStores(paths.repoWt!, globalDir, ".agents", { policy: "repo-shared" });
  assert.equal(wt.status, "resolved");
  if (wt.status !== "resolved") return;
  assert.equal(wt.root, paths.repo);
  assert.deepEqual(wt.shadows, [{ root: paths.repoWt, dir: wtDir, kind: "worktree" }]);
  const wtWarning = shadowWarnings(wt.shadows, wt.stores.local.dir).join("\n");
  assert.match(wtWarning, new RegExp(`linked-worktree memory bank at ${wtDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(wtWarning, /canonical project bank is .*repo\/\.agents\/memory/);
  assert.match(wtWarning, /worktree-isolated project-root policy/);
  assert.match(wtWarning, /back up both stores/);
  assert.match(wtWarning, /memory_migrate only converts legacy \.pi\/memory with pi-remember\.json and refuses an initialized target/);
  assert.deepEqual(await readFile(join(wtDir, "MEMORY.md")), wtBefore);

  // A plain subdirectory bank is classified separately and is not kept by worktree-isolated.
  const subDir = join(paths.repoSub!, ".agents", "memory");
  await writeConformanceBank(paths.repoSub!, ["Subdirectory bank fact."]);
  const subBefore = await readFile(join(subDir, "MEMORY.md"));
  const sub = await resolveProjectStores(paths.repoSub!, globalDir, ".agents", { policy: "repo-shared" });
  assert.equal(sub.status, "resolved");
  if (sub.status !== "resolved") return;
  assert.equal(sub.root, paths.repo);
  assert.deepEqual(sub.shadows, [{ root: paths.repoSub, dir: subDir, kind: "subdirectory" }]);
  const subWarning = shadowWarnings(sub.shadows, sub.stores.local.dir).join("\n");
  assert.match(subWarning, /subdirectory memory bank/);
  assert.match(subWarning, /worktree-isolated does not keep subdirectory banks/);
  assert.match(subWarning, /directory project-root policy/);
  assert.match(subWarning, new RegExp(`pass ${paths.repoSub!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} as an explicit root`));
  assert.match(subWarning, /refuses an initialized target/);
  assert.deepEqual(await readFile(join(subDir, "MEMORY.md")), subBefore);
  await assertAbsent(globalDir);
});
