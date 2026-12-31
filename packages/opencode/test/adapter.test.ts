import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, test, type TestContext } from "node:test";
import {
  createProjectRootConformanceFixture,
  gitAvailable,
  writeConformanceBank,
} from "../../core/test/fixtures/project-root-conformance.ts";

// The adapter, core and migrators run unchanged against real temporary files.
// Unless testing an isolated tarball installation, core and migrators are
// mapped to their sources so no build is needed.
const packageRoot = process.env.REMEMBER_TEST_PACKAGE_ROOT;
const coreSource = new URL("../../core/src/index.ts", import.meta.url).href;
const migratorsSource = new URL("../../migrators/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!packageRoot && specifier === "@seangle/remember-core") return { url: coreSource, shortCircuit: true };
    if (!packageRoot && specifier === "@seangle/remember-migrators") return { url: migratorsSource, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const adapterUrl = packageRoot
  ? pathToFileURL(join(packageRoot, "node_modules/@seangle/opencode-remember/dist/index.js")).href
  : new URL("../src/index.ts", import.meta.url).href;
const adapter = (await import(adapterUrl)).default;
const { EMPTY_SNAPSHOT_TEXT, SNAPSHOT_OVERFLOW_TEXT } = await import(packageRoot ? "@seangle/remember-core" : coreSource);

interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: string[];
  [key: string]: unknown;
}

interface ToolContent {
  type: string;
  text: string;
}

interface ToolResult {
  content?: string | ToolContent[];
  metadata?: Record<string, unknown>;
}

interface RegisteredTool {
  name: string;
  description: string;
  input: JsonSchema;
  execute: (input: Record<string, unknown>, context: { sessionID: string; signal: AbortSignal }) => Promise<ToolResult>;
}

type ContextHook = (event: { sessionID: string; system: { type: "text"; text: string }[] }) => Promise<void> | void;

interface CommandDefinition {
  name: string;
  description?: string;
  execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>;
}

function fakeHost(defaultDirectory: string, options: Record<string, unknown> = {}) {
  const tools = new Map<string, RegisteredTool>();
  const synthetics: string[] = [];
  const sessions = new Map<string, string>([["ses_test", defaultDirectory]]);
  let contextHook: ContextHook | undefined;
  let command: CommandDefinition | undefined;

  const ctx = {
    options,
    location: { directory: defaultDirectory },
    tool: {
      async transform(callback: (editor: unknown) => void) {
        callback({
          add(tool: RegisteredTool & { options?: { namespace?: string } }) {
            const name = tool.options?.namespace ? `${tool.options.namespace}_${tool.name}` : tool.name;
            tools.set(name, { ...tool, name });
          },
          namespace() {},
          get() { return undefined; },
          list() { return []; },
          remove() {},
          update() {},
        });
        return { dispose() {} };
      },
    },
    command: {
      async transform(callback: (editor: unknown) => void) {
        callback({ add(definition: CommandDefinition) { command = definition; } });
        return { dispose() {} };
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const directory = sessions.get(sessionID);
        if (!directory) throw new Error(`unknown session ${sessionID}`);
        return { id: sessionID, location: { directory } };
      },
      async hook(name: string, callback: ContextHook) {
        if (name === "context") contextHook = callback;
        return { dispose() {} };
      },
      async synthetic({ text }: { sessionID: string; text: string }) {
        synthetics.push(text);
      },
    },
  };

  return {
    ctx,
    tools,
    synthetics,
    sessions,
    get command() { return command; },
    async call(name: string, input: Record<string, unknown> = {}, sessionID = "ses_test"): Promise<ToolResult> {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool.execute(input, { sessionID, signal: new AbortController().signal });
    },
    async inject(sessionID = "ses_test") {
      assert.ok(contextHook, "context hook is registered");
      const system: { type: "text"; text: string }[] = [];
      await contextHook({ sessionID, system });
      return system;
    },
  };
}

function textOf(result: ToolResult): string {
  if (typeof result.content === "string") return result.content;
  return (result.content ?? []).map((block) => block.text).join("\n");
}

function success(result: ToolResult): string {
  assert.notEqual(result.metadata?.isError, true, textOf(result));
  return textOf(result);
}

function failure(result: ToolResult, pattern: RegExp): string {
  assert.equal(result.metadata?.isError, true, textOf(result));
  assert.match(textOf(result), pattern);
  return textOf(result);
}

function memoId(result: ToolResult): string {
  const match = success(result).match(/Memo ID: ([a-f0-9]{8})/i);
  assert.ok(match, textOf(result));
  return match[1];
}

const memoryDir = (root: string) => join(root, ".agents", "memory");
const memoryFile = (root: string) => join(memoryDir(root), "MEMORY.md");

function storePaths(scope: "local" | "global", dir: string) {
  return {
    scope,
    dir,
    memoryFile: join(dir, "MEMORY.md"),
    recoveryDir: join(dir, "recovery"),
    notesDir: join(dir, "notes"),
  };
}

async function externalPaths(root: string, scope: "local" | "global", globalDir?: string) {
  const dir = scope === "global" ? (globalDir ?? join(root, "global-memory")) : memoryDir(root);
  const paths = storePaths(scope, dir);
  const core = await import("@seangle/remember-core");
  await mkdir(dir, { recursive: true });
  await core.ensureStoreVersion(paths, { create: true });
  return { core, paths };
}

async function externalWrite(root: string, content: string, scope: "local" | "global" = "local", globalDir?: string) {
  const { core, paths } = await externalPaths(root, scope, globalDir);
  return core.appendEntry(paths, content);
}

async function externalForget(root: string, text: string, scope: "local" | "global" = "local", globalDir?: string) {
  const { core, paths } = await externalPaths(root, scope, globalDir);
  return core.forgetEntries(paths, text);
}

let workdirs: string[] = [];

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-remember-"));
  workdirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(workdirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const toolNames = [
  "memory_init", "memory_write", "memory_store", "memory_update", "memory_read",
  "memory_search", "memory_forget", "memory_restore", "memory_status", "memory_migrate",
];

describe("tool registration", () => {
  test("registers the ten memory tools with plain JSON schemas", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);

    assert.deepEqual([...host.tools.keys()].sort(), [...toolNames].sort());
    for (const name of toolNames) {
      const schema = host.tools.get(name)!.input;
      assert.equal(schema.type, "object", name);
      assert.equal(schema.additionalProperties, false, name);
      assert.equal(typeof host.tools.get(name)!.description, "string", name);
    }
    assert.deepEqual(host.tools.get("memory_write")!.input.required, ["content"]);
    assert.match(String((host.tools.get("memory_write")!.input.properties?.content as JsonSchema | undefined)?.description), /max 300 chars/);
    assert.deepEqual(host.tools.get("memory_read")!.input.required, undefined);
    assert.deepEqual(host.tools.get("memory_search")!.input.required, ["query"]);
    const update = host.tools.get("memory_update")!;
    assert.deepEqual(update.input.required, ["id"]);
    const updateProps = update.input.properties ?? {};
    assert.ok(updateProps.content);
    assert.ok(updateProps.find);
    assert.ok(updateProps.replace);
    assert.match(update.description, /find and replace/);
    assert.match(String(updateProps.find.description), /match exactly once/i);
  });

  test("registers the /memory command", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    assert.equal(host.command?.name, "memory");
  });
});

