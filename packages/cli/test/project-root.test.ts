import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createProjectRootConformanceFixture,
  gitAvailable,
  writeConformanceBank,
} from "../../core/test/fixtures/project-root-conformance.ts";
import { createContext, loadListing, snapshotFor, summarize } from "../src/model.ts";
import { writeStore } from "./fixtures.ts";

async function conformance(t: TestContext) {
  if (!(await gitAvailable())) {
    t.skip("git is not available for conformance fixture setup");
    return null;
  }
  const temp = await mkdtemp(join(tmpdir(), "remember-cli-root-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const fixtureRoot = await createProjectRootConformanceFixture(temp);
  const paths = fixtureRoot.paths;
  const base = fixtureRoot.base;
  const home = join(base, "home");
  await writeStore(join(home, ".pi", "agent", "memory"), {
    index: "<!-- 2026-10-19T01:16:00.343Z [60e142d9] -->\nGlobal fact about the machine.\n",
    notes: [],
  });
  const env = { XDG_DATA_HOME: join(home, "xdg"), DSH_HOME: join(home, "dsh") };
  return { base, paths, home, env, globalDir: join(home, ".pi", "agent", "memory") };
}

test("repo-shared maps repo, subdirectory and linked worktree; advertises absolute nested roots", async (t) => {
  const setup = await conformance(t);
  if (!setup) return;
  const { base, paths, home, env, globalDir } = setup;
  const repoMemory = join(paths.repo!, ".agents", "memory");
  const wtMemory = join(paths.repoWt!, ".agents", "memory");
  const wtBefore = await readFile(join(wtMemory, "MEMORY.md"));

  const sub = await createContext(paths.repoSub!, { dirName: ".agents" }, env, home);
  assert.equal(sub.root, paths.repo);
  assert.equal(sub.local.dir, repoMemory);
  assert.equal(sub.globalLabel, "pi");
  assert.equal(sub.global?.dir, globalDir);
  const subSummary = await summarize(sub, false);
  assert.equal(subSummary.workspace, paths.repo);
  assert.equal(subSummary.local.facts, 2);
  const subListing = await loadListing(sub, "local");
  assert.ok(subListing.facts.some((fact) => fact.line.includes("Repository fact one")));
  assert.ok(!subListing.facts.some((fact) => fact.line.includes("Isolated worktree fact")));

  // Session inside the linked worktree maps canonical and warns with both paths.
  const wt = await createContext(paths.repoWt!, { dirName: ".agents" }, env, home);
  assert.equal(wt.root, paths.repo);
  assert.equal(wt.local.dir, repoMemory);
  const wtSummary = await summarize(wt, false);
  assert.equal(wtSummary.workspace, paths.repo);
  assert.ok(wtSummary.warnings.some((warning) =>
    /ignored by the repo-shared policy/.test(warning) && warning.includes(wtMemory) && warning.includes(repoMemory)),
    wtSummary.warnings.join("\n"));
  assert.deepEqual(await readFile(join(wtMemory, "MEMORY.md")), wtBefore);
  const wtSnapshot = await snapshotFor(wt, wt.global, "pi", false);
  assert.ok(wtSnapshot.warnings.some((warning) => warning.includes(wtMemory) && warning.includes(repoMemory)));

  // Snapshot from the subdirectory advertises absolute canonical roots and skips the mapped worktree.
  const snapshot = await snapshotFor(sub, sub.global, "pi", false);
  assert.match(snapshot.text, /## Nested workspace memory/);
  assert.ok(snapshot.text.includes(`repos/nested (${paths.nestedRepo})`), snapshot.text);
  assert.ok(snapshot.text.includes(`tools/bank (${paths.nestedNonGit})`), snapshot.text);
  assert.doesNotMatch(snapshot.text, /\bwt \(/);

  // Advertised and explicit roots from parent, repo and repo/sub reach the exact banks.
  const nestedFromSub = await createContext(
    paths.repoSub!,
    { dirName: ".agents", root: paths.nestedRepo! },
    env, home,
  );
  assert.equal(nestedFromSub.root, paths.nestedRepo);
  assert.equal(nestedFromSub.local.dir, join(paths.nestedRepo!, ".agents", "memory"));
  const nestedListing = await loadListing(nestedFromSub, "local");
  assert.ok(nestedListing.facts.some((fact) => fact.line.includes("Nested repository fact")));

  const nonGitFromSub = await createContext(
    paths.repoSub!,
    { dirName: ".agents", root: "../../tools/bank" },
    env, home,
  );
  assert.equal(nonGitFromSub.root, paths.nestedNonGit);
  assert.match(await readFile(join(nonGitFromSub.local.dir, "MEMORY.md"), "utf8"), /Non-Git bank fact one/);

  const nonGitFromParent = await createContext(
    base,
    { dirName: ".agents", root: relative(base, paths.nestedNonGit!) },
    env, home,
  );
  assert.equal(nonGitFromParent.root, paths.nestedNonGit);
  const nonGitFromRepo = await createContext(
    paths.repo!,
    { dirName: ".agents", root: "tools/bank" },
    env, home,
  );
  assert.equal(nonGitFromRepo.root, paths.nestedNonGit);
  const nestedFromRepoSub = await createContext(
    paths.repoSub!,
    { dirName: ".agents", root: "../../repos/nested" },
    env, home,
  );
  assert.equal(nestedFromRepoSub.root, paths.nestedRepo);

  // Explicit worktree root stays that worktree; explicit repo subdirectory follows policy.
  const wtExplicit = await createContext(
    paths.repo!,
    { dirName: ".agents", root: paths.repoWt! },
    env, home,
  );
  assert.equal(wtExplicit.root, paths.repoWt);
  assert.match(await readFile(join(wtExplicit.local.dir, "MEMORY.md"), "utf8"), /Isolated worktree fact/);
  const subExplicitFromParent = await createContext(
    base,
    { dirName: ".agents", root: relative(base, paths.repoSub!) },
    env, home,
  );
  assert.equal(subExplicitFromParent.root, paths.repo);

  // Global store location stays independent of project-root resolution.
  for (const ctx of [sub, wt, nestedFromSub]) assert.equal(ctx.global?.dir, globalDir);
});

test("policy switch keeps a linked worktree isolated and directory uses the target", async (t) => {
  const setup = await conformance(t);
  if (!setup) return;
  const { paths, home, env } = setup;

  const isolated = await createContext(
    paths.repoWt!,
    { dirName: ".agents", projectRootPolicy: "worktree-isolated" },
    env, home,
  );
  assert.equal(isolated.root, paths.repoWt);
  assert.equal(isolated.local.dir, join(paths.repoWt!, ".agents", "memory"));
  const isolatedListing = await loadListing(isolated, "local");
  assert.ok(isolatedListing.facts.some((fact) => fact.line.includes("Isolated worktree fact")));
  assert.equal((await summarize(isolated, false)).warnings.length, 0);

  const repoIsolated = await createContext(
    paths.repo!,
    { dirName: ".agents", projectRootPolicy: "worktree-isolated" },
    env, home,
  );
  const isolatedSnapshot = await snapshotFor(repoIsolated, repoIsolated.global, "pi", false);
  assert.ok(isolatedSnapshot.text.includes(`wt (${paths.repoWt})`), isolatedSnapshot.text);

  const directory = await createContext(
    paths.repoSub!,
    { dirName: ".agents", projectRootPolicy: "directory" },
    env, home,
  );
  assert.equal(directory.root, paths.repoSub);
  assert.equal(directory.local.dir, join(paths.repoSub!, ".agents", "memory"));
});

test("existing banks remain byte-identical and resolution creates nothing", async (t) => {
  const setup = await conformance(t);
  if (!setup) return;
  const { paths, home, env } = setup;
  const files = [
    join(paths.repo!, ".agents", "memory", "MEMORY.md"),
    join(paths.repoWt!, ".agents", "memory", "MEMORY.md"),
    join(paths.nestedRepo!, ".agents", "memory", "MEMORY.md"),
    join(paths.nestedNonGit!, ".agents", "memory", "MEMORY.md"),
  ];
  const before = await Promise.all(files.map((file) => readFile(file)));
  const wt = await createContext(paths.repoWt!, { dirName: ".agents" }, env, home);
  await summarize(wt, false);
  await loadListing(wt, "local");
  await snapshotFor(wt, wt.global, "pi", false);
  for (let index = 0; index < files.length; index++) {
    assert.deepEqual(await readFile(files[index]), before[index], `${files[index]} stays byte-identical`);
  }
  assert.equal(existsSync(join(paths.repoSub!, ".agents")), false);
  assert.equal(existsSync(join(paths.plain!, ".agents")), false);

  // With no canonical bank yet, the ignored bank is reported and nothing is created.
  await rm(join(paths.repo!, ".agents"), { recursive: true, force: true });
  const wtNoCanonical = await createContext(paths.repoWt!, { dirName: ".agents" }, env, home);
  const summary = await summarize(wtNoCanonical, false);
  const canonicalDir = join(paths.repo!, ".agents", "memory");
  const ignoredDir = join(paths.repoWt!, ".agents", "memory");
  assert.ok(summary.warnings.some((warning) =>
    warning.includes(canonicalDir) && warning.includes(ignoredDir)),
    summary.warnings.join("\n"));
  assert.ok(!existsSync(join(paths.repo!, ".agents")), "summary does not create the canonical bank");
  assert.deepEqual(await readFile(join(ignoredDir, "MEMORY.md")), before[1]);
});

test("explicit worktree and existing subdirectory roots keep their own nested scan", async (t) => {
  const setup = await conformance(t);
  if (!setup) return;
  const { paths, home, env } = setup;
  await writeConformanceBank(join(paths.repoWt!, "repos", "wt-bank"), ["Worktree nested fact."]);
  await writeConformanceBank(paths.repoSub!, ["Subdirectory bank fact."]);
  await writeConformanceBank(join(paths.repoSub!, "child-bank"), ["Subdirectory child fact."]);

  const wt = await createContext(
    paths.repo!,
    { dirName: ".agents", root: paths.repoWt! },
    env, home,
  );
  assert.equal(wt.root, paths.repoWt);
  assert.equal(wt.local.dir, join(paths.repoWt!, ".agents", "memory"));
  const wtSummary = await summarize(wt, false);
  assert.deepEqual(wtSummary.nested.map((store) => store.rel), ["repos/wt-bank"]);
  const wtSnapshot = await snapshotFor(wt, wt.global, "pi", false);
  assert.ok(wtSnapshot.text.includes(`repos/wt-bank (${join(paths.repoWt!, "repos", "wt-bank")})`), wtSnapshot.text);
  assert.doesNotMatch(wtSnapshot.text, /repos\/nested/);
  assert.doesNotMatch(wtSnapshot.text, /tools\/bank/);

  const sub = await createContext(
    paths.repo!,
    { dirName: ".agents", root: paths.repoSub! },
    env, home,
  );
  assert.equal(sub.root, paths.repoSub);
  assert.equal(sub.local.dir, join(paths.repoSub!, ".agents", "memory"));
  const subSummary = await summarize(sub, false);
  assert.deepEqual(subSummary.nested.map((store) => store.rel), ["child-bank"]);
  const subSnapshot = await snapshotFor(sub, sub.global, "pi", false);
  assert.ok(subSnapshot.text.includes(`child-bank (${join(paths.repoSub!, "child-bank")})`), subSnapshot.text);
  assert.doesNotMatch(subSnapshot.text, /repos\/nested/);
  assert.doesNotMatch(subSnapshot.text, /tools\/bank/);
  const subListing = await loadListing(sub, "local");
  assert.ok(subListing.facts.some((fact) => fact.line.includes("Subdirectory bank fact")));
});

test("invalid project root policy is rejected", async (t) => {
  const setup = await conformance(t);
  if (!setup) return;
  const { paths, home, env } = setup;
  await assert.rejects(
    () => createContext(
      paths.repo!,
      { dirName: ".agents", projectRootPolicy: "bogus" as never },
      env, home,
    ),
    /Unknown project root policy: "bogus"/,
  );
});
