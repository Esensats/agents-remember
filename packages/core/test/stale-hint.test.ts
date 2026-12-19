import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  formatStaleHint,
  formatStaleHints,
  SnapshotLedger,
  stateFromCatalogue,
  type SnapshotRevisions,
} from "../src/delta.ts";

const revisions = (local: number, global: number, nested?: Record<string, number>): SnapshotRevisions => ({
  local, global, ...(nested === undefined ? {} : { nested }),
});

test("stale hint: equal revisions return no bytes; a mismatch names both revisions", () => {
  assert.equal(formatStaleHint(4, 4), "");
  assert.equal(
    formatStaleHint(6, 4),
    "memory revision 6 (snapshot at 4); re-read memory with memory_read or memory_status.",
  );
  assert.equal(formatStaleHint(0, 3), formatStaleHint(0, 3));
});

test("stale hint: output is bounded, invalid values produce no hint", () => {
  const full = formatStaleHint(123456, 41, 40);
  assert.ok(full.length <= 40, `${full.length} chars`);
  assert.ok(full.endsWith("…"));
  assert.equal(formatStaleHint(2, 1, 0), "");
  assert.equal(formatStaleHint(-1, 0), "");
  assert.equal(formatStaleHint(1.5, 0), "");
  assert.equal(formatStaleHint(2, Number.NaN), "");
});

test("stale hints: scope labels, acknowledgement suppression, nested banks and budget", () => {
  const before = revisions(2, 1, { "repos/a": 0, "repos/b": 3 });
  const after = revisions(4, 3, { "repos/a": 2, "repos/b": 3 });

  const all = formatStaleHints(after, before, { maxChars: 600 });
  assert.match(all, /^local: memory revision 4 \(snapshot at 2\)/);
  assert.match(all, /\nglobal: memory revision 3 \(snapshot at 1\)/);
  assert.match(all, /\nnested repos\/a: memory revision 2 \(snapshot at 0\)/);
  assert.doesNotMatch(all, /repos\/b/, "an unchanged nested bank has no hint");

  assert.equal(formatStaleHints(revisions(2, 1), revisions(2, 1)), "");
  assert.equal(formatStaleHints(after, before, { acknowledged: after }), "", "acknowledged revisions stay quiet");
  const partially = formatStaleHints(after, before, { acknowledged: revisions(4, 1, { "repos/a": 0, "repos/b": 3 }) });
  assert.doesNotMatch(partially, /^local:/);
  assert.match(partially, /^global:/);

  assert.equal(formatStaleHints(revisions(1, 0, {}), { local: 1, global: 0 }), "",
    "an older snapshot without nested revisions produces no nested hint");
  const limited = formatStaleHints(after, before, { maxChars: 80 });
  assert.ok(limited.length <= 80, `${limited.length} chars`);
  assert.ok(limited.length > 0);
});

test("snapshot state carries captured revisions without changing diff fields", () => {
  const snapshot = revisions(5, 2, { "repos/a": 1 });
  const state = stateFromCatalogue({ text: "", facts: [], notes: [] }, undefined, snapshot);
  assert.deepEqual(state.revisions, snapshot);
  snapshot.nested!["repos/a"] = 9;
  assert.equal(state.revisions?.nested?.["repos/a"], 1, "revisions are copied");
  const plain = stateFromCatalogue({ text: "", facts: [], notes: [] });
  assert.equal(plain.revisions, undefined, "callers that omit revisions keep the older shape");
});

test("ledger: snapshotAt stays fixed across advance while the frozen head text stays identical", () => {
  const ledger = new SnapshotLedger({ maxChars: 900 });
  const base = stateFromCatalogue({ text: "", facts: [], notes: [] }, undefined, revisions(2, 1, { "repos/a": 0 }));
  ledger.freeze("session", base, "frozen head bytes");
  assert.deepEqual(ledger.snapshotAt("session"), revisions(2, 1, { "repos/a": 0 }));

  const current = stateFromCatalogue({ text: "", facts: [], notes: [] }, undefined, revisions(3, 2, { "repos/a": 1 }));
  ledger.advance("session", current, { globalText: "changed" });
  assert.equal(ledger.text("session"), "frozen head bytes");
  assert.deepEqual(ledger.snapshotAt("session"), revisions(2, 1, { "repos/a": 0 }),
    "advancing the delta baseline does not rewrite the frozen head revision");

  assert.equal(ledger.snapshotAt("missing"), null);
  ledger.freeze("legacy", stateFromCatalogue({ text: "", facts: [], notes: [] }), "legacy head");
  assert.equal(ledger.snapshotAt("legacy"), null, "a legacy state without revisions has no snapshot revision");
});

test("ledger: per-call maxChars bounds a delta block", () => {
  const ledger = new SnapshotLedger({ maxChars: 900 });
  const fact = { meta: "<!-- 2026-11-01T00:00Z [00000001] -->", line: "a fact that needs room in the reminder" };
  const base = stateFromCatalogue({ text: "", facts: [], notes: [] });
  ledger.freeze("budget", base, "head");
  const later = stateFromCatalogue({ text: "", facts: [fact], notes: [] });
  const block = ledger.delta("budget", later, { maxChars: 120 });
  assert.ok(block.length <= 120, `${block.length} chars`);
  assert.equal(ledger.delta("budget", later, { maxChars: 0 }), "");
});