describe("facts", () => {
  test("the first write creates the store, marks it, and reports a memo ID", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);

    assert.equal(existsSync(memoryFile(root)), false, "nothing exists before the write");
    const result = await host.call("memory_write", { content: "Prefers tabs over spaces." });
    assert.match(success(result), /Saved to local memory/);
    memoId(result);
    assert.match(await readFile(memoryFile(root), "utf8"), /Prefers tabs over spaces\./);
    assert.match(await readFile(join(memoryDir(root), "remember.json"), "utf8"), /"version": 1/);
  });

  test("an empty write and a no-match forget do not create the project store", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);

    assert.match(success(await host.call("memory_write", { content: "" })), /nothing saved/);
    assert.match(success(await host.call("memory_forget", { text: "no-such-entry" })), /No entries matching/);
    assert.equal(existsSync(memoryDir(root)), false, "no-op must not create the store");
  });

  test("the truncation notice counts only the lines actually shown", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    for (let i = 0; i < 80; i++) {
      success(await host.call("memory_write", { content: `Fact ${i} ${"x".repeat(285)}` }));
    }

    const out = success(await host.call("memory_read", { scope: "local" }));
    const notice = out.match(/\[truncated: showing (\d+)\/(\d+) lines\]/);
    assert.ok(notice, out.slice(-200));
    const shown = Number(notice[1]);
    const total = Number(notice[2]);
    assert.ok(shown > 0 && shown < total, `showing ${shown}/${total} lines`);
  });

  test("autoInit: false keeps an uninitialized store an error", async () => {
    const root = await workspace();
    const host = fakeHost(root, { autoInit: false });
    await adapter.setup(host.ctx);

    failure(await host.call("memory_write", { content: "before init" }), /not initialized/);
    assert.equal(existsSync(memoryFile(root)), false);

    success(await host.call("memory_init"));
    assert.match(success(await host.call("memory_write", { content: "after init" })), /Saved to local memory/);
  });

  test("reads work before the project store exists", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);

    success(await host.call("memory_write", { scope: "global", content: "Machine-wide fact." }));

    const both = success(await host.call("memory_read", {}));
    assert.match(both, /Machine-wide fact/);
    assert.match(both, /\(missing\)/);
    assert.match(success(await host.call("memory_search", { query: "Machine" })), /Machine-wide fact/);
    assert.equal(existsSync(memoryFile(root)), false, "reading creates nothing");
  });

  test("rejects duplicate and oversized facts", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    await host.call("memory_write", { content: "One durable fact." });

    assert.match(success(await host.call("memory_write", { content: "One durable fact." })), /Duplicate/);
    failure(await host.call("memory_write", { content: "x".repeat(301) }), /too long/);
  });

  test("counts graphemes and returns the shared trimmed draft with isError", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    const combining = "e\u0301";
    const exact = await host.call("memory_write", { content: combining.repeat(300) });
    assert.match(success(exact), /Saved to local memory/);
    const id = memoId(exact);

    const long = "alpha beta " + "x".repeat(301);
    const before = await readFile(memoryFile(root), "utf8");
    const writeMessage = failure(await host.call("memory_write", { content: long }), /too long/);
    assert.match(writeMessage, /312 chars/);
    assert.match(writeMessage, /12 over/);
    assert.match(writeMessage, /Trimmed draft \(resend as is\):\nalpha beta\n/);
    assert.match(writeMessage, /memory_store/);
    assert.equal(await readFile(memoryFile(root), "utf8"), before);

    const updateMessage = failure(await host.call("memory_update", { id, content: long }), /too long/);
    assert.match(updateMessage, /Trimmed draft \(resend as is\):\nalpha beta\n/);
    assert.match(updateMessage, /memory_store/);
    assert.equal(await readFile(memoryFile(root), "utf8"), before);
  });

  test("searches, updates and restores a fact", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    const id = memoId(await host.call("memory_write", { content: "Deploys happen on Fridays." }));

    const hits = success(await host.call("memory_search", { query: "Deploys" }));
    assert.match(hits, /Fridays/);

    const updated = success(await host.call("memory_update", { id, content: "Deploys happen on Thursdays." }));
    const recovery = updated.match(/Recovery ID: ([a-f0-9-]+)/i);
    assert.ok(recovery, updated);
    assert.match(await readFile(memoryFile(root), "utf8"), /Thursdays/);

    success(await host.call("memory_restore", { recoveryId: recovery[1] }));
    assert.match(await readFile(memoryFile(root), "utf8"), /Fridays/);
  });

  test("edits one literal fact match by find and replace and restores it", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    const id = memoId(await host.call("memory_write", { content: "Host is git.seangles.top with port 22." }));
    const original = await readFile(memoryFile(root), "utf8");

    const updated = success(await host.call("memory_update", { id, find: "git.seangles.top", replace: "git.example.test" }));
    const recovery = updated.match(/Recovery ID: ([a-f0-9]{8})/i);
    assert.ok(recovery, updated);
    const changed = await readFile(memoryFile(root), "utf8");
    assert.match(changed, /Host is git\.example\.test with port 22\./);

    failure(await host.call("memory_update", { id, find: "", replace: "x" }), /find must not be empty/);
    failure(await host.call("memory_update", { id, find: "Host" }), /Give either content or both find and replace\./);
    failure(await host.call("memory_update", { id, content: "Content", find: "Host", replace: "X" }), /Give either content or both find and replace\./);
    failure(await host.call("memory_update", { id, find: "missing", replace: "x" }), /No match.*nothing changed/i);
    failure(await host.call("memory_update", { id, find: "o", replace: "x" }), /2 times.*context.*Nothing changed/is);
    failure(await host.call("memory_update", { id, find: "Host", replace: "two\nlines" }), /single line|newline/i);
    failure(await host.call("memory_update", { id, find: "Host\n", replace: "x" }), /single line|newline/i);
    failure(await host.call("memory_update", { id, find: "Host", replace: "x".repeat(310) }), /too long/);
    assert.equal(await readFile(memoryFile(root), "utf8"), changed);
    assert.match(success(await host.call("memory_update", { id, find: "git.example.test", replace: "git.example.test" })), /unchanged/);
    assert.equal(await readFile(memoryFile(root), "utf8"), changed);

    const noteId = memoId(await host.call("memory_store", { title: "Note refusal topic", content: "Body text", slug: "note-refusal-topic" }));
    failure(await host.call("memory_update", { id: noteId, find: "Body", replace: "Changed" }), /facts only.*content/is);

    success(await host.call("memory_restore", { recoveryId: recovery[1] }));
    assert.equal(await readFile(memoryFile(root), "utf8"), original);
  });

  test("keeps global and local scopes separate", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    await host.call("memory_init");

    success(await host.call("memory_write", { content: "Local fact.", scope: "local" }));
    success(await host.call("memory_write", { content: "Global fact.", scope: "global" }));

    assert.match(await readFile(memoryFile(root), "utf8"), /Local fact/);
    assert.doesNotMatch(await readFile(memoryFile(root), "utf8"), /Global fact/);
    assert.match(await readFile(join(root, "global-memory", "MEMORY.md"), "utf8"), /Global fact/);

    const localOnly = success(await host.call("memory_read", { scope: "local" }));
    assert.match(localOnly, /Local fact/);
    assert.doesNotMatch(localOnly, /Global fact/);
  });
});

describe("forget note metadata", () => {
  test("forget matches a referenced note's metadata, not only the catalogue index", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    success(await host.call("memory_init"));
    const dir = memoryDir(root);
    await mkdir(join(dir, "notes"), { recursive: true });
    await writeFile(memoryFile(root), "<!-- 2026-10-20T10:00Z [aaaaaaaa] -->\n#note [[notes/x.md]] Old title\n");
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

    const forgot = await host.call("memory_forget", { text: "New title" });
    assert.match(success(forgot), /Removed 1/);
    assert.equal(existsSync(join(dir, "notes/x.md")), false);
  });
});

describe("notes", () => {
  test("stores, reads and forgets a note", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");

    const stored = success(await host.call("memory_store", {
      title: "Release process",
      content: "Tag, build, publish.",
      slug: "release-process",
    }));
    const id = stored.match(/Memo ID: ([a-f0-9]{8})/i)![1];
    const rel = stored.match(/Stored note: (notes\/[^\s]+\.md)/)![1];

    const notePath = join(memoryDir(root), rel);
    assert.match(await readFile(notePath, "utf8"), /Tag, build, publish\./);

    assert.match(success(await host.call("memory_read", { id })), /Tag, build, publish\./);
    assert.match(success(await host.call("memory_read", { path: rel })), /Tag, build, publish\./);
    assert.match(success(await host.call("memory_search", { query: "publish" })), /release-process/);

    const forgotten = success(await host.call("memory_forget", { text: "Release process" }));
    assert.equal(existsSync(notePath), false);
    const recovery = forgotten.match(/Recovery id: (\S+)/)![1];
    success(await host.call("memory_restore", { recoveryId: recovery }));
    assert.equal(existsSync(notePath), true);
  });
});

