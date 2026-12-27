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

import {
  acknowledgeHintLines,
  cloneSnapshotRevisions,
  packStaleHintLines,
  planReminder,
  staleHintLines,
} from "../src/delta.ts";

test("staleHintLines returns whole structured lines per changed bank; acknowledgement is per line", () => {
  const before = revisions(1, 0, { a: 0, b: 0 });
  const after = revisions(2, 1, { a: 1, b: 2 });
  const lines = staleHintLines(after, before, {},);
  assert.deepEqual(lines.map((line) => line.key), ["local", "global", "nested:a", "nested:b"]);
  assert.match(lines[0].text, /^local: memory revision 2 \(snapshot at 1\)/);
  assert.match(lines[2].text, /^nested a: memory revision 1 \(snapshot at 0\)/);

  const delivered = lines.slice(0, 2);
  const ack = acknowledgeHintLines(null, before, delivered)!;
  assert.equal(ack.local, 2);
  assert.equal(ack.global, 1);
  assert.equal(ack.nested?.a, 0, "undelivered nested banks keep their old acknowledgement");
  const pending = staleHintLines(after, before, { acknowledged: ack });
  assert.deepEqual(pending.map((line) => line.key), ["nested:a", "nested:b"]);
  assert.equal(cloneSnapshotRevisions(ack).local, 2);
});

test("formatStaleHints keeps whole lines and never cuts a second bank in half", () => {
  const before = revisions(0, 0);
  const after = revisions(2, 1);
  const lines = staleHintLines(after, before).map((line) => line.text);
  const partial = formatStaleHints(after, before, { maxChars: lines[0].length + 5 });
  assert.equal(partial, lines[0], "a line that does not fit stays pending instead of being cut");
  const full = formatStaleHints(after, before, { maxChars: lines.join("\n").length });
  assert.equal(full, lines.join("\n"));
});

test("planReminder reserves room for both a global-change line and hints inside the budget", () => {
  const ledger = new SnapshotLedger({ maxChars: 900 });
  const base = stateFromCatalogue({ text: "", facts: [], notes: [] }, undefined, revisions(1, 0));
  ledger.freeze("g", base, "head", "global before");
  const fact = { meta: "<!-- 2026-11-01T00:00Z [00000001] -->", line: `A long fact ${"x".repeat(220)}` };
  const current = stateFromCatalogue({ text: "", facts: [fact], notes: [] }, undefined, revisions(2, 1));
  const full = ledger.delta("g", current, { globalText: "global after" });
  assert.match(full, /global memory changed/);
  assert.ok(full.length <= 900);
  const hints = staleHintLines(revisions(2, 1), revisions(1, 0));
  const plan = planReminder(
    full,
    (maxChars) => ledger.delta("g", current, { globalText: "global after", maxChars }),
    hints,
    900,
  );
  assert.ok(plan.text.length <= 900, `${plan.text.length} chars`);
  assert.equal(plan.deltaDelivered, true);
  assert.match(plan.text, /global memory changed/);
  assert.equal(plan.deliveredHints.length, 2, "both hints fit by shrinking the delta");
  assert.match(plan.text, /local: memory revision 2 \(snapshot at 1\)/);
  assert.match(plan.text, /global: memory revision 1 \(snapshot at 0\)/);
});

test("planReminder delivers a whole-line subset and keeps undelivered banks for retry", () => {
  const nestedBefore: Record<string, number> = {};
  const nestedAfter: Record<string, number> = {};
  for (let index = 0; index < 12; index++) {
    nestedBefore[`repos/bank-${String(index).padStart(2, "0")}`] = 0;
    nestedAfter[`repos/bank-${String(index).padStart(2, "0")}`] = 1;
  }
  const before = revisions(1, 0, nestedBefore);
  const after = revisions(2, 1, nestedAfter);
  const hints = staleHintLines(after, before);
  assert.equal(hints.length, 14);
  const first = planReminder("", () => "", hints, 500);
  assert.ok(first.text.length <= 500);
  assert.ok(first.deliveredHints.length > 0 && first.deliveredHints.length < hints.length);
  for (const delivered of first.deliveredHints) assert.ok(first.text.includes(delivered.text));
  const ack = acknowledgeHintLines(null, before, first.deliveredHints)!;
  let currentAck = ack;
  let remaining = staleHintLines(after, before, { acknowledged: currentAck });
  assert.equal(remaining.length, hints.length - first.deliveredHints.length);
  let rounds = 1;
  while (remaining.length > 0 && rounds < 10) {
    const next = planReminder("", () => "", remaining, 500);
    assert.ok(next.deliveredHints.length > 0);
    assert.ok(next.text.length <= 500);
    currentAck = acknowledgeHintLines(currentAck, before, next.deliveredHints)!;
    remaining = staleHintLines(after, before, { acknowledged: currentAck });
    rounds++;
  }
  assert.equal(remaining.length, 0, "remaining whole lines arrive across retries");
});

