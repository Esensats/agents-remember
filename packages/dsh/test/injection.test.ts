import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const coreSource = new URL("../../core/src/index.ts", import.meta.url).href;
const migratorsSource = new URL("../../migrators/src/index.ts", import.meta.url).href;
const stub = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const modules = new Map([
  ["@deepseek-ai/schemastery", stub(`
    const schema = () => { const item = {}; item.default = () => item; item.min = () => item; item.step = () => item; return item; };
    const z = { string: schema, number: schema, boolean: schema, union: schema, const: schema, object: schema };
    export default z;
  `)],
  ["@deepseek-ai/dsh-tools", stub("export const defineTool = value => value;")],
  ["@deepseek-ai/dsh-llm", stub("export const createUserMessage = value => value;")],
  ["@deepseek-ai/dsh-commands/brand", stub("export const CommandDefinitionId = value => value;")],
  ["@deepseek-ai/dsh-home-paths", stub('export function resolveDshHome() { return "/tmp/dsh-home-stub"; }')],
]);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@seangle/remember-core") return { url: coreSource, shortCircuit: true };
    if (specifier === "@seangle/remember-migrators") return { url: migratorsSource, shortCircuit: true };
    const url = modules.get(specifier);
    return url === undefined ? nextResolve(specifier, context) : { url, shortCircuit: true };
  },
});
after(() => hooks.deregister());

const plugin = await import(new URL("../src/index.ts", import.meta.url).href);

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dsh-remember-injection-"));
  roots.push(root);
  return root;
}

function storePaths(scope: "local" | "global", dir: string) {
  return {
    scope,
    dir,
    memoryFile: join(dir, "MEMORY.md"),
    recoveryDir: join(dir, "recovery"),
    notesDir: join(dir, "notes"),
  };
}

async function externalWrite(root: string, content: string, scope: "local" | "global" = "local") {
  const dir = scope === "global" ? join(root, "global-memory") : join(root, ".agents", "memory");
  const paths = storePaths(scope, dir);
  const core = await import("@seangle/remember-core");
  await mkdir(dir, { recursive: true });
  await core.ensureStoreVersion(paths, { create: true });
  return core.appendEntry(paths, content);
}

function mounted(root: string, overrides: Record<string, unknown> = {}) {
  const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<{ text: string }> }>();
  let preStep: ((event: unknown, next: () => Promise<any>) => Promise<any>) | undefined;
  const config = {
    dirName: ".agents",
    globalDir: join(root, "global-memory"),
    injectCharsGlobal: 20000,
    injectCharsLocal: 20000,
    autoInject: true,
    projectRootPolicy: "repo-shared",
    nested: false,
    nestedDepth: 2,
    injectCharsNested: 600,
    deltaChars: 900,
    autoInit: true,
    ...overrides,
  };
  const ctx = {
    tools: { register(definition: { name: string; execute: any }) { tools.set(definition.name, definition); } },
    commands: { register() {} },
    workingDirectory: { async ensure() { return root; } },
    on(name: string, handler: any) { if (name === "agent/pre-step") preStep = handler; },
  };
  plugin.apply(ctx, config);
  const events = new Map<number, unknown>();
  const agent = {
    next: 0,
    events,
    session: {
      surface: { nodes: [] as number[] },
      eventAt(seq: number) { return events.get(seq); },
    },
  };
  return {
    agent,
    async call(name: string, args: Record<string, unknown> = {}) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool.execute(args, { agent, signal: new AbortController().signal });
    },
    async step() {
      assert.ok(preStep, "pre-step hook is registered");
      const decision = { kind: "continue", messages: [] as any[] };
      return preStep!({ agent, messages: [], step: 1, signal: new AbortController().signal }, async () => decision) as Promise<{
        kind: string; messages: any[];
      }>;
    },
    remember(message: { source?: { digest?: string } }) {
      const seq = agent.next++;
      agent.session.surface.nodes.push(seq);
      agent.events.set(seq, { type: "user/message", data: { source: message?.source } });
    },
  };
}