describe("workspace resolution", () => {
  test("follows the session directory, including moves", async () => {
    const first = await workspace();
    const second = await workspace();
    const host = fakeHost(first);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    await host.call("memory_write", { content: "Belongs to the first workspace." });

    host.sessions.set("ses_test", second);
    await host.call("memory_init");
    await host.call("memory_write", { content: "Belongs to the second workspace." });

    assert.match(await readFile(memoryFile(first), "utf8"), /first workspace/);
    assert.doesNotMatch(await readFile(memoryFile(first), "utf8"), /second workspace/);
    assert.match(await readFile(memoryFile(second), "utf8"), /second workspace/);
  });

  test("accepts an explicit root for another workspace", async () => {
    const cwd = await workspace();
    const other = await workspace();
    const host = fakeHost(cwd);
    await adapter.setup(host.ctx);
    await host.call("memory_init", { root: other });
    success(await host.call("memory_write", { content: "Other workspace fact.", root: other }));
    assert.match(await readFile(memoryFile(other), "utf8"), /Other workspace fact/);
    assert.equal(existsSync(memoryFile(cwd)), false);
  });
});

describe("injection", () => {
  test("the system block is frozen per session and changes arrive as reminders", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    await host.call("memory_write", { content: "The build uses pnpm." });

    const first = await host.inject();
    const second = await host.inject();
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.equal(first[0].text, second[0].text);
    assert.match(first[0].text, /^<remember>/);
    assert.match(first[0].text, /The build uses pnpm\./);
    assert.deepEqual(host.synthetics, [], "an unchanged store sends nothing");

    await externalWrite(root, "Tests run with node --test.");
    const refreshed = await host.inject();
    assert.equal(refreshed[0].text, first[0].text, "the head is byte-identical");
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /^<system_reminder>/);
    assert.match(host.synthetics[0], /Tests run with node --test\./);
    assert.doesNotMatch(host.synthetics[0], /The build uses pnpm/, "only the change is sent");

    // The same change is never delivered twice.
    await host.inject();
    assert.equal(host.synthetics.length, 1);

    await externalForget(root, "node --test");
    await host.inject();
    assert.equal(host.synthetics.length, 2);
    assert.match(host.synthetics[1], /Tests run with node --test\./);
  });

  test("own writes advance the baseline without echo while external changes remain", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Own-write opencode baseline." });
    const [first] = await host.inject();
    assert.match(first.text, /Own-write opencode baseline\./);
    assert.equal(host.synthetics.length, 0);

    success(await host.call("memory_write", { content: "Own opencode write." }));
    await host.inject();
    assert.equal(host.synthetics.length, 0, "own local write does not echo");
    success(await host.call("memory_write", { scope: "global", content: "Own opencode global." }));
    await host.inject();
    assert.equal(host.synthetics.length, 0, "own global write does not echo");

    await externalWrite(root, "External opencode fact.");
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /External opencode fact\./);
    assert.doesNotMatch(host.synthetics[0], /Own opencode (write|global)\./);
  });

  test("a full global read advances the global baseline so it is not re-reported", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { scope: "global", content: "Global read baseline fact." });
    await host.inject();
    assert.equal(host.synthetics.length, 0);

    await externalWrite(root, "Global read changed fact.", "global", globalDir);
    success(await host.call("memory_read", { scope: "global" }));
    await host.inject();
    assert.equal(host.synthetics.length, 0, "the full read already showed the changed global entry");

    await externalWrite(root, "Global read later fact.", "global", globalDir);
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /Global read later fact\./);
  });

  test("an unparseable no-ID global change uses the coarse fallback", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    await mkdir(globalDir, { recursive: true });
    await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(globalDir, "MEMORY.md"), "Global fact alpha\n");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    const [first] = await host.inject();
    assert.match(first.text, /Global fact alpha/);
    assert.deepEqual(host.synthetics, []);

    await writeFile(join(globalDir, "MEMORY.md"), "Global fact alpha changed\n");
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /global memory changed/);
    assert.doesNotMatch(host.synthetics[0], /\+ Global fact|\- Global fact/);
    await host.inject();
    assert.equal(host.synthetics.length, 1);
  });

  test("an indeterminate global read ignores invalid notes but uses coarse fallback for fact changes", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    await mkdir(join(globalDir, "notes"), { recursive: true });
    await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(globalDir, "MEMORY.md"), "Global fact beside a note.\n");
    const notePath = join(globalDir, "notes", "global-note.md");
    await writeFile(notePath, [
      "---",
      'description: "Global note title"',
      'memory-id: "cccc0001"',
      "created-date: 2026-11-01T10:00Z",
      "last-modified-date: 2026-11-01T10:00Z",
      "---",
      "",
      "",
    ].join("\n") + "Body.\n");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    const [first] = await host.inject();
    assert.match(first.text, /Global note title/);

    await writeFile(notePath, "---\nbroken\n---\n");
    await host.inject();
    assert.equal(host.synthetics.length, 0, "invalid note alone is not a global change");
    await writeFile(join(globalDir, "MEMORY.md"), "Global fact beside a note changed.\n");
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /global memory changed/);
    assert.equal(host.synthetics.length, 1);
  });

  test("out-of-session root and migration target writes do not poison own-write suppression", async () => {
    const root = await workspace();
    const other = await workspace();
    const outside = await workspace();
    const legacySource = join(outside, "legacy-src");
    await mkdir(legacySource, { recursive: true });
    await writeFile(join(legacySource, "pi-remember.json"), '{\n  "version": 1\n}\n');
    await writeFile(join(legacySource, "MEMORY.md"),
      "<!-- 2026-10-20T10:00:00Z [aaaaaaaa] -->\nLegacy elsewhere fact.\n");
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Session baseline fact." });
    const [first] = await host.inject();
    assert.match(first.text, /Session baseline fact\./);
    assert.equal(host.synthetics.length, 0);

    success(await host.call("memory_write", { root: other, content: "Other workspace fact." }));
    await host.inject();
    assert.equal(host.synthetics.length, 0);
    const outsideTarget = join(outside, "target-memory");
    assert.match(success(await host.call("memory_migrate", {
      source: legacySource,
      target: outsideTarget,
    })), /Migrated/);
    assert.equal(existsSync(join(outsideTarget, "MEMORY.md")), true);
    await host.inject();
    assert.equal(host.synthetics.length, 0);

    success(await host.call("memory_write", { content: "Session own after outside." }));
    await host.inject();
    assert.equal(host.synthetics.length, 0, "out-of-session writes did not poison session own-write advance");
  });

  test("own root write creating a new nested bank does not echo", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Main baseline fact." });
    const [first] = await host.inject();
    assert.match(first.text, /Main baseline fact\./);

    await mkdir(join(root, "repos", "newbank"), { recursive: true });
    success(await host.call("memory_write", { root: "repos/newbank", content: "First new bank fact." }));
    await host.inject();
    assert.equal(host.synthetics.length, 0, "creating own nested bank does not echo a delta or stale hint");
    assert.match(success(await host.call("memory_status")), /repos\/newbank — 1 fact/);
  });

  test("own nested-root writes do not echo while foreign nested writes still report", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    const nestedDir = join(root, "repos", "petri", ".agents", "memory");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(nestedDir, "MEMORY.md"),
      "<!-- 2026-11-01T10:00:00Z [abcd0000] -->\nPetri fact one.\n");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    const [first] = await host.inject();
    assert.match(first.text, /repos\/petri/);

    success(await host.call("memory_write", { root: "repos/petri", content: "Own nested fact." }));
    await host.inject();
    assert.equal(host.synthetics.length, 0, "own nested write emits no reminder or stale hint");

    const core = await import("@seangle/remember-core");
    core.invalidateNestedScan();
    await core.appendEntry(storePaths("local", nestedDir), "Foreign nested fact.");
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /nested repos\/petri/);
    assert.match(host.synthetics[0], /3 facts/);
    assert.match(host.synthetics[0], /nested repos\/petri: memory revision 2 \(snapshot at 0\)/);
  });

  test("own memory_migrate tool and /memory migrate command do not echo migrated entries", async () => {
    for (const mode of ["tool", "command"] as const) {
      const root = await workspace();
      const globalDir = join(root, "global-memory");
      await mkdir(join(root, ".pi", "memory"), { recursive: true });
      await writeFile(join(root, ".pi", "memory", "pi-remember.json"), '{\n  "version": 1\n}\n');
      await writeFile(join(root, ".pi", "memory", "MEMORY.md"),
        "<!-- 2026-10-20T10:00:00Z [aaaaaaaa] -->\nLegacy migrated fact.\n");
      await mkdir(globalDir, { recursive: true });
      await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
      await writeFile(join(globalDir, "MEMORY.md"),
        "<!-- 2026-11-01T10:00:00Z [bbbbbbbb] -->\nGlobal freeze fact.\n");
      const host = fakeHost(root, { globalDir });
      await adapter.setup(host.ctx);
      const [first] = await host.inject();
      assert.match(first.text, /Global freeze fact\./);

      if (mode === "tool") {
        assert.match(success(await host.call("memory_migrate")), /Migrated/);
      } else {
        await host.command!.execute({ sessionID: "ses_test", prompt: { text: "migrate" } });
        assert.match(host.synthetics.at(-1) ?? "", /Migrated/);
      }
      assert.match(await readFile(memoryFile(root), "utf8"), /Legacy migrated fact\./);
      const before = host.synthetics.length;
      await host.inject();
      assert.equal(host.synthetics.length, before, `own ${mode} migration does not echo`);
    }
  });

  test("a global directory pointing at the local bank is reported once", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: memoryDir(root) });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Shared physical baseline." });
    const [first] = await host.inject();
    assert.equal(first.text.match(/Shared physical baseline\./g)?.length, 1, first.text);
    const read = success(await host.call("memory_read"));
    assert.equal(read.match(/Shared physical baseline\./g)?.length, 1, read);

    await externalWrite(root, "Shared physical later fact.");
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /Shared physical later fact\./);
    assert.doesNotMatch(host.synthetics[0], /global memory changed/);
    assert.doesNotMatch(host.synthetics[0], /global: memory revision/);
  });

  test("structured snapshot keeps whole entries, prioritizes pinned facts, and reports usage", async () => {
    const root = await workspace();
    const time = "2026-11-01T10:00:00Z";
    const noteHeader = (description: string, id: string, modified: string) => [
      "---",
      `description: "${description}"`,
      `memory-id: "${id}"`,
      `created-date: "${time}"`,
      `last-modified-date: "${modified}"`,
      "---",
      "",
      "",
    ].join("\n");
    const localDir = join(root, ".agents", "memory");
    await mkdir(join(localDir, "notes"), { recursive: true });
    await writeFile(join(localDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(localDir, "MEMORY.md"), [
      "<!-- 2026-11-01T10:00Z [aaaa0001] -->",
      "Oldest unpinned local.",
      "<!-- 2026-11-02T10:00Z [aaaa0002] pin -->",
      "Pinned local fact.",
      "<!-- 2026-11-03T10:00Z [aaaa0003] -->",
      "Newer unpinned local.",
      "<!-- 2026-11-04T10:00Z [aaaa0004] -->",
      "Newest unpinned local.",
      "",
    ].join("\n"));
    await writeFile(
      join(localDir, "notes", "2026-11-01-old.md"),
      `${noteHeader("Old local note", "bbbb0001", "2026-11-01T10:00Z")}Old body.\n`,
    );
    await writeFile(
      join(localDir, "notes", "2026-11-02-new.md"),
      `${noteHeader("New local note", "bbbb0002", "2026-11-02T10:00Z")}New body.\n`,
    );
    const globalDir = join(root, "global-memory");
    await mkdir(join(globalDir, "notes"), { recursive: true });
    await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(globalDir, "MEMORY.md"), [
      "<!-- 2026-11-01T10:00Z [cccc0001] -->",
      "Global first fact.",
      "<!-- 2026-11-02T10:00Z [cccc0002] pin -->",
      "Global pinned fact.",
      "",
    ].join("\n"));

    const host = fakeHost(root, {
      globalDir,
      injectFactsEntriesLocal: 2,
      injectNotesEntriesLocal: 1,
      injectFactsEntriesGlobal: 1,
    });
    await adapter.setup(host.ctx);
    const [system] = await host.inject();
    assert.match(system.text, /^<remember>/);
    assert.match(system.text, /## Global memory/);
    assert.match(system.text, /## Project memory \(opencode-remember-[^)]+\)/);
    assert.match(system.text, /### Facts/);
    assert.match(system.text, /### Note titles/);
    const pinnedIndex = system.text.indexOf("Pinned local fact.");
    const newestIndex = system.text.indexOf("Newest unpinned local.");
    assert.ok(pinnedIndex >= 0 && newestIndex > pinnedIndex);
    assert.doesNotMatch(system.text, /Newer unpinned local\./);
    assert.doesNotMatch(system.text, /Oldest unpinned local\./);
    assert.doesNotMatch(system.text, /aaaa0003/);
    assert.match(system.text, /\[2 older facts not shown: memory_read\(\{query\}\)\]/);
    assert.match(system.text, /- \[bbbb0002\] \[\[notes\/2026-11-02-new\.md\]\] New local note/);
    assert.doesNotMatch(system.text, /bbbb0001/);
    assert.match(system.text, /\[1 older note not shown: memory_read\(\{query\}\)\]/);
    assert.match(system.text, /Global pinned fact\./);
    assert.doesNotMatch(system.text, /Global first fact\./);
    assert.doesNotMatch(system.text, /New body\./, "note bodies stay on disk");

    const status = success(await host.call("memory_status"));
    assert.match(status, /snapshot usage: global facts 1\/2 \(omitted 1\), global notes 0\/0, local facts 2\/4 \(omitted 2\), local notes 1\/2 \(omitted 1\)/);
    assert.match(status, /4\/8 entries shown, 4 omitted, truncated/);
    assert.match(status, /effective facts\/notes chars global 3000\/3000, local 3000\/3000, nested 600; entries global 1\/8, local 2\/1, nested 6/);
  });

  test("tiny positive budget shows a bounded overflow cue for existing memory", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory"), injectCharsGlobal: 1, injectCharsLocal: 1 });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Existing fact hidden by a tiny budget." });
    const [system] = await host.inject();
    assert.equal(system.text, SNAPSHOT_OVERFLOW_TEXT);
    assert.match(system.text, /configured snapshot budget/);
  });

  test("nested banks are listed in the snapshot, not merged into it", async () => {
    const root = await workspace();
    await mkdir(join(root, "repos", "petri", ".agents", "memory"), { recursive: true });
    await writeFile(join(root, "repos", "petri", ".agents", "memory", "remember.json"), '{"version":1}\n');
    await writeFile(join(root, "repos", "petri", ".agents", "memory", "MEMORY.md"), "child fact\n");
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    await host.call("memory_write", { content: "Parent fact." });

    const [system] = await host.inject();
    assert.match(system.text, /## Nested workspace memory/);
    assert.match(system.text, /- repos\/petri \(.+repos\/petri\) — 1 fact, 0 notes/);
    assert.doesNotMatch(system.text, /child fact/);
    assert.match(success(await host.call("memory_status", {})), /nested: 1 bank\(s\) below/);
  });

  test("an intermediate invalid global note header emits no global-changed line", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    const noteHeader = (description: string, id: string) => [
      "---",
      `description: "${description}"`,
      `memory-id: "${id}"`,
      "created-date: 2026-11-01T10:00Z",
      "last-modified-date: 2026-11-01T10:00Z",
      "---",
      "",
      "",
    ].join("\n");
    await mkdir(join(globalDir, "notes"), { recursive: true });
    await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(globalDir, "MEMORY.md"), "Global fact beside a note.\n");
    const notePath = join(globalDir, "notes", "global-note.md");
    await writeFile(notePath, `${noteHeader("Global note title", "cccc0001")}Body.\n`);
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    const [first] = await host.inject();
    assert.match(first.text, /Global note title/);
    const original = await readFile(notePath, "utf8");

    await writeFile(notePath, "---\nbroken\n---\n");
    await host.inject();
    assert.equal(host.synthetics.length, 0, "an invalid global note is not a global memory change");
    await writeFile(notePath, original);
    await host.inject();
    assert.equal(host.synthetics.length, 0, "restoring the global note does not emit a second change");
  });

  test("injects an empty-store cue before local memory is initialized", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    const [system] = await host.inject();
    assert.equal(system.text, EMPTY_SNAPSHOT_TEXT);
  });

  test("an initialized but empty store gets no cue", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    assert.deepEqual(await host.inject(), []);
  });

  test("honors autoInject: false", async () => {
    const root = await workspace();
    const host = fakeHost(root, { autoInject: false });
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    await host.call("memory_write", { content: "Not injected." });
    assert.deepEqual(await host.inject(), []);
  });

  test("offers a legacy migration once per session", async () => {
    const root = await workspace();
    await mkdir(join(root, ".pi", "memory"), { recursive: true });
    await writeFile(join(root, ".pi", "memory", "pi-remember.json"), '{\n  "version": 1\n}\n');
    await writeFile(join(root, ".pi", "memory", "MEMORY.md"), "\n<!-- 2026-10-20T10:00:00Z [aaaaaaaa] -->\nLegacy fact.\n");

    const host = fakeHost(root);
    await adapter.setup(host.ctx);

    const first = await host.inject();
    assert.equal(first.length, 1);
    assert.match(first[0].text, /<remember-migration>/);
    // The notice is offered once; the empty-store cue may still follow it.
    for (const later of await host.inject()) assert.doesNotMatch(later.text, /<remember-migration>/);

    const otherSession = await host.inject("ses_other");
    assert.equal(otherSession.length, 0, "unknown sessions fail closed");
  });
});

