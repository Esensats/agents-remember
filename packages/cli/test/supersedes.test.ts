import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { test } from "node:test";
import { createContext, readItem, summarize } from "../src/model.ts";
import { createStyle, renderShow, renderSummary, showJson, summaryJson } from "../src/render.ts";
import { makeFixture, writeStore } from "./fixtures.ts";

const plain = createStyle(false);
const INDEX = [
  "<!-- 2026-10-20T17:06:03Z [4f4cadfe] -->",
  "Old deployment target fact.",
  "<!-- 2026-10-20T17:06:03Z [d786d59b] supersedes 4f4cadfe -->",
  "New deployment target fact.",
  "",
].join("\n");

test("CLI summary and show report superseded facts and links", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(dirname(fixture.root), { recursive: true, force: true }));
  await writeStore(fixture.local, { index: INDEX });
  const ctx = await createContext(fixture.root, { dirName: ".agents" }, fixture.env, fixture.home);

  const summary = await summarize(ctx, false);
  assert.equal(summary.local.superseded, 1);
  assert.equal((summaryJson(summary) as { local: { superseded: number } }).local.superseded, 1);
  assert.match(renderSummary(summary, plain), /1 superseded/);

  const oldFact = await readItem(ctx, "4f4cadfe", "local");
  assert.equal(oldFact.kind, "fact");
  if (oldFact.kind !== "fact") return;
  assert.deepEqual(oldFact.supersedes, []);
  assert.deepEqual(oldFact.supersededBy, ["d786d59b"]);
  assert.match(renderShow(oldFact, plain), /Superseded by \[d786d59b\]\./);
  assert.deepEqual((showJson(oldFact) as { supersededBy: string[] }).supersededBy, ["d786d59b"]);

  const newFact = await readItem(ctx, "d786d59b", "local");
  assert.equal(newFact.kind, "fact");
  if (newFact.kind !== "fact") return;
  assert.deepEqual(newFact.supersedes, ["4f4cadfe"]);
  assert.deepEqual(newFact.supersededBy, []);
  assert.match(renderShow(newFact, plain), /Supersedes \[4f4cadfe\]\./);
});