function messageText(message: any): string {
  return message?.content?.[0]?.text ?? "";
}

test("DSH frozen snapshot emits one stale hint, advances, clears on read, and keeps head bytes", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "DSH baseline fact." });

  const firstDecision = await h.step();
  assert.equal(firstDecision.messages.length, 1);
  const snapshotMessage = firstDecision.messages[0];
  assert.match(messageText(snapshotMessage), /DSH baseline fact\./);
  h.remember(snapshotMessage);

  // Seeing the injected digest lets the next step establish the frozen baseline.
  const freezeDecision = await h.step();
  assert.equal(freezeDecision.messages.length, 0);
  assert.equal(existsSync(join(root, ".agents", "memory", ".revision")), true);

  await externalWrite(root, "DSH later fact.");
  const changeDecision = await h.step();
  assert.equal(changeDecision.messages.length, 1);
  const changeMessage = changeDecision.messages[0];
  assert.match(messageText(changeMessage), /DSH later fact\./);
  assert.match(messageText(changeMessage), /local: memory revision 2 \(snapshot at 1\); re-read memory with memory_read or memory_status\./);
  assert.ok(messageText(changeMessage).length <= 950);

  // Record the delivered change; the next step emits nothing.
  h.remember(changeMessage);
  const quiet = await h.step();
  assert.equal(quiet.messages.length, 0, "a delivered hint is not repeated");

  const core = await import("@seangle/remember-core");
  await core.writeStoreRevision({ dir: join(root, ".agents", "memory") }, 3);
  const external = await h.step();
  assert.equal(external.messages.length, 1);
  assert.match(messageText(external.messages[0]), /local: memory revision 3 \(snapshot at 1\)/);
  h.remember(external.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await core.writeStoreRevision({ dir: join(root, ".agents", "memory") }, 4);
  await h.call("memory_read", {});
  assert.equal((await h.step()).messages.length, 0, "a read clears the pending stale hint");
});


