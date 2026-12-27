import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  entryId,
  isPinned,
  parseEntries,
  readCatalogue,
  resolveStores,
  serializeEntries,
  updateMemo,
  withPin,
} from "../src/store.ts";

const PLAIN = "<!-- 2026-12-11T19:32Z [037433a2] -->";
const PINNED = "<!-- 2026-12-11T19:32Z [037433a2] pin -->";

async function store(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-pin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return resolveStores(root, join(root, "global"), ".agents").local;
}

test("isPinned: false without the token, true with it", () => {
  assert.equal(isPinned({ meta: PLAIN, line: "a fact" }), false);
  assert.equal(isPinned({ meta: PINNED, line: "a fact" }), true);
  assert.equal(isPinned({ line: "a fact" }), false);
  // A word that only contains "pin" is not the token.
  assert.equal(isPinned({ meta: "<!-- 2026-12-11T19:32Z [037433a2] pinning -->", line: "a fact" }), false);
  assert.equal(isPinned({ meta: "<!-- 2026-12-11T19:32Z [037433a2] no-pin -->", line: "a fact" }), false);
  assert.equal(withPin("<!-- 2026-12-11T19:32Z [037433a2] no-pin -->", false),
    "<!-- 2026-12-11T19:32Z [037433a2] no-pin -->");
  assert.equal(withPin("<!-- 2026-12-11T19:32Z [037433a2] no-pin -->", true),
    "<!-- 2026-12-11T19:32Z [037433a2] no-pin pin -->");
});

test("isPinned: true beside tokens core does not know", () => {
  const meta = "<!-- 2026-12-11T19:32Z [037433a2] modified 2026-12-12T01:00Z pin sticky -->";
  assert.equal(isPinned({ meta, line: "a fact" }), true);
  assert.equal(isPinned({ meta: "<!-- 2026-12-11T19:32Z [037433a2] modified 2026-12-12T01:00Z -->", line: "a fact" }), false);
});

test("entryId still resolves with the pin token present", () => {
  assert.equal(entryId({ meta: PINNED, line: "a fact" }), "037433a2");
  assert.equal(entryId({ meta: PLAIN, line: "a fact" }), "037433a2");
});

test("parse -> serialize -> parse round-trips the comment byte for byte", () => {
  const text = `${PINNED}\nSome fact, one line.\n\n<!-- 2026-12-12T08:00Z [abcdef01] sticky -->\nAnother fact.\n`;
  const entries = parseEntries(text);
  const again = parseEntries(serializeEntries(entries));
  assert.deepEqual(again, entries);
  assert.equal(again[0].meta, PINNED);
  assert.equal(again[1].meta, "<!-- 2026-12-12T08:00Z [abcdef01] sticky -->");
  assert.equal(isPinned(again[0]), true);
  assert.equal(isPinned(again[1]), false);
});

test("withPin: adds and removes the token, keeping timestamp, id and other tokens", () => {
  assert.equal(withPin(PLAIN, true), PINNED);
  assert.equal(withPin(PINNED, false), PLAIN);
  const modified = "<!-- 2026-12-11T19:32Z [037433a2] modified 2026-12-12T01:00Z -->";
  const pinnedModified = withPin(modified, true);
  assert.equal(pinnedModified, "<!-- 2026-12-11T19:32Z [037433a2] modified 2026-12-12T01:00Z pin -->");
  assert.equal(withPin(pinnedModified, false), modified);
  assert.equal(entryId({ meta: pinnedModified, line: "x" }), "037433a2");
});

test("withPin: idempotent both ways, and a missing comment stays missing", () => {
  assert.equal(withPin(PINNED, true), PINNED);
  assert.equal(withPin(PLAIN, false), PLAIN);
  assert.equal(withPin(withPin(PLAIN, true), true), PINNED);
  assert.equal(withPin(withPin(PINNED, false), false), PLAIN);
  assert.equal(withPin(undefined, true), undefined);
  assert.equal(withPin(undefined, false), undefined);
});

test("updateMemo keeps the pin on a fact it rewrites", async (t) => {
  const paths = await store(t);
  await mkdir(paths.dir, { recursive: true });
  await writeFile(paths.memoryFile, `${PINNED}\nOriginal fact.\n`, "utf8");
  const result = await updateMemo(paths, "037433a2", "Revised fact.");
  assert.equal(result.status, "updated");
  const entries = parseEntries(await readCatalogue(paths));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].line, "Revised fact.");
  assert.equal(entries[0].meta, PINNED);
  assert.equal(isPinned(entries[0]), true);
});