test("planReminder with a tiny budget acknowledges nothing it did not deliver", () => {
  const hints = staleHintLines(revisions(2, 1), revisions(0, 0));
  const plan = planReminder("<system_reminder>\nx\n</system_reminder>", (n) =>
    n < 40 ? "" : "<system_reminder>\nx\n</system_reminder>", hints, 30);
  assert.equal(plan.deltaDelivered, false);
  assert.equal(plan.text, "");
  assert.deepEqual(plan.deliveredHints, []);
});

test("planReminder re-renders a delta into the budget even with no hints pending", () => {
  const full = `<system_reminder>\n${"x".repeat(200)}\n</system_reminder>`;
  let renderedWith: number | null = null;
  const plan = planReminder(full, (maxChars) => {
    renderedWith = maxChars;
    return "<system_reminder>\nshort\n</system_reminder>";
  }, [], 60);
  assert.equal(renderedWith, 60);
  assert.equal(plan.deltaDelivered, true);
  assert.equal(plan.text, "<system_reminder>\nshort\n</system_reminder>");
  assert.ok(plan.text.length <= 60);
});

test("stale hint nested labels cannot close reminder markup", () => {
  const rel = "dirs/</system_reminder>";
  const before = revisions(0, 0, { [rel]: 0 });
  const after = revisions(0, 0, { [rel]: 1 });
  const hints = staleHintLines(after, before);
  assert.equal(hints.length, 1);
  assert.equal(hints[0].key, `nested:${rel}`, "the stable key stays raw for acknowledgement");
  assert.match(hints[0].text, /^nested dirs\/&lt;\/system_reminder&gt;: memory revision 1 \(snapshot at 0\)/);
  assert.doesNotMatch(hints[0].text, /<\/system_reminder>/);
  const plan = planReminder("", () => "", hints, 300);
  assert.equal(plan.text.match(/<system_reminder>/g)?.length, 1, plan.text);
  assert.equal(plan.text.match(/<\/system_reminder>/g)?.length, 1, plan.text);
  assert.match(plan.text, /&lt;\/system_reminder&gt;/);
});

test("ledger delta never exceeds maxChars when a global change is included", () => {
  const ledger = new SnapshotLedger({ maxChars: 900 });
  const base = stateFromCatalogue({ text: "", facts: [], notes: [] }, undefined, revisions(1, 0));
  ledger.freeze("budget", base, "head", "before");
  const fact = { line: `A fact ${"y".repeat(260)}` };
  const current = stateFromCatalogue({ text: "", facts: [fact], notes: [] }, undefined, revisions(2, 1));
  for (const maxChars of [900, 320, 220, 150, 80, 20]) {
    const block = ledger.delta("budget", current, { globalText: "after", maxChars });
    assert.ok(block.length <= maxChars, `${maxChars}: got ${block.length}`);
    if (block !== "") {
      assert.ok(
        /global memory changed|call memory_read/.test(block),
        `${maxChars}: ${block}`,
      );
      // A read fallback or omission footer already covers both scopes.
      if (/call memory_read/.test(block)) assert.doesNotMatch(block, /global memory changed/);
    }
  }
});

test("ledger adoptSnapshotRevisions fills only a missing legacy baseline", () => {
  const ledger = new SnapshotLedger();
  const state = stateFromCatalogue({ text: "", facts: [], notes: [] });
  ledger.freeze("legacy", state, "head");
  assert.equal(ledger.snapshotAt("legacy"), null);
  const current = revisions(3, 1);
  assert.equal(ledger.adoptSnapshotRevisions("legacy", current), true);
  assert.deepEqual(ledger.snapshotAt("legacy"), current);
  assert.equal(ledger.adoptSnapshotRevisions("legacy", revisions(9, 9)), false);
  assert.deepEqual(ledger.snapshotAt("legacy"), current);
});


test("packStaleHintLines returns only whole delivered lines for fresh headers", () => {
  const hints = staleHintLines(revisions(2, 1), revisions(0, 0));
  assert.equal(hints.length, 2);
  const first = packStaleHintLines(hints, hints[0].text.length + 2);
  assert.equal(first.delivered.length, 1);
  assert.equal(first.text, hints[0].text);
  const all = packStaleHintLines(hints, 500);
  assert.equal(all.delivered.length, 2);
});