test("DSH structured snapshot keeps whole entries, prioritizes pinned facts, and reports usage", async () => {
  const root = await workspace();
  const globalDir = join(root, "global-memory");
  const noteHeader = (description: string, id: string, modified: string) => [
    "---",
    `description: "${description}"`,
    `memory-id: "${id}"`,
    "created-date: 2026-11-01T10:00Z",
    `last-modified-date: "${modified}"`,
    "---",
    "",
    "",
  ].join("\n");
  const localDir = join(root, ".agents", "memory");
  await fsPromises.mkdir(join(localDir, "notes"), { recursive: true });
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
  await fsPromises.mkdir(join(globalDir, "notes"), { recursive: true });
  await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
  await writeFile(join(globalDir, "MEMORY.md"), [
    "<!-- 2026-11-01T10:00Z [cccc0001] -->",
    "Global first fact.",
    "<!-- 2026-11-02T10:00Z [cccc0002] pin -->",
    "Global pinned fact.",
    "",
  ].join("\n"));

  const h = mounted(root, {
    injectFactsEntriesLocal: 2,
    injectNotesEntriesLocal: 1,
    injectFactsEntriesGlobal: 1,
  });
  const decision = await h.step();
  assert.equal(decision.messages.length, 1);
  const text = messageText(decision.messages[0]);
  assert.match(text, /<remember>/);
  assert.match(text, /## Global memory/);
  assert.match(text, /## Project memory \(dsh-remember-injection-[^)]+\)/);
  assert.match(text, /### Facts/);
  assert.match(text, /### Note titles/);
  const pinnedIndex = text.indexOf("Pinned local fact.");
  const newestIndex = text.indexOf("Newest unpinned local.");
  assert.ok(pinnedIndex >= 0 && newestIndex > pinnedIndex);
  assert.doesNotMatch(text, /Newer unpinned local\./);
  assert.doesNotMatch(text, /Oldest unpinned local\./);
  assert.doesNotMatch(text, /aaaa0003/);
  assert.match(text, /\[2 older facts not shown: memory_read\(\{query\}\)\]/);
  assert.match(text, /- \[bbbb0002\] \[\[notes\/2026-11-02-new\.md\]\] New local note/);
  assert.doesNotMatch(text, /bbbb0001/);
  assert.match(text, /\[1 older note not shown: memory_read\(\{query\}\)\]/);
  assert.match(text, /Global pinned fact\./);
  assert.doesNotMatch(text, /Global first fact\./);
  assert.doesNotMatch(text, /New body\./, "note bodies stay on disk");

  const status = (await h.call("memory_status", {})).text;
  assert.match(status, /snapshot usage: global facts 1\/2 \(omitted 1\), global notes 0\/0, local facts 2\/4 \(omitted 2\), local notes 1\/2 \(omitted 1\)/);
  assert.match(status, /4\/8 entries shown, 4 omitted, truncated/);
});

test("DSH an intermediate invalid global note header emits no global-changed message", async () => {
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
  await fsPromises.mkdir(join(globalDir, "notes"), { recursive: true });
  await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
  await writeFile(join(globalDir, "MEMORY.md"), "Global fact beside a note.\n");
  const notePath = join(globalDir, "notes", "global-note.md");
  await writeFile(notePath, `${noteHeader("Global note title", "cccc0001")}Body.\n`);
  const h = mounted(root);
  const first = await h.step();
  assert.equal(first.messages.length, 1);
  assert.match(messageText(first.messages[0]), /Global note title/);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0, "the committed snapshot becomes the frozen baseline");
  const original = await readFile(notePath, "utf8");

  await writeFile(notePath, "---\nbroken\n---\n");
  assert.equal((await h.step()).messages.length, 0, "an invalid global note is not a global memory change");
  await writeFile(notePath, original);
  assert.equal((await h.step()).messages.length, 0, "restoring the global note does not emit a second change");
});

test("DSH invalid budgets fall back without throwing and status shows effective budgets", async () => {
  const root = await workspace();
  const h = mounted(root, {
    injectCharsGlobal: 0,
    injectCharsLocal: -5,
    injectCharsNested: 0.5,
    injectCharsFactsLocal: -2,
    injectFactsEntriesLocal: 0.5,
    injectNotesEntriesLocal: -1,
    injectEntriesNested: 0,
  });
  await h.call("memory_write", { content: "Invalid budget fallback fact." });
  const decision = await h.step();
  assert.equal(decision.messages.length, 1);
  assert.match(messageText(decision.messages[0]), /Invalid budget fallback fact\./);
  const status = (await h.call("memory_status", {})).text;
  assert.match(status, /effective facts\/notes chars global 3000\/3000, local 3000\/3000, nested 600; entries global 8\/8, local 8\/8, nested 6/);
});

test("DSH tiny positive budget shows a bounded overflow cue for existing memory", async () => {
  const root = await workspace();
  const h = mounted(root, { injectCharsGlobal: 1, injectCharsLocal: 1, injectCharsNested: 1 });
  await h.call("memory_write", { content: "Existing memory hidden by tiny budget." });
  const decision = await h.step();
  assert.equal(decision.messages.length, 1);
  const text = messageText(decision.messages[0]);
  assert.match(text, /Memory exists, but none of it fits the configured snapshot budget/);
  assert.match(text, /memory_read or memory_status/);
});

test("DSH own writes advance the baseline without echo while external changes remain", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "DSH own-write baseline." });
  const firstSnapshot = await h.step();
  assert.match(messageText(firstSnapshot.messages[0]), /DSH own-write baseline\./);
  h.remember(firstSnapshot.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await h.call("memory_write", { content: "DSH own later fact." });
  assert.equal((await h.step()).messages.length, 0, "own local write does not echo");
  await h.call("memory_write", { scope: "global", content: "DSH own global fact." });
  assert.equal((await h.step()).messages.length, 0, "own global write does not echo");

  await externalWrite(root, "DSH external fact.");
  const external = await h.step();
  assert.equal(external.messages.length, 1);
  assert.match(messageText(external.messages[0]), /DSH external fact\./);
  assert.doesNotMatch(messageText(external.messages[0]), /DSH own (later|global) fact\./);
});

test("DSH a full global read advances the global baseline so it is not re-reported", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { scope: "global", content: "DSH global read baseline." });
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /DSH global read baseline\./);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await externalWrite(root, "DSH global read changed.", "global");
  const read = await h.call("memory_read", { scope: "global" });
  assert.match(read.text, /DSH global read changed\./);
  assert.equal((await h.step()).messages.length, 0, "the full read already showed current global memory");

  await externalWrite(root, "DSH global read later.", "global");
  const later = await h.step();
  assert.equal(later.messages.length, 1);
  assert.match(messageText(later.messages[0]), /DSH global read later\./);
});