describe("migrate and status", () => {
  test("migrates a legacy store and reports status", async () => {
    const root = await workspace();
    await mkdir(join(root, ".pi", "memory"), { recursive: true });
    await writeFile(join(root, ".pi", "memory", "pi-remember.json"), '{\n  "version": 1\n}\n');
    await writeFile(join(root, ".pi", "memory", "MEMORY.md"), "\n<!-- 2026-10-20T10:00:00Z [aaaaaaaa] -->\nLegacy fact.\n");

    const host = fakeHost(root);
    await adapter.setup(host.ctx);

    const dry = success(await host.call("memory_migrate", { dryRun: true }));
    assert.match(dry, /Dry run/);
    assert.equal(existsSync(memoryFile(root)), false);

    assert.match(success(await host.call("memory_migrate")), /1 fact/);
    assert.match(await readFile(memoryFile(root), "utf8"), /Legacy fact/);

    const status = success(await host.call("memory_status"));
    assert.match(status, /local: .*1 facts/);
  });

  test("/memory status and /memory migrate reply without a model turn", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    await host.call("memory_init");
    await host.call("memory_write", { content: "Something durable." });

    await host.command!.execute({ sessionID: "ses_test", prompt: { text: "" } });
    assert.match(host.synthetics.at(-1)!, /local: .*1 facts/);

    await host.command!.execute({ sessionID: "ses_test", prompt: { text: "migrate" } });
    assert.match(host.synthetics.at(-1)!, /No legacy memory store/);

    await host.command!.execute({ sessionID: "ses_test", prompt: { text: "bogus" } });
    assert.match(host.synthetics.at(-1)!, /Usage: \/memory/);
  });
});

