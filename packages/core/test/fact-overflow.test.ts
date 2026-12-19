import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  appendEntry,
  countFactGraphemes,
  FACT_LIMIT,
  factTooLong,
  normalizeFact,
  parseEntries,
  readMemoryText,
  resolveStores,
  trimFactDraft,
  updateMemo,
} from "../src/index.ts";

const family = "👨‍👩‍👧‍👦";
const flag = "🇺🇸";
const combining = "e\u0301";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-fact-overflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores = resolveStores(join(root, "project"), join(root, "global"), ".pi");
  return { root, stores, store: stores.local };
}

test("fact limit and draft helpers count grapheme clusters", () => {
  assert.equal(FACT_LIMIT, 300);
  assert.equal(countFactGraphemes("abc"), 3);
  assert.equal(countFactGraphemes(family.repeat(3)), 3);
  assert.equal(countFactGraphemes(flag.repeat(3)), 3);
  assert.equal(countFactGraphemes(combining.repeat(3)), 3);

  assert.equal(factTooLong("x".repeat(300)), null);
  const ascii = factTooLong("x".repeat(301));
  assert.ok(ascii);
  assert.match(ascii, /too long/);
  assert.match(ascii, /301 chars/);
  assert.match(ascii, /max 300/);
  assert.match(ascii, /1 over/);
  assert.match(ascii, /memory_store/);
  assert.ok(ascii.includes("x".repeat(300)), "draft is included ready to resend");

  for (const grapheme of [combining, family, flag]) {
    assert.equal(factTooLong(grapheme.repeat(FACT_LIMIT)), null, `${grapheme} at limit fits`);
    const message = factTooLong(grapheme.repeat(FACT_LIMIT + 1));
    assert.ok(message, `${grapheme} over limit is rejected`);
    assert.ok(message.includes(grapheme.repeat(FACT_LIMIT)), "draft keeps grapheme clusters whole");
    assert.equal(countFactGraphemes(trimFactDraft(grapheme.repeat(FACT_LIMIT + 1))), FACT_LIMIT);
  }
});

test("trimFactDraft collapses whitespace and cuts at the last word boundary or grapheme boundary", () => {
  assert.equal(normalizeFact(" \n alpha\t beta  \r\n"), "alpha beta");
  assert.equal(trimFactDraft("alpha\n beta\t" + "x".repeat(301)), "alpha beta");
  const draft = trimFactDraft("alpha\n beta\t" + "x".repeat(301));
  assert.ok(!draft.endsWith("…") && !draft.endsWith("..."));
  assert.equal(trimFactDraft("x".repeat(301)), "x".repeat(300));
  assert.equal(trimFactDraft("word ".repeat(70)), "word ".repeat(60).trimEnd());
  assert.equal(trimFactDraft("  short\nfact  "), "short fact");
});

test("appendEntry accepts exactly 300 graphemes and rejects 301 with the shared draft message", async (t) => {
  const { root, store } = await fixture(t);
  const accepted = await appendEntry(store, `${"a".repeat(149)}\n\n${"b".repeat(150)}`);
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.line, `${"a".repeat(149)} ${"b".repeat(150)}`);
  assert.equal(countFactGraphemes(accepted.line), FACT_LIMIT);

  const content = `alpha beta ${"x".repeat(301)}`;
  const before = await readMemoryText(store);
  await assert.rejects(appendEntry(store, content), (error: Error) => {
    assert.equal(error.message, factTooLong(content));
    assert.match(error.message, /312 chars/);
    assert.match(error.message, /12 over/);
    assert.match(error.message, /Trimmed draft \(resend as is\):\nalpha beta\n/);
    assert.match(error.message, /memory_store/);
    return true;
  });
  assert.equal(await readMemoryText(store), before);

  const graphemeStore = resolveStores(join(root, "graphemes"), join(root, "global"), ".pi").local;
  const ok = await appendEntry(graphemeStore, family.repeat(FACT_LIMIT));
  assert.equal(countFactGraphemes(ok.line), FACT_LIMIT);
  await assert.rejects(appendEntry(graphemeStore, family.repeat(FACT_LIMIT + 1)), (error: Error) => {
    assert.ok(error.message.includes(`Trimmed draft (resend as is):\n${family.repeat(FACT_LIMIT)}\n`));
    return true;
  });
});

test("appendEntry over the limit does not create a store", async (t) => {
  const { store } = await fixture(t);
  const content = "x".repeat(FACT_LIMIT + 1);
  await assert.rejects(appendEntry(store, content), (error: Error) => error.message === factTooLong(content));
  assert.equal(existsSync(store.dir), false);
});

test("updateMemo rejects an over-limit fact with the shared message and accepts the draft", async (t) => {
  const { store } = await fixture(t);
  const written = await appendEntry(store, "Original fact");
  const id = written.id!;
  const content = `alpha beta ${"y".repeat(301)}`;
  const rejected = await updateMemo(store, id, content);
  assert.equal(rejected.status, "error");
  if (rejected.status !== "error") return;
  assert.equal(rejected.message, factTooLong(content));
  assert.match(rejected.message, /Trimmed draft \(resend as is\):\nalpha beta\n/);
  assert.match(rejected.message, /memory_store/);
  assert.equal((await readMemoryText(store)).includes("Original fact"), true);
  assert.equal(existsSync(store.recoveryDir), false);

  const draft = trimFactDraft(content);
  const updated = await updateMemo(store, id, draft);
  assert.equal(updated.status, "updated");
  if (updated.status === "updated") assert.equal(updated.entry.line, "alpha beta");
  assert.equal(parseEntries(await readMemoryText(store)).length, 1);
});

test("updateMemo accepts 300 graphemes and rejects 301 without recording recovery", async (t) => {
  const { store } = await fixture(t);
  const id = (await appendEntry(store, "Fact to revise")).id!;
  const ok = await updateMemo(store, id, combining.repeat(FACT_LIMIT));
  assert.equal(ok.status, "updated");
  if (ok.status === "updated") assert.equal(ok.entry.line, combining.repeat(FACT_LIMIT));
  const before = await readMemoryText(store);
  const recovered = await readdir(store.recoveryDir);
  const rejected = await updateMemo(store, id, combining.repeat(FACT_LIMIT + 1));
  assert.equal(rejected.status, "error");
  if (rejected.status === "error") {
    assert.ok(rejected.message.includes(combining.repeat(FACT_LIMIT)));
  }
  assert.equal(await readMemoryText(store), before);
  assert.deepEqual(await readdir(store.recoveryDir), recovered);
});