test("DSH unparseable no-ID global change uses the coarse fallback", async () => {
  const root = await workspace();
  const globalDir = join(root, "global-memory");
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(globalDir, "remember.json"), '{"version":1}\n');
  await writeFile(join(globalDir, "MEMORY.md"), "Global fact alpha\n");
  const h = mounted(root);
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /Global fact alpha/);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await writeFile(join(globalDir, "MEMORY.md"), "Global fact alpha changed\n");
  const changed = await h.step();
  assert.equal(changed.messages.length, 1);
  const text = messageText(changed.messages[0]);
  assert.match(text, /global memory changed/);
  assert.doesNotMatch(text, /\+ Global fact|\- Global fact/);
  h.remember(changed.messages[0]);
  assert.equal((await h.step()).messages.length, 0);
});

test("DSH an indeterminate global read ignores invalid notes but uses coarse fallback for fact changes", async () => {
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
  const h = mounted(root);
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /Global note title/);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await writeFile(notePath, "---\nbroken\n---\n");
  assert.equal((await h.step()).messages.length, 0, "invalid note alone is not a global change");
  await writeFile(join(globalDir, "MEMORY.md"), "Global fact beside a note changed.\n");
  const changed = await h.step();
  assert.equal(changed.messages.length, 1);
  assert.match(messageText(changed.messages[0]), /global memory changed/);
  assert.doesNotMatch(messageText(changed.messages[0]), /\+ Global fact|\- Global fact/);
});

test("DSH out-of-session root and migration target writes do not poison own-write suppression", async () => {
  const root = await workspace();
  const other = await workspace();
  const outside = await workspace();
  const legacySource = join(outside, "legacy-src");
  await mkdir(legacySource, { recursive: true });
  await writeFile(join(legacySource, "pi-remember.json"), '{\n  "version": 1\n}\n');
  await writeFile(join(legacySource, "MEMORY.md"),
    "<!-- 2026-10-20T10:00:00Z [aaaaaaaa] -->\nLegacy elsewhere fact.\n");
  const h = mounted(root);
  await h.call("memory_write", { content: "Session baseline fact." });
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /Session baseline fact\./);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await h.call("memory_write", { root: other, content: "Other workspace fact." });
  assert.equal((await h.step()).messages.length, 0);
  const outsideTarget = join(outside, "target-memory");
  const report = await h.call("memory_migrate", { source: legacySource, target: outsideTarget });
  assert.match(report.text, /Migrated/);
  assert.equal(existsSync(join(outsideTarget, "MEMORY.md")), true);
  assert.equal((await h.step()).messages.length, 0);

  await h.call("memory_write", { content: "Session own after outside." });
  assert.equal((await h.step()).messages.length, 0, "out-of-session writes did not poison session own-write advance");
});