describe("facts: similar warning and supersedes", () => {
  test("uses consistent schemas, similar output, links, read markers, and status", async () => {
    const root = await workspace();
    const host = fakeHost(root);
    await adapter.setup(host.ctx);
    const write = host.tools.get("memory_write")!.input.properties!;
    assert.equal(write.supersedes?.type, "array");
    assert.equal((write.supersedes as { items?: JsonSchema } | undefined)?.items?.type, "string");
    assert.equal(host.tools.get("memory_update")!.input.properties!.supersedes?.type, "array");

    const first = await host.call("memory_write", { content: "Deploy target is production server." });
    const oldId = memoId(first);
    const second = await host.call("memory_write", { content: "Deploy target is staging server." });
    const secondText = success(second);
    assert.match(secondText, /Similar fact\(s\) already in local memory/);
    assert.ok(secondText.includes(`[${oldId}]`), secondText);
    assert.match(secondText, /memory_update/);
    assert.match(secondText, /supersedes/);
    const newId = /Memo ID: ([a-f0-9]{8})/i.exec(secondText)![1];

    const updated = await host.call("memory_update", { id: newId, supersedes: [oldId] });
    assert.match(success(updated), /Updated memo/);
    assert.match(await readFile(memoryFile(root), "utf8"), new RegExp(`\\[${newId}\\] supersedes ${oldId}`));
    assert.match(success(await host.call("memory_read", { id: oldId })), new RegExp(`Superseded by \\[${newId}\\]\\.`));
    assert.match(success(await host.call("memory_read", { id: newId })), new RegExp(`Supersedes \\[${oldId}\\]\\.`));
    assert.match(success(await host.call("memory_status")), /1 superseded/);

    failure(await host.call("memory_write", { content: "Bad link fact.", supersedes: "nope" }), /array/);
    failure(await host.call("memory_write", { content: "Bad link fact.", supersedes: ["ffffffff"] }), /not found as an existing fact/);
    const note = await host.call("memory_store", { title: "Deploy runbook notes", content: "Body", slug: "deploy-runbook" });
    const noteId = memoId(note);
    failure(await host.call("memory_write", { content: "Bad link fact.", supersedes: [noteId] }), /is a note/);
    failure(await host.call("memory_update", { id: newId, supersedes: [newId] }), /cannot supersede itself/);
    failure(await host.call("memory_update", { id: noteId, supersedes: [oldId] }), /Notes cannot carry supersedes/);

    const forgot = await host.call("memory_forget", { text: oldId });
    const forgetText = success(forgot);
    assert.match(forgetText, /Removed 1/);
    const forgetRecovery = /Recovery id: ([a-f0-9]{8})/i.exec(forgetText)![1];
    assert.match(success(await host.call("memory_read", { id: newId })), new RegExp(`Supersedes \\[${oldId}\\]\\.`));
    assert.doesNotMatch(await readFile(memoryFile(root), "utf8"), /Deploy target is production server\./);
    assert.match(success(await host.call("memory_forget", { text: oldId })), /No entries matching/);
    assert.match(success(await host.call("memory_restore", { recoveryId: forgetRecovery })), /Restored 1/);
  });
});

