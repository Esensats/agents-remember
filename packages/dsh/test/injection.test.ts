import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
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
