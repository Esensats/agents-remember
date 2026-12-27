import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import {
  createProjectRootConformanceFixture,
  gitAvailable,
  writeConformanceBank,
} from "../../core/test/fixtures/project-root-conformance.ts";

// Core and migrators run unchanged against real temporary files. The DSH home
// helper is a host package, so it is substituted here.
const coreSource = new URL("../../core/src/index.ts", import.meta.url).href;
const migratorsSource = new URL("../../migrators/src/index.ts", import.meta.url).href;
const homeStub = `data:text/javascript,${encodeURIComponent('export function resolveDshHome() { return "/tmp/dsh-home-stub"; }')}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@seangle/remember-core") return { url: coreSource, shortCircuit: true };
    if (specifier === "@seangle/remember-migrators") return { url: migratorsSource, shortCircuit: true };
    if (specifier === "@deepseek-ai/dsh-home-paths") return { url: homeStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { toolSpecs, readSnapshotInputs, renderSnapshot } = await import(new URL("../src/tools.ts", import.meta.url).href);
const { snapshotBudgets, storesFor } = await import(new URL("../src/context.ts", import.meta.url).href);

const memoryDir = (root: string) => join(root, ".agents", "memory");
const memoryFile = (root: string) => join(memoryDir(root), "MEMORY.md");

let workdirs: string[] = [];
after(() => Promise.all(workdirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-remember-"));
  workdirs.push(dir);
  return dir;
}

interface Spec {
  name: string;
  description?: string;
  parameters?: Record<string, { description?: string; required?: boolean }>;
  execute(args: Record<string, unknown>, exec: { signal: AbortSignal }): Promise<{ text: string }>;
}

function host(cwd: string, overrides: Record<string, unknown> = {}) {
  const config = {
    dirName: ".agents",
    globalDir: join(cwd, "global-memory"),
    injectCharsGlobal: 20000,
    injectCharsLocal: 20000,
    autoInject: true,
    nested: false,
    nestedDepth: 2,
    injectCharsNested: 600,
    deltaChars: 900,
    autoInit: true,
    ...overrides,
  };
  const tools = new Map<string, Spec>(
    (toolSpecs({ config, cwdOf: async () => cwd } as never) as Spec[]).map((spec) => [spec.name, spec]),
  );
  return {
    config,
    tools,
    async call(name: string, args: Record<string, unknown> = {}) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool.execute(args, { signal: new AbortController().signal });
    },
  };
}

describe("DSH workspace resolution", () => {
  test("a relative root resolves against the session workspace, not the process cwd", async () => {
    const cwd = await workspace();
    const child = join(cwd, "repos", "child");
    await mkdir(child, { recursive: true });
    const h = host(cwd);

    const written = await h.call("memory_write", { content: "Child workspace fact.", root: "repos/child" });
    assert.match(written.text, /Saved to local memory/);
    assert.equal(existsSync(memoryFile(child)), true);
    assert.equal(existsSync(memoryFile(cwd)), false, "the session store stays untouched");
    assert.match(await readFile(memoryFile(child), "utf8"), /Child workspace fact\./);

    const read = await h.call("memory_read", { root: "repos/child" });
    assert.match(read.text, /Child workspace fact\./);
  });

  test("absolute and ~ roots still resolve", async () => {
    const cwd = await workspace();
    const other = await workspace();
    const h = host(cwd);
    await mkdir(join(other, "proj"));
    const written = await h.call("memory_write", { content: "Absolute fact.", root: other });
    assert.match(written.text, /Saved to local memory/);
    assert.match(await readFile(memoryFile(other), "utf8"), /Absolute fact\./);

    const previousHome = process.env.HOME;
    process.env.HOME = other;
    try {
      const homeWrite = await h.call("memory_write", { content: "Home fact.", root: "~/proj" });
      assert.match(homeWrite.text, /Saved to local memory/);
      assert.match(await readFile(memoryFile(join(other, "proj")), "utf8"), /Home fact\./);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test("a missing or non-directory root is an error for status and writes", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    const missing = await h.call("memory_status", { root: "nope" });
    assert.match(missing.text, /Cannot resolve workspace root/);
    assert.doesNotMatch(missing.text, /first write creates it/);

    const file = join(cwd, "afile");
    await writeFile(file, "not a directory");
    const badStatus = await h.call("memory_status", { root: file });
    assert.match(badStatus.text, /Workspace root is not a directory/);
    assert.doesNotMatch(badStatus.text, /first write creates it/);

    const badWrite = await h.call("memory_write", { content: "Nope.", root: file });
    assert.match(badWrite.text, /Workspace root is not a directory/);
  });
});

describe("DSH physical store deduplication", () => {
  test("a global directory pointing at the local bank is reported once", async () => {
    const cwd = await workspace();
    const h = host(cwd, { globalDir: memoryDir(cwd) });
    await h.call("memory_write", { content: "Shared physical baseline." });
    const read = await h.call("memory_read", {});
    assert.equal((read.text.match(/Shared physical baseline\./g) ?? []).length, 1, read.text);

    const resolved = await storesFor(cwd, h.config as never);
    assert.equal(resolved.status, "resolved");
    if (resolved.status !== "resolved") return;
    const inputs = await readSnapshotInputs(resolved.stores, h.config as never, resolved.root);
    assert.equal(inputs.global.facts.length, 0, "the duplicate global scope is not read twice");
    assert.equal(inputs.state.facts.length, 1);
    assert.deepEqual(inputs.suppressedHintKeys, ["global"]);
    const snapshot = renderSnapshot(inputs, h.config as never, "repo").text;
    assert.equal((snapshot.match(/Shared physical baseline\./g) ?? []).length, 1, snapshot);
  });
});

describe("DSH fact overflow", () => {
  test("counts graphemes and returns the shared trimmed draft", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    const parameters = h.tools.get("memory_write")!.parameters;
    assert.match(parameters?.content?.description ?? "", /max 300 chars/);

    const combining = "e\u0301";
    const exact = await h.call("memory_write", { content: combining.repeat(300) });
    assert.match(exact.text, /Saved to local memory/);
    const id = /Memo ID: ([a-f0-9]{8})/.exec(exact.text)![1];

    const long = "alpha beta " + "x".repeat(301);
    const before = await readFile(memoryFile(cwd), "utf8");
    const write = await h.call("memory_write", { content: long });
    assert.match(write.text, /too long/);
    assert.match(write.text, /312 chars/);
    assert.match(write.text, /12 over/);
    assert.match(write.text, /Trimmed draft \(resend as is\):\nalpha beta\n/);
    assert.match(write.text, /memory_store/);
    assert.equal(await readFile(memoryFile(cwd), "utf8"), before);

    const update = await h.call("memory_update", { id, content: long });
    assert.match(update.text, /Trimmed draft \(resend as is\):\nalpha beta\n/);
    assert.match(update.text, /memory_store/);
    assert.equal(await readFile(memoryFile(cwd), "utf8"), before);
  });
});

describe("DSH fact find and replace", () => {
  test("edits one literal match, restores it, and rejects invalid edits", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    const tool = h.tools.get("memory_update")!;
    assert.notEqual(tool.parameters?.content?.required, true);
    assert.equal(tool.parameters?.id?.required, true);
    assert.match(tool.description ?? "", /find and replace/);
    assert.match(tool.parameters?.find?.description ?? "", /match exactly once/i);
    assert.ok(tool.parameters?.replace);

    const written = await h.call("memory_write", { content: "Host is git.seangles.top with port 22." });
    const id = /Memo ID: ([a-f0-9]{8})/.exec(written.text)![1];
    const original = await readFile(memoryFile(cwd), "utf8");
    const updated = await h.call("memory_update", { id, find: "git.seangles.top", replace: "git.example.test" });
    assert.match(updated.text, /Updated memo/);
    const recovery = /Recovery ID: ([a-f0-9]{8})/.exec(updated.text)?.[1];
    assert.ok(recovery, updated.text);
    const changed = await readFile(memoryFile(cwd), "utf8");
    assert.match(changed, /Host is git\.example\.test with port 22\./);

    assert.match((await h.call("memory_update", { id, find: "", replace: "x" })).text, /find must not be empty/);
    assert.match((await h.call("memory_update", { id, find: "Host" })).text, /Give either content or both find and replace\./);
    assert.match((await h.call("memory_update", { id, content: "Content", find: "Host", replace: "X" })).text, /Give either content or both find and replace\./);
    assert.match((await h.call("memory_update", { id, find: "missing", replace: "x" })).text, /No match.*nothing changed/i);
    assert.match((await h.call("memory_update", { id, find: "o", replace: "x" })).text, /2 times.*context.*Nothing changed/is);
    assert.match((await h.call("memory_update", { id, find: "Host", replace: "two\nlines" })).text, /single line|newline/i);
    assert.match((await h.call("memory_update", { id, find: "Host\n", replace: "x" })).text, /single line|newline/i);
    assert.match((await h.call("memory_update", { id, find: "Host", replace: "x".repeat(310) })).text, /too long/);
    assert.equal(await readFile(memoryFile(cwd), "utf8"), changed);
    assert.match((await h.call("memory_update", { id, find: "git.example.test", replace: "git.example.test" })).text, /unchanged/);
    assert.equal(await readFile(memoryFile(cwd), "utf8"), changed);

    const stored = await h.call("memory_store", { title: "Note refusal topic", content: "Body text", slug: "note-refusal-topic" });
    const noteId = /Memo ID: ([a-f0-9]{8})/.exec(stored.text)![1];
    assert.match((await h.call("memory_update", { id: noteId, find: "Body", replace: "Changed" })).text, /facts only.*content/is);

    assert.match((await h.call("memory_restore", { recoveryId: recovery })).text, /Restored 1/);
    assert.equal(await readFile(memoryFile(cwd), "utf8"), original);
  });
});

describe("DSH no-op calls", () => {
  test("an empty write and a no-match forget do not create the project store", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    const empty = await h.call("memory_write", { content: "" });
    assert.match(empty.text, /nothing saved/);
    const forget = await h.call("memory_forget", { text: "no-such-entry" });
    assert.match(forget.text, /No entries matching/);
    assert.equal(existsSync(memoryDir(cwd)), false, "no-op must not create the store");
  });
});

describe("DSH forget note metadata", () => {
  test("forget matches a referenced note's metadata, not only the catalogue index", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    assert.match((await h.call("memory_init", {})).text, /Initialized/);
    const dir = memoryDir(cwd);
    await mkdir(join(dir, "notes"), { recursive: true });
    await writeFile(memoryFile(cwd), "<!-- 2026-10-20T10:00Z [aaaaaaaa] -->\n#note [[notes/x.md]] Old title\n");
    await writeFile(join(dir, "notes/x.md"), [
      "---",
      "description: \"New title\"",
      "memory-id: bbbbbbbb",
      "created-date: 2026-10-20T10:00Z",
      "last-modified-date: 2026-10-20T10:00Z",
      "---",
      "",
      "Body.",
      "",
    ].join("\n"));

    const forgot = await h.call("memory_forget", { text: "New title" });
    assert.match(forgot.text, /Removed 1/);
    assert.equal(existsSync(join(dir, "notes/x.md")), false);
  });
});

describe("DSH migrate and truncation", () => {
  test("relative migrate source and target resolve against the session workspace", async () => {
    const cwd = await workspace();
    await mkdir(join(cwd, "legacysrc"), { recursive: true });
    await writeFile(join(cwd, "legacysrc", "pi-remember.json"), '{\n  "version": 1\n}\n');
    await writeFile(join(cwd, "legacysrc", "MEMORY.md"), "\n<!-- 2026-10-20T10:00:00Z [aaaaaaaa] -->\nLegacy fact.\n");
    const h = host(cwd);

    const result = await h.call("memory_migrate", {
      source: "legacysrc",
      target: "repos/child/.agents/memory",
    });
    assert.match(result.text, /^Migrated/);
    assert.match(result.text, /1 fact/);
    assert.match(await readFile(memoryFile(join(cwd, "repos", "child")), "utf8"), /Legacy fact\./);
  });

  test("the truncation notice counts only the lines actually shown", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    for (let i = 0; i < 80; i++) {
      const result = await h.call("memory_write", { content: `Fact ${i} ${"x".repeat(285)}` });
      assert.match(result.text, /Saved to local memory/);
    }

    const out = await h.call("memory_read", { scope: "local" });
    const notice = out.text.match(/\[truncated: showing (\d+)\/(\d+) lines\]/);
    assert.ok(notice, out.text.slice(-200));
    const shown = Number(notice[1]);
    const total = Number(notice[2]);
    assert.ok(shown > 0 && shown < total, `showing ${shown}/${total} lines`);
  });
});

describe("DSH similar warning and supersedes", () => {
  test("adds supersedes to schemas and runs the warning, link, read and status flow", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    assert.equal((h.tools.get("memory_write")!.parameters as Record<string, { type?: string }> | undefined)?.supersedes?.type, "array");
    assert.equal((h.tools.get("memory_update")!.parameters as Record<string, { type?: string }> | undefined)?.supersedes?.type, "array");

    const first = await h.call("memory_write", { content: "Deploy target is production server." });
    const oldId = /Memo ID: ([a-f0-9]{8})/.exec(first.text)![1];
    const second = await h.call("memory_write", { content: "Deploy target is staging server." });
    assert.match(second.text, /Similar fact\(s\) already in local memory/);
    assert.ok(second.text.includes(`[${oldId}]`), second.text);
    assert.match(second.text, /memory_update/);
    assert.match(second.text, /supersedes/);
    const newId = /Memo ID: ([a-f0-9]{8})/.exec(second.text)![1];

    const updated = await h.call("memory_update", { id: newId, supersedes: [oldId] });
    assert.match(updated.text, /Updated memo/);
    assert.match(await readFile(memoryFile(cwd), "utf8"), new RegExp(`\\[${newId}\\] supersedes ${oldId}`));
    assert.match((await h.call("memory_read", { id: oldId })).text, new RegExp(`Superseded by \\[${newId}\\]\\.`));
    assert.match((await h.call("memory_read", { id: newId })).text, new RegExp(`Supersedes \\[${oldId}\\]\\.`));
    assert.match((await h.call("memory_status", {})).text, /1 superseded/);

    assert.match((await h.call("memory_write", { content: "Bad link fact.", supersedes: "nope" })).text, /array/);
    assert.match((await h.call("memory_write", { content: "Bad link fact.", supersedes: ["ffffffff"] })).text, /not found as an existing fact/);
    const note = await h.call("memory_store", { title: "Deploy runbook notes", content: "Body", slug: "deploy-runbook" });
    const noteId = /Memo ID: ([a-f0-9]{8})/.exec(note.text)![1];
    assert.match((await h.call("memory_write", { content: "Bad link fact.", supersedes: [noteId] })).text, /is a note/);
    assert.match((await h.call("memory_update", { id: newId, supersedes: [newId] })).text, /cannot supersede itself/);
    assert.match((await h.call("memory_update", { id: noteId, supersedes: [oldId] })).text, /Notes cannot carry supersedes/);

    const forgot = await h.call("memory_forget", { text: oldId });
    assert.match(forgot.text, /Removed 1/);
    const forgetRecovery = /Recovery id: ([a-f0-9]{8})/i.exec(forgot.text)![1];
    assert.match((await h.call("memory_read", { id: newId })).text, new RegExp(`Supersedes \\[${oldId}\\]\\.`));
    assert.doesNotMatch(await readFile(memoryFile(cwd), "utf8"), /Deploy target is production server\./);
    assert.match((await h.call("memory_forget", { text: oldId })).text, /No entries matching/);
    assert.match((await h.call("memory_restore", { recoveryId: forgetRecovery })).text, /Restored 1/);
  });
});

describe("DSH project root policy", () => {
  async function conformance(t: TestContext, overrides: Record<string, unknown> = {}) {
    if (!(await gitAvailable())) {
      t.skip("git is not available for conformance fixture setup");
      return null;
    }
    const base = await workspace();
    const { paths } = await createProjectRootConformanceFixture(base);
    const globalDir = join(base, "global-store");
    const hostFor = (cwd: string) => host(cwd, { globalDir, nested: true, ...overrides });
    return { paths, hostFor, globalDir, base };
  }

  test("repo-shared maps repo, subdirectory and linked worktree; advertises absolute nested roots", async (t) => {
    const setup = await conformance(t);
    if (!setup) return;
    const { paths, hostFor, globalDir } = setup;
    const repoMemory = join(paths.repo!, ".agents", "memory");
    const wtMemory = join(paths.repoWt!, ".agents", "memory");
    const wtBefore = await readFile(join(wtMemory, "MEMORY.md"));

    const subHost = hostFor(paths.repoSub!);
    const status = await subHost.call("memory_status", {});
    assert.ok(status.text.includes(`local: ${join(repoMemory, "MEMORY.md")}`), status.text);
    assert.match(status.text, /2 facts/);
    const read = await subHost.call("memory_read", { scope: "local" });
    assert.match(read.text, /Repository fact one/);
    assert.doesNotMatch(read.text, /Isolated worktree fact/);

    // Explicit subdirectory follows repo-shared; explicit worktree root stays itself.
    assert.match((await subHost.call("memory_write", {
      root: paths.repoSub!,
      content: "Explicit subdirectory fact.",
    })).text, /Saved to local memory/);
    assert.match(await readFile(join(repoMemory, "MEMORY.md"), "utf8"), /Explicit subdirectory fact/);
    assert.doesNotMatch(await readFile(join(wtMemory, "MEMORY.md"), "utf8"), /Explicit subdirectory fact/);
    const wtRead = await subHost.call("memory_read", { root: paths.repoWt!, scope: "local" });
    assert.match(wtRead.text, /Isolated worktree fact/);
    assert.doesNotMatch(wtRead.text, /Repository fact one/);

    // Session inside the linked worktree maps canonical and warns about both paths.
    const wtHost = hostFor(paths.repoWt!);
    const wtStatus = await wtHost.call("memory_status", {});
    assert.ok(wtStatus.text.includes(join(repoMemory, "MEMORY.md")), wtStatus.text);
    assert.match(wtStatus.text, /warning: .*ignored by the repo-shared policy/);
    assert.ok(wtStatus.text.includes(wtMemory), wtStatus.text);
    assert.ok(wtStatus.text.includes(`canonical project bank is ${repoMemory}`), wtStatus.text);
    assert.deepEqual(await readFile(join(wtMemory, "MEMORY.md")), wtBefore);

    // Snapshot advertises absolute canonical nested roots and skips the mapped worktree.
    const resolved = await storesFor(paths.repoSub!, subHost.config);
    assert.equal(resolved.status, "resolved");
    if (resolved.status !== "resolved") return;
    const inputs = await readSnapshotInputs(resolved.stores, subHost.config, resolved.root);
    const snapshot = renderSnapshot(inputs, subHost.config, "repo").text;
    assert.match(snapshot, /## Nested workspace memory/);
    assert.ok(snapshot.includes(`repos/nested (${paths.nestedRepo})`), snapshot);
    assert.ok(snapshot.includes(`tools/bank (${paths.nestedNonGit})`), snapshot);
    assert.doesNotMatch(snapshot, /\bwt \(/);

    // Advertised and relative explicit roots reach the exact nested banks.
    assert.match((await subHost.call("memory_read", { root: paths.nestedRepo!, scope: "local" })).text, /Nested repository fact/);
    assert.match((await hostFor(paths.repo!).call("memory_read", { root: "repos/nested", scope: "local" })).text, /Nested repository fact/);
    assert.match((await hostFor(paths.repo!).call("memory_read", { root: "tools/bank", scope: "local" })).text, /Non-Git bank fact one/);
    assert.match((await subHost.call("memory_read", { root: "../../repos/nested", scope: "local" })).text, /Nested repository fact/);
    assert.match((await subHost.call("memory_read", { root: "../../tools/bank", scope: "local" })).text, /Non-Git bank fact two/);

    // Global path unaffected by project root resolution.
    assert.match((await subHost.call("memory_write", { scope: "global", content: "Shared global fact." })).text, /Saved to global memory/);
    assert.match((await wtHost.call("memory_read", { scope: "global" })).text, /Shared global fact/);
    assert.match(await readFile(join(globalDir, "MEMORY.md"), "utf8"), /Shared global fact/);
  });

  test("policy switch keeps a linked worktree isolated and directory uses the target", async (t) => {
    const isolated = await conformance(t, { projectRootPolicy: "worktree-isolated" });
    if (!isolated) return;
    const { paths, hostFor } = isolated;
    const wtHost = hostFor(paths.repoWt!);
    const status = await wtHost.call("memory_status", {});
    assert.ok(status.text.includes(`local: ${join(paths.repoWt!, ".agents", "memory", "MEMORY.md")}`), status.text);
    assert.match(status.text, /projectRootPolicy=worktree-isolated/);
    assert.match((await wtHost.call("memory_read", { scope: "local" })).text, /Isolated worktree fact/);
    assert.doesNotMatch(status.text, /warning: .*ignored by/);
    const repoHost = hostFor(paths.repo!);
    const resolved = await storesFor(paths.repo!, repoHost.config);
    assert.equal(resolved.status, "resolved");
    if (resolved.status !== "resolved") return;
    const inputs = await readSnapshotInputs(resolved.stores, repoHost.config, resolved.root);
    assert.ok(renderSnapshot(inputs, repoHost.config, "repo").text.includes(`wt (${paths.repoWt})`));

    const directory = await conformance(t, { projectRootPolicy: "directory" });
    if (!directory) return;
    const { paths: dirPaths, hostFor: dirHostFor } = directory;
    const dirHost = dirHostFor(dirPaths.repoSub!);
    assert.match((await dirHost.call("memory_write", { content: "Directory policy fact." })).text, /Saved to local memory/);
    assert.match(await readFile(memoryFile(dirPaths.repoSub!), "utf8"), /Directory policy fact/);
    assert.doesNotMatch(await readFile(memoryFile(dirPaths.repo!), "utf8"), /Directory policy fact/);
  });

  test("existing banks remain byte-identical and resolution creates nothing", async (t) => {
    const setup = await conformance(t);
    if (!setup) return;
    const { paths, hostFor, globalDir } = setup;
    const files = [
      join(paths.repo!, ".agents", "memory", "MEMORY.md"),
      join(paths.repoWt!, ".agents", "memory", "MEMORY.md"),
      join(paths.nestedRepo!, ".agents", "memory", "MEMORY.md"),
      join(paths.nestedNonGit!, ".agents", "memory", "MEMORY.md"),
    ];
    const before = await Promise.all(files.map((file) => readFile(file)));
    const wtHost = hostFor(paths.repoWt!);
    await wtHost.call("memory_status", {});
    await wtHost.call("memory_read", { scope: "local" });
    const resolved = await storesFor(paths.repoWt!, wtHost.config);
    assert.equal(resolved.status, "resolved");
    if (resolved.status !== "resolved") return;
    await readSnapshotInputs(resolved.stores, wtHost.config, resolved.root);
    for (let index = 0; index < files.length; index++) {
      assert.deepEqual(await readFile(files[index]), before[index], `${files[index]} stays byte-identical`);
    }
    assert.equal(existsSync(join(paths.repoSub!, ".agents")), false);
    assert.equal(existsSync(join(paths.plain!, ".agents")), false);
    assert.equal(existsSync(globalDir), false);
  });

  test("config maps onto independent per-section snapshot budgets", async () => {
    const defaults = snapshotBudgets({
      dirName: ".agents",
      globalDir: "",
      injectCharsGlobal: 3000,
      injectCharsLocal: 3000,
      autoInject: true,
      nested: true,
      nestedDepth: 2,
      injectCharsNested: 600,
      deltaChars: 900,
      autoInit: true,
    });
    assert.equal(defaults.local.facts.maxChars, 3000);
    assert.equal(defaults.local.notes.maxChars, 3000);
    assert.equal(defaults.local.facts.maxEntries, 8);
    assert.equal(defaults.nested.maxChars, 600);
    assert.equal(defaults.nested.maxEntries, 6);
    const mapped = snapshotBudgets({
      dirName: ".agents",
      globalDir: "",
      injectCharsGlobal: 3000,
      injectCharsLocal: 900,
      injectCharsFactsLocal: 150,
      injectFactsEntriesLocal: 2,
      injectNotesEntriesLocal: 1,
      injectEntriesNested: 3,
      autoInject: true,
      nested: true,
      nestedDepth: 2,
      injectCharsNested: 600,
      deltaChars: 900,
      autoInit: true,
      // Schema defaults use 0 to mean "unset".
      injectCharsFactsGlobal: 0,
      injectCharsNotesGlobal: 0,
      injectFactsEntriesGlobal: 0,
      injectNotesEntriesGlobal: 0,
    });
    assert.equal(mapped.local.facts.maxChars, 150);
    assert.equal(mapped.local.notes.maxChars, 900);
    assert.equal(mapped.local.facts.maxEntries, 2);
    assert.equal(mapped.local.notes.maxEntries, 1);
    assert.equal(mapped.global.facts.maxChars, 3000);
    assert.equal(mapped.global.facts.maxEntries, 8);
    assert.equal(mapped.nested.maxEntries, 3);

    const base = {
      dirName: ".agents",
      globalDir: "",
      injectCharsGlobal: 3000,
      injectCharsLocal: 3000,
      injectCharsNested: 600,
      deltaChars: 900,
      autoInject: true,
      nested: true,
      nestedDepth: 2,
      autoInit: true,
    };
    const invalid = snapshotBudgets({
      ...base,
      injectCharsGlobal: -5,
      injectCharsLocal: 0,
      injectCharsNested: 0.5,
      injectCharsFactsLocal: -2,
      injectFactsEntriesLocal: 0.5,
      injectNotesEntriesLocal: 0,
      injectEntriesNested: 0,
    });
    assert.equal(invalid.global.facts.maxChars, 3000);
    assert.equal(invalid.local.facts.maxChars, 3000);
    assert.equal(invalid.local.notes.maxChars, 3000);
    assert.equal(invalid.local.facts.maxEntries, 8);
    assert.equal(invalid.local.notes.maxEntries, 8);
    assert.equal(invalid.nested.maxChars, 600);
    assert.equal(invalid.nested.maxEntries, 6);
    const floored = snapshotBudgets({
      ...base,
      injectCharsLocal: 1.9,
      injectCharsFactsLocal: 1.9,
      injectFactsEntriesLocal: 2.9,
      injectNotesEntriesLocal: 0.5,
      injectCharsNested: 0.5,
    });
    assert.equal(floored.local.facts.maxChars, 1);
    assert.equal(floored.local.notes.maxChars, 1);
    assert.equal(floored.local.facts.maxEntries, 2);
    assert.equal(floored.local.notes.maxEntries, 8);
    assert.equal(floored.nested.maxChars, 600);
  });

  test("invalid project root policy is rejected with a clear error", async () => {
    const cwd = await workspace();
    const h = host(cwd, { projectRootPolicy: "bogus" });
    await assert.rejects(() => storesFor(cwd, h.config), /Unknown project root policy: "bogus"/);
    await assert.rejects(() => h.call("memory_status", {}), /Unknown project root policy: "bogus"/);
  });

  test("explicit worktree and existing subdirectory roots keep their own nested scan", async (t) => {
    const setup = await conformance(t);
    if (!setup) return;
    const { paths, hostFor } = setup;
    await writeConformanceBank(join(paths.repoWt!, "repos", "wt-bank"), ["Worktree nested fact."]);
    await writeConformanceBank(paths.repoSub!, ["Subdirectory bank fact."]);
    await writeConformanceBank(join(paths.repoSub!, "child-bank"), ["Subdirectory child fact."]);
    const repoHost = hostFor(paths.repo!);

    const wtStatus = (await repoHost.call("memory_status", { root: paths.repoWt! })).text;
    assert.ok(wtStatus.includes(`local: ${join(paths.repoWt!, ".agents", "memory", "MEMORY.md")}`), wtStatus);
    assert.ok(wtStatus.includes(`below ${paths.repoWt}`), wtStatus);
    assert.ok(wtStatus.includes("repos/wt-bank"), wtStatus);
    assert.doesNotMatch(wtStatus, /repos\/nested/);
    assert.doesNotMatch(wtStatus, /tools\/bank/);

    const subStatus = (await repoHost.call("memory_status", { root: paths.repoSub! })).text;
    assert.ok(subStatus.includes(`local: ${join(paths.repoSub!, ".agents", "memory", "MEMORY.md")}`), subStatus);
    assert.ok(subStatus.includes(`below ${paths.repoSub}`), subStatus);
    assert.ok(subStatus.includes("child-bank"), subStatus);
    assert.doesNotMatch(subStatus, /repos\/nested/);
    assert.doesNotMatch(subStatus, /tools\/bank/);
    assert.match((await repoHost.call("memory_read", { root: paths.repoSub!, scope: "local" })).text, /Subdirectory bank fact/);

    const subHost = hostFor(paths.repoSub!);
    const shadowed = (await subHost.call("memory_status", {})).text;
    assert.match(shadowed, /warning: existing subdirectory memory bank/);
    assert.match(shadowed, /worktree-isolated does not keep subdirectory banks/);
    assert.match(shadowed, /directory project-root policy/);
    assert.match(shadowed, /memory_migrate only converts legacy \.pi\/memory/);
  });
});

describe("DSH store revisions", () => {
  const readRevision = async (dir: string): Promise<number> => {
    const core = await import("@seangle/remember-core");
    return core.readStoreRevision({ dir });
  };

  test("status shows revision per bank; reads and no-ops create no sidecar; mutations bump once", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    const initial = (await h.call("memory_status", {})).text;
    assert.match(initial, /local: .*revision 0/);
    assert.match(initial, /global: .*revision 0/);
    assert.equal(existsSync(join(memoryDir(cwd), ".revision")), false);
    assert.equal(existsSync(join(cwd, "global-memory", ".revision")), false);
    await h.call("memory_read", {});
    await h.call("memory_write", { content: "  " });
    await h.call("memory_forget", { text: "no such entry" });
    assert.equal(existsSync(join(memoryDir(cwd), ".revision")), false);

    await h.call("memory_init", {});
    assert.equal(await readRevision(memoryDir(cwd)), 0);
    const write = await h.call("memory_write", { content: "DSH revision fact." });
    const id = /Memo ID: ([a-f0-9]{8})/.exec(write.text)![1];
    assert.equal(await readRevision(memoryDir(cwd)), 1);
    assert.equal(await readFile(join(memoryDir(cwd), ".revision"), "utf8"), "1\n");
    await h.call("memory_write", { content: "DSH revision fact." });
    assert.equal(await readRevision(memoryDir(cwd)), 1);
    await h.call("memory_update", { id, content: "DSH revision fact edited." });
    assert.equal(await readRevision(memoryDir(cwd)), 2);
    await h.call("memory_store", { title: "DSH revision note", content: "Body.", slug: "dsh-revision-note" });
    assert.equal(await readRevision(memoryDir(cwd)), 3);
    const forgot = await h.call("memory_forget", { text: "DSH revision note" });
    const recovery = /Recovery id: ([a-f0-9]{8})/i.exec(forgot.text)![1];
    assert.equal(await readRevision(memoryDir(cwd)), 4);
    await h.call("memory_restore", { recoveryId: recovery });
    assert.equal(await readRevision(memoryDir(cwd)), 5);
    await h.call("memory_write", { scope: "global", content: "DSH global revision fact." });
    assert.equal(await readRevision(join(cwd, "global-memory")), 1);
    const status = (await h.call("memory_status", {})).text;
    assert.match(status, /local: .*revision 5/);
    assert.match(status, /global: .*revision 1/);
    assert.equal(existsSync(join(memoryDir(cwd), ".lock")), false);
  });

  test("concurrent adapter mutations serialize through the core store lock", async () => {
    const cwd = await workspace();
    const h = host(cwd);
    const writes = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      h.call("memory_write", { content: `Concurrent DSH fact ${index}.` })));
    for (const result of writes) assert.match(result.text, /Saved to local memory/);
    assert.equal(await readRevision(memoryDir(cwd)), 5);
    assert.equal(existsSync(join(memoryDir(cwd), ".lock")), false);
  });

  test("nested bank status lines show each bank's revision", async () => {
    const cwd = await workspace();
    const nestedDir = join(cwd, "repos", "petri", ".agents", "memory");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(nestedDir, "MEMORY.md"), "Nested DSH fact.\n");
    const h = host(cwd, { nested: true });
    const status = (await h.call("memory_status", {})).text;
    assert.match(status, /repos\/petri — 1 fact, 0 notes, \d+ bytes .*revision 0/);
    assert.equal(existsSync(join(nestedDir, ".revision")), false);
    const wrote = await h.call("memory_write", { root: "repos/petri", content: "Nested DSH revision fact." });
    assert.match(wrote.text, /Saved to local memory/);
    assert.equal(await readRevision(nestedDir), 1);
    assert.equal(await readRevision(memoryDir(cwd)), 0);
    assert.match((await h.call("memory_status", {})).text, /repos\/petri — 2 facts, 0 notes, \d+ bytes .*revision 1/);
  });
});


describe("DSH malformed revisions", () => {
  test("malformed local or nested revision errors distinctly and is never reset", async () => {
    const cwd = await workspace();
    const h = host(cwd, { nested: true });
    await h.call("memory_write", { content: "Healthy DSH fact." });
    await mkdir(join(cwd, "repos", "petri", ".agents", "memory"), { recursive: true });
    await writeFile(join(cwd, "repos", "petri", ".agents", "memory", "remember.json"), '{"version":1}\n');
    await writeFile(join(cwd, "repos", "petri", ".agents", "memory", "MEMORY.md"), "Nested DSH fact.\n");

    await writeFile(join(memoryDir(cwd), ".revision"), "broken\n");
    await assert.rejects(() => h.call("memory_status", {}), /Malformed .*revision|Malformed \.revision/i);
    await assert.rejects(() => h.call("memory_read", {}), /Malformed .*revision|Malformed \.revision/i);
    assert.equal(await readFile(join(memoryDir(cwd), ".revision"), "utf8"), "broken\n");
    await writeFile(join(memoryDir(cwd), ".revision"), "1\n");

    await writeFile(join(cwd, "repos", "petri", ".agents", "memory", ".revision"), "bad\n");
    await assert.rejects(() => h.call("memory_status", {}), /nested:.*Malformed|Malformed.*\.revision/is);
  });
});