describe("project root policy", () => {
  async function conformance(t: TestContext, options: Record<string, unknown> = {}) {
    if (!(await gitAvailable())) {
      t.skip("git is not available for conformance fixture setup");
      return null;
    }
    const base = await workspace();
    const { paths } = await createProjectRootConformanceFixture(base);
    const globalDir = typeof options.globalDir === "string" ? options.globalDir : join(base, "global-store");
    const host = fakeHost(paths.repo!, { ...options, globalDir });
    await adapter.setup(host.ctx);
    return { host, paths, base, globalDir };
  }

  test("repo-shared maps repo, subdirectory and linked worktree; advertises absolute nested roots", async (t) => {
    const setup = await conformance(t);
    if (!setup) return;
    const { host: configured, paths, globalDir } = setup;
    const repoMemory = join(paths.repo!, ".agents", "memory");
    const wtMemory = join(paths.repoWt!, ".agents", "memory");
    const wtBefore = await readFile(join(wtMemory, "MEMORY.md"));

    configured.sessions.set("ses_test", paths.repoSub!);
    const status = success(await configured.call("memory_status", {}));
    assert.ok(status.includes(`local: ${join(repoMemory, "MEMORY.md")}`), status);
    assert.match(status, /2 facts/);
    const read = success(await configured.call("memory_read", { scope: "local" }));
    assert.match(read, /Repository fact one/);
    assert.doesNotMatch(read, /Isolated worktree fact/);

    // Explicit subdirectory follows repo-shared; explicit worktree root stays itself.
    assert.match(success(await configured.call("memory_write", {
      root: paths.repoSub!,
      content: "Explicit subdirectory fact.",
    })), /Saved to local memory/);
    assert.match(await readFile(join(repoMemory, "MEMORY.md"), "utf8"), /Explicit subdirectory fact/);
    assert.doesNotMatch(await readFile(join(wtMemory, "MEMORY.md"), "utf8"), /Explicit subdirectory fact/);
    const wtRead = success(await configured.call("memory_read", { root: paths.repoWt!, scope: "local" }));
    assert.match(wtRead, /Isolated worktree fact/);
    assert.doesNotMatch(wtRead, /Repository fact one/);

    // Session inside the linked worktree maps canonical and reports both paths.
    configured.sessions.set("ses_test", paths.repoWt!);
    const wtStatus = success(await configured.call("memory_status", {}));
    assert.ok(wtStatus.includes(join(repoMemory, "MEMORY.md")), wtStatus);
    assert.match(wtStatus, /warning: .*ignored by the repo-shared policy/);
    assert.ok(wtStatus.includes(wtMemory), wtStatus);
    assert.ok(wtStatus.includes(`canonical project bank is ${repoMemory}`), wtStatus);
    assert.deepEqual(await readFile(join(wtMemory, "MEMORY.md")), wtBefore);

    // Snapshot advertises absolute canonical nested roots; advertised root reads the bank.
    configured.sessions.set("ses_test", paths.repoSub!);
    const [system] = await configured.inject();
    assert.match(system.text, /## Nested workspace memory/);
    assert.ok(system.text.includes(`repos/nested (${paths.nestedRepo})`), system.text);
    assert.ok(system.text.includes(`tools/bank (${paths.nestedNonGit})`), system.text);
    assert.doesNotMatch(system.text, /\bwt \(/);
    assert.match(success(await configured.call("memory_read", { root: paths.nestedRepo!, scope: "local" })), /Nested repository fact/);
    assert.match(success(await configured.call("memory_read", { root: paths.nestedNonGit!, scope: "local" })), /Non-Git bank fact one/);

    // Relative explicit roots from repo and repo/sub reach the exact nested banks.
    configured.sessions.set("ses_test", paths.repo!);
    assert.match(success(await configured.call("memory_read", { root: "repos/nested", scope: "local" })), /Nested repository fact/);
    assert.match(success(await configured.call("memory_read", { root: "tools/bank", scope: "local" })), /Non-Git bank fact one/);
    configured.sessions.set("ses_test", paths.repoSub!);
    assert.match(success(await configured.call("memory_read", { root: "../../repos/nested", scope: "local" })), /Nested repository fact/);
    assert.match(success(await configured.call("memory_read", { root: "../../tools/bank", scope: "local" })), /Non-Git bank fact two/);

    // Global path stays independent of project root resolution.
    assert.match(success(await configured.call("memory_write", { scope: "global", content: "Shared global fact." })), /Saved to global memory/);
    configured.sessions.set("ses_test", paths.repoWt!);
    assert.match(success(await configured.call("memory_read", { scope: "global" })), /Shared global fact/);
    assert.match(await readFile(join(globalDir, "MEMORY.md"), "utf8"), /Shared global fact/);
  });

  test("policy switch keeps a linked worktree isolated and directory uses the target", async (t) => {
    const isolated = await conformance(t, { projectRootPolicy: "worktree-isolated" });
    if (!isolated) return;
    const { host, paths } = isolated;
    host.sessions.set("ses_test", paths.repoWt!);
    const status = success(await host.call("memory_status", {}));
    assert.ok(status.includes(`local: ${join(paths.repoWt!, ".agents", "memory", "MEMORY.md")}`), status);
    assert.match(status, /projectRootPolicy=worktree-isolated/);
    assert.match(success(await host.call("memory_read", { scope: "local" })), /Isolated worktree fact/);
    assert.doesNotMatch((await host.inject())[0].text, /warning: .*ignored by/);
    host.sessions.set("ses_test", paths.repo!);
    assert.ok((await host.inject())[0].text.includes(`wt (${paths.repoWt})`));

    const directory = await conformance(t, { projectRootPolicy: "directory" });
    if (!directory) return;
    const { host: dirHost, paths: dirPaths } = directory;
    dirHost.sessions.set("ses_test", dirPaths.repoSub!);
    assert.match(success(await dirHost.call("memory_write", { content: "Directory policy fact." })), /Saved to local memory/);
    assert.match(await readFile(memoryFile(dirPaths.repoSub!), "utf8"), /Directory policy fact/);
    assert.doesNotMatch(await readFile(memoryFile(dirPaths.repo!), "utf8"), /Directory policy fact/);
  });

  test("existing banks remain byte-identical and resolution creates nothing", async (t) => {
    const setup = await conformance(t);
    if (!setup) return;
    const { host, paths } = setup;
    const files = [
      join(paths.repo!, ".agents", "memory", "MEMORY.md"),
      join(paths.repoWt!, ".agents", "memory", "MEMORY.md"),
      join(paths.nestedRepo!, ".agents", "memory", "MEMORY.md"),
      join(paths.nestedNonGit!, ".agents", "memory", "MEMORY.md"),
    ];
    const before = await Promise.all(files.map((file) => readFile(file)));
    host.sessions.set("ses_test", paths.repoWt!);
    await host.call("memory_status", {});
    await host.call("memory_read", { scope: "local" });
    await host.inject();
    for (let index = 0; index < files.length; index++) {
      assert.deepEqual(await readFile(files[index]), before[index], `${files[index]} stays byte-identical`);
    }
    assert.equal(existsSync(join(paths.repoSub!, ".agents")), false);
    assert.equal(existsSync(join(paths.plain!, ".agents")), false);
  });

  test("configuration rejects an unknown project root policy", async () => {
    const contextUrl = packageRoot
      ? pathToFileURL(join(packageRoot, "node_modules/@seangle/opencode-remember/dist/context.js")).href
      : new URL("../src/context.ts", import.meta.url).href;
    const { loadConfig, snapshotBudgets } = await import(contextUrl);
    assert.equal(loadConfig({}).projectRootPolicy, "repo-shared");
    assert.equal(loadConfig({ projectRootPolicy: "directory" }).projectRootPolicy, "directory");
    assert.throws(
      () => loadConfig({ projectRootPolicy: "bogus" }),
      /Unknown project root policy: "bogus"/,
    );
    const mapped = snapshotBudgets(loadConfig({
      injectCharsLocal: 900,
      injectCharsFactsLocal: 150,
      injectFactsEntriesLocal: 2,
      injectNotesEntriesLocal: 1,
      injectEntriesNested: 3,
    }));
    assert.equal(mapped.local.facts.maxChars, 150);
    assert.equal(mapped.local.notes.maxChars, 900, "unset section cap keeps the scope cap");
    assert.equal(mapped.local.facts.maxEntries, 2);
    assert.equal(mapped.local.notes.maxEntries, 1);
    assert.equal(mapped.nested.maxEntries, 3);
    assert.equal(snapshotBudgets(loadConfig({})).nested.maxChars, 600);

    const invalid = snapshotBudgets(loadConfig({
      injectCharsGlobal: 0,
      injectCharsLocal: -5,
      injectCharsNested: 0.5,
      injectCharsFactsLocal: -1,
      injectFactsEntriesLocal: 0.5,
      injectNotesEntriesLocal: 0,
      injectEntriesNested: 0,
    }));
    assert.equal(invalid.global.facts.maxChars, 3000);
    assert.equal(invalid.local.facts.maxChars, 3000);
    assert.equal(invalid.local.notes.maxChars, 3000);
    assert.equal(invalid.local.facts.maxEntries, 8);
    assert.equal(invalid.local.notes.maxEntries, 8);
    assert.equal(invalid.nested.maxChars, 600);
    assert.equal(invalid.nested.maxEntries, 6);

    const floored = snapshotBudgets(loadConfig({
      injectCharsLocal: 1.9,
      injectCharsFactsLocal: 2.9,
      injectFactsEntriesLocal: 2.9,
      injectNotesEntriesLocal: 0.5,
      injectCharsNested: 0.5,
    }));
    assert.equal(floored.local.facts.maxChars, 2);
    assert.equal(floored.local.notes.maxChars, 1, "notes keep the floored scope cap");
    assert.equal(floored.local.facts.maxEntries, 2);
    assert.equal(floored.local.notes.maxEntries, 8);
    assert.equal(floored.nested.maxChars, 600);
  });

  test("explicit worktree and existing subdirectory roots keep their own nested scan", async (t) => {
    const setup = await conformance(t);
    if (!setup) return;
    const { host, paths } = setup;
    await writeConformanceBank(join(paths.repoWt!, "repos", "wt-bank"), ["Worktree nested fact."]);
    await writeConformanceBank(paths.repoSub!, ["Subdirectory bank fact."]);
    await writeConformanceBank(join(paths.repoSub!, "child-bank"), ["Subdirectory child fact."]);
    host.sessions.set("ses_test", paths.repo!);

    const wtStatus = success(await host.call("memory_status", { root: paths.repoWt! }));
    assert.ok(wtStatus.includes(`local: ${join(paths.repoWt!, ".agents", "memory", "MEMORY.md")}`), wtStatus);
    assert.ok(wtStatus.includes(`below ${paths.repoWt}`), wtStatus);
    assert.ok(wtStatus.includes("repos/wt-bank"), wtStatus);
    assert.doesNotMatch(wtStatus, /repos\/nested/);
    assert.doesNotMatch(wtStatus, /tools\/bank/);

    const subStatus = success(await host.call("memory_status", { root: paths.repoSub! }));
    assert.ok(subStatus.includes(`local: ${join(paths.repoSub!, ".agents", "memory", "MEMORY.md")}`), subStatus);
    assert.ok(subStatus.includes(`below ${paths.repoSub}`), subStatus);
    assert.ok(subStatus.includes("child-bank"), subStatus);
    assert.doesNotMatch(subStatus, /repos\/nested/);
    assert.doesNotMatch(subStatus, /tools\/bank/);
    assert.match(success(await host.call("memory_read", { root: paths.repoSub!, scope: "local" })), /Subdirectory bank fact/);

    host.sessions.set("ses_test", paths.repoSub!);
    const shadowed = success(await host.call("memory_status", {}));
    assert.match(shadowed, /warning: existing subdirectory memory bank/);
    assert.match(shadowed, /worktree-isolated does not keep subdirectory banks/);
    assert.match(shadowed, /directory project-root policy/);
    assert.match(shadowed, /memory_migrate only converts legacy \.pi\/memory/);
  });
});

describe("store revisions and stale hints", () => {
  const readRevision = async (dir: string): Promise<number> => {
    const core = await import("@seangle/remember-core");
    return core.readStoreRevision({ dir });
  };

  test("status shows revision per bank; reads and no-ops create no sidecar; mutations bump once", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);

    const initial = success(await host.call("memory_status"));
    assert.match(initial, /local: .*revision 0/);
    assert.match(initial, /global: .*revision 0/);
    assert.equal(existsSync(join(memoryDir(root), ".revision")), false);
    assert.equal(existsSync(join(globalDir, ".revision")), false);
    success(await host.call("memory_read"));
    success(await host.call("memory_write", { content: "  " }));
    success(await host.call("memory_forget", { text: "no such entry" }));
    assert.equal(existsSync(join(memoryDir(root), ".revision")), false);

    await host.call("memory_init");
    assert.equal(await readRevision(memoryDir(root)), 0);
    const written = await host.call("memory_write", { content: "Revision fact." });
    const id = memoId(written);
    assert.equal(await readRevision(memoryDir(root)), 1);
    assert.equal(await readFile(join(memoryDir(root), ".revision"), "utf8"), "1\n");
    success(await host.call("memory_write", { content: "Revision fact." }));
    assert.equal(await readRevision(memoryDir(root)), 1);
    success(await host.call("memory_update", { id, content: "Revision fact edited." }));
    assert.equal(await readRevision(memoryDir(root)), 2);
    const note = await host.call("memory_store", { title: "Revision note", content: "Body.", slug: "revision-note" });
    assert.equal(await readRevision(memoryDir(root)), 3);
    const forgot = await host.call("memory_forget", { text: "Revision note" });
    const recovery = textOf(forgot).match(/Recovery id: ([a-f0-9]{8})/i)![1];
    assert.equal(await readRevision(memoryDir(root)), 4);
    success(await host.call("memory_restore", { recoveryId: recovery }));
    assert.equal(await readRevision(memoryDir(root)), 5);
    success(await host.call("memory_write", { scope: "global", content: "Global revision fact." }));
    assert.equal(await readRevision(globalDir), 1);
    const status = success(await host.call("memory_status"));
    assert.match(status, /local: .*revision 5/);
    assert.match(status, /global: .*revision 1/);
    assert.equal(existsSync(join(memoryDir(root), ".lock")), false);
    assert.ok(memoId(note));
  });

  test("concurrent adapter mutations serialize through the core store lock", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    const writes = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      host.call("memory_write", { content: `Concurrent opencode fact ${index}.` })));
    for (const result of writes) assert.match(success(result), /Saved to local memory/);
    assert.equal(await readRevision(memoryDir(root)), 5);
    assert.equal(existsSync(join(memoryDir(root), ".lock")), false);
  });

  test("frozen prompt stays byte-identical; one bounded stale hint reaches the tail and clears", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Baseline opencode fact." });
    const [first] = await host.inject();
    assert.match(first.text, /Baseline opencode fact\./);
    assert.deepEqual(host.synthetics, []);

    await externalWrite(root, "Later opencode fact.");
    const [frozen] = await host.inject();
    assert.equal(frozen.text, first.text, "the frozen head stays byte-identical");
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /^<system_reminder>/);
    assert.match(host.synthetics[0], /Later opencode fact\./);
    assert.match(host.synthetics[0], /local: memory revision 2 \(snapshot at 1\)/);
    assert.ok(host.synthetics[0].length <= 900);
    await host.inject();
    assert.equal(host.synthetics.length, 1, "a delivered hint is not repeated");

    const core = await import("@seangle/remember-core");
    await core.writeStoreRevision({ dir: memoryDir(root) }, 3);
    await host.inject();
    assert.equal(host.synthetics.length, 2);
    assert.match(host.synthetics[1], /local: memory revision 3 \(snapshot at 1\)/);
    await host.inject();
    assert.equal(host.synthetics.length, 2);

    await core.writeStoreRevision({ dir: memoryDir(root) }, 4);
    success(await host.call("memory_read"));
    const [afterRead] = await host.inject();
    assert.equal(afterRead.text, first.text);
    assert.equal(host.synthetics.length, 2, "a read clears the pending stale hint");
  });

  test("global and nested bank revisions surface in status and stale hints", async () => {
    const root = await workspace();
    const globalDir = join(root, "global-memory");
    await mkdir(join(root, "repos", "petri", ".agents", "memory"), { recursive: true });
    await writeFile(join(root, "repos", "petri", ".agents", "memory", "remember.json"), '{"version":1}\n');
    await writeFile(join(root, "repos", "petri", ".agents", "memory", "MEMORY.md"), "Nested opencode fact.\n");
    const host = fakeHost(root, { globalDir });
    await adapter.setup(host.ctx);
    const status = success(await host.call("memory_status"));
    assert.match(status, /repos\/petri — 1 fact, 0 notes, \d+ bytes .*revision 0/);
    await host.call("memory_write", { content: "Parent opencode fact." });
    const [first] = await host.inject();
    await externalWrite(root, "Global opencode fact.", "global", globalDir);
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.match(host.synthetics[0], /global: memory revision 1 \(snapshot at 0\)/);
    assert.match(host.synthetics[0], /\+ \[[a-f0-9]{8}\] Global opencode fact\./);
    assert.doesNotMatch(host.synthetics[0], /global memory changed/);

    const core = await import("@seangle/remember-core");
    await core.writeStoreRevision({ dir: join(root, "repos", "petri", ".agents", "memory") }, 1);
    const [stillFrozen] = await host.inject();
    assert.equal(stillFrozen.text, first.text);
    assert.equal(host.synthetics.length, 2);
    assert.match(host.synthetics[1], /nested repos\/petri: memory revision 1 \(snapshot at 0\)/);
    assert.match(success(await host.call("memory_status")), /repos\/petri — \d+ facts?, 0 notes, \d+ bytes .*revision 1/);
  });
});