test("DSH own root write creating a new nested bank does not echo", async () => {
  const root = await workspace();
  const h = mounted(root, { nested: true });
  await h.call("memory_write", { content: "Main baseline fact." });
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /Main baseline fact\./);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await mkdir(join(root, "repos", "newbank"), { recursive: true });
  await h.call("memory_write", { root: "repos/newbank", content: "First new bank fact." });
  assert.equal((await h.step()).messages.length, 0, "creating own nested bank does not echo a delta or stale hint");
  assert.match((await h.call("memory_status")).text, /repos\/newbank — 1 fact/);
});

test("DSH own nested-root writes do not echo while foreign nested writes still report", async () => {
  const root = await workspace();
  const nestedDir = join(root, "repos", "petri", ".agents", "memory");
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(nestedDir, "remember.json"), '{"version":1}\n');
  await writeFile(join(nestedDir, "MEMORY.md"),
    "<!-- 2026-11-01T10:00:00Z [abcd0000] -->\nPetri fact one.\n");
  const h = mounted(root, { nested: true });
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /repos\/petri/);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await h.call("memory_write", { root: "repos/petri", content: "Own nested fact." });
  assert.equal((await h.step()).messages.length, 0, "own nested write emits no reminder or stale hint");

  const core = await import("@seangle/remember-core");
  core.invalidateNestedScan();
  await core.appendEntry(storePaths("local", nestedDir), "Foreign nested fact.");
  const changed = await h.step();
  assert.equal(changed.messages.length, 1);
  const text = messageText(changed.messages[0]);
  assert.match(text, /nested repos\/petri/);
  assert.match(text, /3 facts/);
  assert.match(text, /nested repos\/petri: memory revision 2 \(snapshot at 0\)/);
});

test("DSH own memory_migrate does not echo migrated entries", async () => {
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
  const h = mounted(root);
  const first = await h.step();
  assert.match(messageText(first.messages[0]), /Global freeze fact\./);
  h.remember(first.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  const report = await h.call("memory_migrate");
  assert.match(report.text, /Migrated/);
  assert.match(await readFile(join(root, ".agents", "memory", "MEMORY.md"), "utf8"), /Legacy migrated fact\./);
  assert.equal((await h.step()).messages.length, 0, "own migration does not echo");
});

test("DSH retries an uncommitted change reminder and acknowledges only after the digest is committed", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "Retry baseline fact." });
  const firstSnapshot = await h.step();
  h.remember(firstSnapshot.messages[0]);
  await h.step(); // freeze baseline

  await externalWrite(root, "Retry pending fact.");
  const firstChange = await h.step();
  assert.equal(firstChange.messages.length, 1);
  const text = messageText(firstChange.messages[0]);
  assert.match(text, /Retry pending fact\./);
  assert.match(text, /local: memory revision 2 \(snapshot at 1\)/);

  // The request was not committed: the same reminder is rendered again.
  const retry = await h.step();
  assert.equal(retry.messages.length, 1);
  assert.equal(messageText(retry.messages[0]), text, "the uncommitted reminder is retried byte-identically");

  // A second mutation while still uncommitted stays pending too; nothing was acknowledged.
  const core = await import("@seangle/remember-core");
  await core.writeStoreRevision({ dir: join(root, ".agents", "memory") }, 3);
  const updated = await h.step();
  assert.equal(updated.messages.length, 1);
  assert.match(messageText(updated.messages[0]), /local: memory revision 3 \(snapshot at 1\)/);

  h.remember(updated.messages[0]);
  const quiet = await h.step();
  assert.equal(quiet.messages.length, 0, "the committed digest advances the baseline and clears hints");
});

