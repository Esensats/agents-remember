import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import fsPromises, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const coreSource = new URL("../../core/src/index.ts", import.meta.url).href;
const migratorsSource = new URL("../../migrators/src/index.ts", import.meta.url).href;
const stub = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const modules = new Map([
  ["@deepseek-ai/schemastery", stub(`
    const schema = () => { const item = {}; item.default = () => item; return item; };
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

function mounted(root: string) {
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

  await h.call("memory_write", { content: "DSH later fact." });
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


test("DSH retries an uncommitted change reminder and acknowledges only after the digest is committed", async () => {
  const root = await workspace();
  const h = mounted(root);
  await h.call("memory_write", { content: "Retry baseline fact." });
  const firstSnapshot = await h.step();
  h.remember(firstSnapshot.messages[0]);
  await h.step(); // freeze baseline

  await h.call("memory_write", { content: "Retry pending fact." });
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