describe("stale hints: retries, observed reads, malformed revisions, nested consistency", () => {
  const hintLabels = (text: string): string[] => text.split("\n")
    .map((line) => /^(local|global|nested [^:]+): memory revision /.exec(line)?.[1])
    .filter((label): label is string => label !== undefined);

  test("many banks deliver whole hint lines across retries and acknowledge only delivered banks", async () => {
    const root = await workspace();
    const nests = ["a", "b", "c", "d"];
    for (const name of nests) {
      const dir = join(root, "repos", name, ".agents", "memory");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "remember.json"), '{"version":1}\n');
      await writeFile(join(dir, "MEMORY.md"), `Nested ${name} fact.\n`);
    }
    const host = fakeHost(root, { globalDir: join(root, "global-memory"), deltaChars: 260 });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "OpenCode budget baseline." });
    const [first] = await host.inject();
    const core = await import("@seangle/remember-core");
    await core.writeStoreRevision({ dir: memoryDir(root) }, 2);
    await core.writeStoreRevision({ dir: join(root, "global-memory") }, 1);
    for (const name of nests) {
      await core.writeStoreRevision({ dir: join(root, "repos", name, ".agents", "memory") }, 1);
    }
    const seen = new Set<string>();
    let rounds = 0;
    while (rounds < 12) {
      rounds++;
      const deliveredBefore = host.synthetics.length;
      const [system] = await host.inject();
      assert.equal(system.text, first.text, "head stays byte-identical");
      if (host.synthetics.length === deliveredBefore) {
        assert.equal(seen.size, 6, "a quiet request means every bank was delivered");
        break;
      }
      assert.equal(host.synthetics.length, deliveredBefore + 1);
      const reminder = host.synthetics.at(-1)!;
      assert.ok(reminder.length <= 260, `${reminder.length} chars`);
      for (const line of reminder.split("\n")) {
        if (line.startsWith("<system_reminder>") || line === "</system_reminder>" || line === "") continue;
        assert.match(line, /^(local|global|nested [^:]+): memory revision \d+ \(snapshot at \d+\); re-read memory with memory_read or memory_status\.$/);
        for (const label of hintLabels(line)) seen.add(label);
      }
    }
    assert.deepEqual([...seen].sort(), [
      "local", "global", ...nests.map((name) => `nested repos/${name}`),
    ].sort());
    const deliveredCount = host.synthetics.length;
    await host.inject();
    assert.equal(host.synthetics.length, deliveredCount, "nothing remains after all banks were acknowledged");
    assert.ok(rounds > 2);
  });

  test("successful reads clear only observed banks; alternate root, failed reads and later changes stay pending", async () => {
    const root = await workspace();
    const other = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "OpenCode read baseline." });
    const [first] = await host.inject();
    const core = await import("@seangle/remember-core");
    await core.writeStoreRevision({ dir: memoryDir(root) }, 2);
    await core.writeStoreRevision({ dir: join(root, "global-memory") }, 1);

    success(await host.call("memory_read", { scope: "global" }));
    await host.inject();
    assert.equal(host.synthetics.length, 1);
    assert.deepEqual(hintLabels(host.synthetics[0]), ["local"]);

    await core.writeStoreRevision({ dir: memoryDir(root) }, 3);
    await mkdir(join(other, ".agents", "memory"), { recursive: true });
    await writeFile(join(other, ".agents", "memory", "remember.json"), '{"version":1}\n');
    await writeFile(join(other, ".agents", "memory", "MEMORY.md"), "Other fact.\n");
    await core.writeStoreRevision({ dir: join(other, ".agents", "memory") }, 3);
    success(await host.call("memory_read", { root: other, scope: "local" }));
    await host.inject();
    assert.equal(host.synthetics.length, 2);
    assert.match(host.synthetics[1], /local: memory revision 3 \(snapshot at 1\)/);

    success(await host.call("memory_read", { scope: "local" }));
    await host.inject();
    assert.equal(host.synthetics.length, 2, "observed local read clears the pending hint");
    const [head] = await host.inject();
    assert.equal(head.text, first.text);

    await core.writeStoreRevision({ dir: memoryDir(root) }, 4);
    success(await host.call("memory_read", { scope: "local" }));
    await core.writeStoreRevision({ dir: memoryDir(root) }, 5);
    await host.inject();
    assert.equal(host.synthetics.length, 3);
    assert.match(host.synthetics[2], /local: memory revision 5 \(snapshot at 1\)/);

    await core.writeStoreRevision({ dir: memoryDir(root) }, 6);
    const failed = await host.call("memory_read", { path: "notes/does-not-exist.md" });
    failure(failed, /Note not found/);
    await host.inject();
    assert.equal(host.synthetics.length, 4);
    assert.match(host.synthetics[3], /local: memory revision 6 \(snapshot at 1\)/);
  });

  test("malformed revision sidecars report errors and do not inject a false empty snapshot", async () => {
    const root = await workspace();
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    await host.call("memory_write", { content: "Healthy OpenCode fact." });
    const [first] = await host.inject();
    await writeFile(join(memoryDir(root), ".revision"), "broken\n");
    const status = await host.call("memory_status");
    failure(status, /Malformed .*revision|Malformed \.revision/i);
    const failedRead = await host.call("memory_read");
    failure(failedRead, /Malformed .*revision|Malformed \.revision/i);
    assert.deepEqual(await host.inject(), [], "malformed revision skips injection instead of an empty store");
    assert.equal(await readFile(join(memoryDir(root), ".revision"), "utf8"), "broken\n");
    await writeFile(join(memoryDir(root), ".revision"), "1\n");
    const [restored] = await host.inject();
    assert.equal(restored.text, first.text);
  });

  test("nested status counts and revision come from the same consistent read; malformed nested revision errors", async () => {
    const root = await workspace();
    const nestedDir = join(root, "repos", "petri", ".agents", "memory");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "remember.json"), '{"version":1}\n');
    await writeFile(join(nestedDir, "MEMORY.md"), "Nested baseline.\n");
    const host = fakeHost(root, { globalDir: join(root, "global-memory") });
    await adapter.setup(host.ctx);
    assert.match(success(await host.call("memory_status")), /repos\/petri — 1 fact, 0 notes, \d+ bytes .*revision 0/);
    success(await host.call("memory_write", { root: "repos/petri", content: "Nested second fact." }));
    const status = success(await host.call("memory_status"));
    assert.match(status, /repos\/petri — 2 facts, 0 notes, \d+ bytes .*revision 1/);
    await writeFile(join(nestedDir, ".revision"), "bad\n");
    failure(await host.call("memory_status"), /nested:.*Malformed|Malformed.*\.revision/is);
  });
});