test("DSH failed reads and unrelated-bank reads leave pending hints; a successful local read clears", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "Read failure baseline." });
  const firstSnapshot = await h.step();
  h.remember(firstSnapshot.messages[0]);
  await h.step();
  const core = await import("@seangle/remember-core");
  const localDir = join(root, ".agents", "memory");

  await core.writeStoreRevision({ dir: localDir }, 2);
  const failed = await h.call("memory_read", { path: "notes/missing-note.md" });
  assert.match(failed.text, /Note not found/);
  const afterFailed = await h.step();
  assert.equal(afterFailed.messages.length, 1);
  assert.match(messageText(afterFailed.messages[0]), /local: memory revision 2 \(snapshot at 1\)/);
  h.remember(afterFailed.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await core.writeStoreRevision({ dir: localDir }, 3);
  await h.call("memory_read", { scope: "global" });
  const scopeGlobal = await h.step();
  assert.equal(scopeGlobal.messages.length, 1);
  assert.match(messageText(scopeGlobal.messages[0]), /local: memory revision 3 \(snapshot at 1\)/);
  h.remember(scopeGlobal.messages[0]);
  assert.equal((await h.step()).messages.length, 0);

  await core.writeStoreRevision({ dir: localDir }, 4);
  await h.call("memory_read", { scope: "local" });
  assert.equal((await h.step()).messages.length, 0, "the observed local read clears its pending hint");

  await core.writeStoreRevision({ dir: localDir }, 5);
  await h.call("memory_read", { scope: "local" });
  await core.writeStoreRevision({ dir: localDir }, 6);
  const concurrent = await h.step();
  assert.equal(concurrent.messages.length, 1, "a revision bump after the read stays pending");
  assert.match(messageText(concurrent.messages[0]), /local: memory revision 6 \(snapshot at 1\)/);
});

test("DSH malformed revision reports an error and injects no false snapshot", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "Healthy DSH injection fact." });
  const revPath = join(root, ".agents", "memory", ".revision");
  await writeFile(revPath, "broken\n", "utf8");

  const status = await h.call("memory_status", {});
  assert.match(status.text, /Malformed .*revision|Malformed \.revision/i);
  const read = await h.call("memory_read", {});
  assert.match(read.text, /Malformed .*revision|Malformed \.revision/i);
  const decision = await h.step();
  assert.equal(decision.messages.length, 0, "malformed revision skips fresh injection");
  assert.equal(await readFile(revPath, "utf8"), "broken\n", "malformed sidecar is never reset");

  await writeFile(revPath, "1\n", "utf8");
  const healthy = await h.step();
  assert.equal(healthy.messages.length, 1);
  assert.match(messageText(healthy.messages[0]), /Healthy DSH injection fact\./);
});

test("DSH fresh-block race header stays consistent when the committed digest is observed", async (t) => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "Fresh race baseline fact." });
  const revPath = join(root, ".agents", "memory", ".revision");
  const realOpen = fsPromises.open;
  const realWrite = fsPromises.writeFile;
  let revisionOpens = 0;
  const mock = t.mock.method(fsPromises, "open", async (path: unknown, ...args: unknown[]) => {
    if (typeof path === "string" && path === revPath) {
      revisionOpens++;
      if (revisionOpens === 4) await realWrite(revPath, "2\n", "utf8");
    }
    return (realOpen as (...values: unknown[]) => Promise<unknown>)(path, ...args);
  });
  syncBuiltinESMExports();
  let raced;
  try {
    raced = await h.step();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(revisionOpens, 4, "the revision moved between the fresh read and its header check");
  assert.equal(raced.messages.length, 1);
  const message = raced.messages[0];
  assert.match(messageText(message), /local: memory revision 2 \(snapshot at 1\)/);
  assert.match(messageText(message), /Fresh race baseline fact\./);

  h.remember(message);
  const next = await h.step();
  assert.equal(next.messages.length, 0, "the committed fresh digest freezes the same baseline without a duplicate snapshot");
  const again = await h.step();
  assert.equal(again.messages.length, 0);
});
