import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  DEFAULT_SNAPSHOT_BUDGETS,
  fitWholeEntries,
  renderSnapshot,
  sectionUsage,
  type RenderOptions,
  type SectionBudget,
  type SectionUse,
  type SnapshotBudgets,
} from "../src/snapshot.ts";
import { stateFromCatalogue, type SnapshotState } from "../src/delta.ts";
import {
  noteEntry,
  readCatalogueWithEntries,
  resolveStores,
  appendEntry,
  writeNote,
  type Catalogue,
  type MemoId,
  type MemoryEntry,
  type NoteRecord,
  type StorePaths,
} from "../src/store.ts";
import { initializeMemory } from "../src/workspace.ts";
import { NESTED_SECTION_HEADER, SNAPSHOT_INTRO } from "../src/text.ts";
import type { NestedScan, NestedStore } from "../src/discover.ts";

function fact(line: string, meta?: string): MemoryEntry {
  return meta === undefined ? { line } : { meta, line };
}

function note(
  rel: string,
  id: string,
  description: string,
  created: string,
  modified: string,
): NoteRecord {
  const metadata = { id: id as MemoId, description, created, modified };
  return { entry: noteEntry(rel, metadata), rel, path: `/store/${rel}`, metadata };
}

function catalogue(facts: MemoryEntry[] = [], notes: NoteRecord[] = []): Catalogue {
  return { text: "", facts, notes };
}

function storesOf(items: { rel: string; facts: number; notes: number }[]): NestedStore[] {
  return items.map((item) => ({
    root: `/w/${item.rel}`,
    rel: item.rel,
    memoryFile: `/w/${item.rel}/.agents/memory/MEMORY.md`,
    bytes: 100,
    ...item,
  }));
}

function scanOf(
  items: { rel: string; facts: number; notes: number }[] = [],
  truncated = false,
): NestedScan {
  return { stores: storesOf(items), visited: 4, truncated, ms: 2 };
}

function wideBudgets(): SnapshotBudgets {
  const wide: SectionBudget = { maxChars: 100000, maxEntries: 100 };
  return {
    global: { facts: { ...wide }, notes: { ...wide } },
    local: { facts: { ...wide }, notes: { ...wide } },
    nested: { ...wide },
  };
}

function budgetsWith(edit: (budgets: SnapshotBudgets) => void): SnapshotBudgets {
  const budgets = wideBudgets();
  edit(budgets);
  return budgets;
}

const plainOptions = (edit: Partial<RenderOptions> = {}): RenderOptions => ({
  intro: "",
  wrap: false,
  factsHeading: "",
  notesHeading: "",
  projectHeading: "",
  globalHeading: "",
  ...edit,
});

function factBlock(line: string, meta?: string): string {
  return meta ? `${meta}\n${line}` : line;
}

test("snapshot: empty stores render nothing and report zero usage and empty state", () => {
  const scan = scanOf();
  const rendered = renderSnapshot({ global: catalogue(), local: catalogue(), nested: scan });
  assert.equal(rendered.text, "");
  assert.deepEqual(rendered.state, { facts: [], notes: [], nested: [] });
  assert.deepEqual(rendered.usage, {
    global: { facts: emptyUse(), notes: emptyUse() },
    local: { facts: emptyUse(), notes: emptyUse() },
    nested: emptyUse(),
    chars: 0,
    contentChars: 0,
    totalChars: 0,
    shown: 0,
    total: 0,
    truncated: false,
  });
  assert.deepEqual(scanOf(), scan, "input scan is not mutated");
});

function emptyUse(): SectionUse {
  return { chars: 0, shown: 0, total: 0, omitted: 0, omittedPinned: 0, truncated: false, totalChars: 0 };
}

test("snapshot: pinned facts precede unpinned newest-first and keep meta lines", () => {
  const facts = [
    fact("first fact", "<!-- 2026-01-01T00:00Z [aaaaaaa1] -->"),
    fact("older pinned", "<!-- 2026-01-02T00:00Z [aaaaaaa2] pin -->"),
    fact("second fact", "<!-- 2026-01-03T00:00Z [aaaaaaa3] -->"),
    fact("newer pinned", "<!-- 2026-01-04T00:00Z [aaaaaaa4] pin -->"),
  ];
  const rendered = renderSnapshot(
    { local: catalogue(facts) },
    plainOptions({ budgets: wideBudgets() }),
  );
  assert.equal(rendered.text, [
    factBlock("older pinned", "<!-- 2026-01-02T00:00Z [aaaaaaa2] pin -->"),
    factBlock("newer pinned", "<!-- 2026-01-04T00:00Z [aaaaaaa4] pin -->"),
    factBlock("second fact", "<!-- 2026-01-03T00:00Z [aaaaaaa3] -->"),
    factBlock("first fact", "<!-- 2026-01-01T00:00Z [aaaaaaa1] -->"),
  ].join("\n\n"));
  assert.equal(rendered.usage.local.facts.shown, 4);
  assert.equal(rendered.usage.local.facts.total, 4);
  assert.equal(rendered.usage.local.facts.truncated, false);
});

test("snapshot: tight budget keeps whole entries and adds one omission line", () => {
  const meta2 = "<!-- 2026-01-03T00:00Z [bbbbbbb2] -->";
  const meta1 = "<!-- 2026-01-01T00:00Z [bbbbbbb1] -->";
  const facts = [fact("first fact", meta1), fact("second fact", meta2)];
  // Newest first: second fact, then first fact. Fit the first block plus the tail only.
  const firstBlock = factBlock("second fact", meta2);
  const tail = "[1 older fact not shown: memory_read({query})]";
  const maxChars = firstBlock.length + 2 + tail.length;
  const rendered = renderSnapshot(
    { local: catalogue(facts) },
    plainOptions({
      budgets: budgetsWith((b) => { b.local.facts = { maxChars, maxEntries: 8 }; }),
    }),
  );
  assert.equal(rendered.text, `${firstBlock}\n\n${tail}`);
  assert.equal(rendered.usage.local.facts.chars, maxChars);
  assert.equal(rendered.usage.local.facts.shown, 1);
  assert.equal(rendered.usage.local.facts.total, 2);
  assert.equal(rendered.usage.local.facts.omitted, 1);
  assert.equal(rendered.usage.local.facts.omittedPinned, 0);
  assert.equal(rendered.usage.local.facts.truncated, true);
  assert.ok(!rendered.text.includes(meta1));
  assert.ok(!rendered.text.includes("first fact"));
  // One character tighter and the whole second entry is dropped as well; the tail still fits.
  const tighter = renderSnapshot(
    { local: catalogue(facts) },
    plainOptions({
      budgets: budgetsWith((b) => { b.local.facts = { maxChars: maxChars - 1, maxEntries: 8 }; }),
    }),
  );
  assert.equal(tighter.text, "[2 older facts not shown: memory_read({query})]");
  assert.equal(tighter.usage.local.facts.shown, 0);
  assert.equal(tighter.usage.local.facts.omitted, 2);
});

test("snapshot: oversized first entry is never cut; tail or empty is returned", () => {
  const huge = fact("x".repeat(500), "<!-- [ccccccc1] -->");
  const tailOnly = renderSnapshot(
    { local: catalogue([huge]) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: 80, maxEntries: 8 }; }) }),
  );
  assert.equal(tailOnly.text, "[1 older fact not shown: memory_read({query})]");
  assert.equal(tailOnly.usage.local.facts.shown, 0);
  assert.equal(tailOnly.usage.local.facts.chars, 46);
  assert.equal(tailOnly.usage.local.facts.totalChars, factBlock("x".repeat(500), "<!-- [ccccccc1] -->").length);
  assert.equal(tailOnly.usage.local.facts.truncated, true);

  const nothingFits = renderSnapshot(
    { local: catalogue([huge]) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: 10, maxEntries: 8 }; }) }),
  );
  assert.equal(nothingFits.text, "");
  assert.equal(nothingFits.usage.local.facts.chars, 0);
  assert.equal(nothingFits.usage.local.facts.omitted, 1);
  assert.equal(nothingFits.usage.local.facts.truncated, true);
  assert.equal(nothingFits.usage.local.facts.shown, 0);
});

test("snapshot: pinned overflow counts are accurate for all-pinned and mixed lists", () => {
  const facts = [
    fact("p1", "<!-- [ddddddd1] pin -->"),
    fact("u1", "<!-- [ddddddd2] -->"),
    fact("p2", "<!-- [ddddddd3] pin -->"),
    fact("p3", "<!-- [ddddddd4] pin -->"),
    fact("u2", "<!-- [ddddddd5] -->"),
  ];
  // Pinned in file order: p1, p2, p3. Unpinned newest first: u2, u1.
  const pinnedOnly = renderSnapshot(
    { local: catalogue(facts.filter((entry) => entry.meta?.includes("pin"))) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: 10000, maxEntries: 1 }; }) }),
  );
  assert.match(pinnedOnly.text, /\[2 pinned facts not shown: memory_read\(\{query\}\)\]$/);
  assert.equal(pinnedOnly.usage.local.facts.shown, 1);
  assert.equal(pinnedOnly.usage.local.facts.omitted, 2);
  assert.equal(pinnedOnly.usage.local.facts.omittedPinned, 2);

  const mixedTwo = renderSnapshot(
    { local: catalogue(facts) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: 10000, maxEntries: 2 }; }) }),
  );
  assert.match(mixedTwo.text, /\[1 pinned and 2 other facts not shown: memory_read\(\{query\}\)\]$/);
  assert.equal(mixedTwo.usage.local.facts.omittedPinned, 1);
  assert.equal(mixedTwo.usage.local.facts.omitted, 3);

  const mixedFour = renderSnapshot(
    { local: catalogue(facts) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: 10000, maxEntries: 4 }; }) }),
  );
  // Shows all three pinned and u2, leaves only u1.
  assert.match(mixedFour.text, /\[1 older fact not shown: memory_read\(\{query\}\)\]$/);
  assert.equal(mixedFour.usage.local.facts.omittedPinned, 0);
  assert.equal(mixedFour.usage.local.facts.omitted, 1);
});

test("snapshot: notes sort by modified desc, created desc, rel asc and drop whole lines", () => {
  const notes = [
    note("notes/a.md", "eeeeeee1", "A", "2026-01-01T00:00Z", "2026-01-03T00:00Z"),
    note("notes/b.md", "eeeeeee2", "B", "2026-01-02T00:00Z", "2026-01-03T00:00Z"),
    note("notes/d.md", "eeeeeee3", "D", "2026-01-01T00:00Z", "2026-01-03T00:00Z"),
    note("notes/c.md", "eeeeeee4", "C", "2026-01-04T00:00Z", "2026-01-02T00:00Z"),
    note("notes/e.md", "eeeeeee5", "E", "2026-01-05T00:00Z", "2026-01-01T00:00Z"),
  ];
  const rendered = renderSnapshot(
    { local: catalogue([], notes) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.notes = { maxChars: 10000, maxEntries: 3 }; }) }),
  );
  assert.equal(rendered.text, [
    "- [eeeeeee2] [[notes/b.md]] B",
    "- [eeeeeee1] [[notes/a.md]] A",
    "- [eeeeeee3] [[notes/d.md]] D",
    "[2 older notes not shown: memory_read({query})]",
  ].join("\n"));
  assert.equal(rendered.usage.local.notes.shown, 3);
  assert.equal(rendered.usage.local.notes.total, 5);
  assert.equal(rendered.usage.local.notes.omitted, 2);
  assert.equal(rendered.usage.local.notes.truncated, true);

  // Note-heavy bank: character budget keeps whole lines only.
  const line1 = "- [eeeeeee2] [[notes/b.md]] B";
  const tail = "[4 older notes not shown: memory_read({query})]";
  const tight = renderSnapshot(
    { local: catalogue([], notes) },
    plainOptions({
      budgets: budgetsWith((b) => { b.local.notes = { maxChars: line1.length + 1 + tail.length, maxEntries: 8 }; }),
    }),
  );
  assert.equal(tight.text, `${line1}\n${tail}`);
  assert.equal(tight.usage.local.notes.shown, 1);
  assert.equal(tight.usage.local.notes.omitted, 4);
  assert.ok(!tight.text.includes("notes/a.md"));
});

test("snapshot: known #note refs dedupe by default, dangling refs stay, true keeps all refs", () => {
  const localNotes = [note("notes/a.md", "fffffff1", "Alpha", "2026-01-01T00:00Z", "2026-01-01T00:00Z")];
  const globalNotes = [note("notes/g.md", "fffffff3", "Global", "2026-01-01T00:00Z", "2026-01-01T00:00Z")];
  const localFacts = [
    fact("normal fact", "<!-- [fffffff2] -->"),
    fact("#note [[notes/a.md]] Alpha", "<!-- 2026-01-01T00:00Z [fffffff1] -->"),
    fact("#note [[notes/missing.md]] Dangling", "<!-- [fffffff4] -->"),
  ];
  const globalFacts = [
    fact("#note [[notes/g.md]] Global", "<!-- [fffffff5] -->"),
    fact("#note [[notes/gone.md]] Dangling global", "<!-- [fffffff6] -->"),
  ];
  const input = { global: catalogue(globalFacts, globalNotes), local: catalogue(localFacts, localNotes) };

  const defaults = renderSnapshot(input, plainOptions({ budgets: wideBudgets() }));
  assert.equal(defaults.usage.global.facts.total, 1);
  assert.equal(defaults.usage.global.notes.total, 1);
  assert.equal(defaults.usage.local.facts.total, 2);
  assert.equal(defaults.usage.local.notes.total, 1);
  assert.doesNotMatch(defaults.text, /#note \[\[notes\/a\.md\]\]/);
  assert.doesNotMatch(defaults.text, /#note \[\[notes\/g\.md\]\]/);
  assert.match(defaults.text, /#note \[\[notes\/missing\.md\]\] Dangling/);
  assert.match(defaults.text, /#note \[\[notes\/gone\.md\]\] Dangling global/);
  assert.match(defaults.text, /- \[fffffff1\] \[\[notes\/a\.md\]\] Alpha/);
  assert.match(defaults.text, /- \[fffffff3\] \[\[notes\/g\.md\]\] Global/);

  const explicitFalse = renderSnapshot(
    input,
    plainOptions({ budgets: wideBudgets(), includeNoteRefs: false }),
  );
  assert.equal(explicitFalse.text, defaults.text);
  assert.equal(explicitFalse.usage.local.facts.total, 2);

  const explicitTrue = renderSnapshot(
    input,
    plainOptions({ budgets: wideBudgets(), includeNoteRefs: true }),
  );
  assert.equal(explicitTrue.usage.global.facts.total, 2);
  assert.equal(explicitTrue.usage.local.facts.total, 3);
  assert.match(explicitTrue.text, /#note \[\[notes\/a\.md\]\] Alpha/);
  assert.match(explicitTrue.text, /#note \[\[notes\/g\.md\]\] Global/);
  assert.match(explicitTrue.text, /#note \[\[notes\/missing\.md\]\] Dangling/);
  assert.match(explicitTrue.text, /- \[fffffff1\] \[\[notes\/a\.md\]\] Alpha/);
});

test("snapshot: sections are isolated; a full section never consumes another's budget", () => {
  const globalFacts = [
    fact("g1", "<!-- [11111111] -->"),
    fact("g2", "<!-- [11111112] -->"),
    fact("g3", "<!-- [11111113] -->"),
  ];
  const localFacts = [
    fact("l1", "<!-- [22222221] -->"),
    fact("l2", "<!-- [22222222] -->"),
  ];
  const localNotes = [
    note("notes/n1.md", "33333331", "N1", "2026-01-01T00:00Z", "2026-01-01T00:00Z"),
    note("notes/n2.md", "33333332", "N2", "2026-01-02T00:00Z", "2026-01-02T00:00Z"),
  ];
  const nested = scanOf([
    { rel: "a", facts: 1, notes: 0 },
    { rel: "b", facts: 2, notes: 1 },
  ]);
  const budgets = budgetsWith((b) => {
    b.global.facts = { maxChars: 10000, maxEntries: 1 };
    b.global.notes = { maxChars: 10000, maxEntries: 1 };
    b.local.facts = { maxChars: 10000, maxEntries: 2 };
    b.local.notes = { maxChars: 10000, maxEntries: 1 };
    b.nested = { maxChars: 10000, maxEntries: 1 };
  });
  const rendered = renderSnapshot(
    { global: catalogue(globalFacts), local: catalogue(localFacts, localNotes), nested },
    plainOptions({ budgets }),
  );
  assert.equal(rendered.usage.global.facts.shown, 1);
  assert.equal(rendered.usage.global.notes.total, 0);
  assert.equal(rendered.usage.local.facts.shown, 2);
  assert.equal(rendered.usage.local.facts.omitted, 0);
  assert.equal(rendered.usage.local.notes.shown, 1);
  assert.equal(rendered.usage.local.notes.omitted, 1);
  assert.equal(rendered.usage.nested.shown, 1);
  assert.equal(rendered.usage.nested.omitted, 1);
  assert.match(rendered.text, /g3/);
  assert.match(rendered.text, /l1/);
  assert.match(rendered.text, /l2/);
  assert.match(rendered.text, /notes\/n2\.md/);
  assert.match(rendered.text, /- a — 1 fact, 0 notes/);
  assert.doesNotMatch(rendered.text, /- b — 2 facts, 1 note/);
});

test("snapshot: nested banks sort depth then rel, count all omissions, and keep the header in budget", () => {
  const items = [
    { rel: "z/b", facts: 1, notes: 0 },
    { rel: "a", facts: 2, notes: 1 },
    { rel: "b/a", facts: 3, notes: 0 },
    { rel: "z/c", facts: 4, notes: 2 },
    { rel: "b", facts: 5, notes: 0 },
  ];
  const scan = scanOf(items);
  const sortedRel = ["a", "b", "b/a", "z/b", "z/c"];
  const header = `## Nested workspace memory\n${NESTED_SECTION_HEADER}`;
  const line = (rel: string) => {
    const item = items.find((entry) => entry.rel === rel)!;
    return `- ${rel} — ${item.facts} ${item.facts === 1 ? "fact" : "facts"}, ${item.notes} ${item.notes === 1 ? "note" : "notes"}`;
  };
  const tailFor = (omitted: number) => `- +${omitted} more (memory_status)`;

  const rendered = renderSnapshot(
    { global: catalogue(), local: catalogue(), nested: scan },
    plainOptions({
      nestedHeading: "## Nested workspace memory",
      nestedNote: NESTED_SECTION_HEADER,
      budgets: budgetsWith((b) => { b.nested = { maxChars: 10000, maxEntries: 2 }; }),
    }),
  );
  assert.equal(rendered.text, `${header}\n${line(sortedRel[0])}\n${line(sortedRel[1])}\n${tailFor(3)}`);
  assert.equal(rendered.usage.nested.total, 5);
  assert.equal(rendered.usage.nested.shown, 2);
  assert.equal(rendered.usage.nested.omitted, 3);
  assert.equal(rendered.usage.nested.truncated, true);

  // Exactly header + one bank + tail fits; the header counts in the budget.
  const oneBank = `${header}\n${line(sortedRel[0])}\n${tailFor(4)}`;
  const exact = renderSnapshot(
    { global: catalogue(), local: catalogue(), nested: scan },
    plainOptions({
      nestedHeading: "## Nested workspace memory",
      nestedNote: NESTED_SECTION_HEADER,
      budgets: budgetsWith((b) => { b.nested = { maxChars: oneBank.length, maxEntries: 6 }; }),
    }),
  );
  assert.equal(exact.text, oneBank);
  assert.equal(exact.usage.nested.shown, 1);
  assert.equal(exact.usage.nested.chars, oneBank.length);

  // Header + omission line still emitted when no bank fits, as long as it fits.
  const headerAndTail = `${header}\n${tailFor(5)}`;
  const none = renderSnapshot(
    { global: catalogue(), local: catalogue(), nested: scan },
    plainOptions({
      nestedHeading: "## Nested workspace memory",
      nestedNote: NESTED_SECTION_HEADER,
      budgets: budgetsWith((b) => { b.nested = { maxChars: headerAndTail.length, maxEntries: 6 }; }),
    }),
  );
  assert.equal(none.text, headerAndTail);
  assert.equal(none.usage.nested.shown, 0);
  assert.equal(none.usage.nested.omitted, 5);

  // Too tight even for the header and tail: nothing emitted, still truncated accurately.
  const empty = renderSnapshot(
    { global: catalogue(), local: catalogue(), nested: scan },
    plainOptions({
      nestedHeading: "## Nested workspace memory",
      nestedNote: NESTED_SECTION_HEADER,
      budgets: budgetsWith((b) => { b.nested = { maxChars: 10, maxEntries: 6 }; }),
    }),
  );
  assert.equal(empty.text, "");
  assert.equal(empty.usage.nested.chars, 0);
  assert.equal(empty.usage.nested.shown, 0);
  assert.equal(empty.usage.nested.total, 5);
  assert.equal(empty.usage.nested.truncated, true);

  const incomplete = renderSnapshot(
    { global: catalogue(), local: catalogue(), nested: scanOf(items, true) },
    plainOptions({
      nestedHeading: "## Nested workspace memory",
      nestedNote: NESTED_SECTION_HEADER,
      budgets: budgetsWith((b) => { b.nested = { maxChars: 10000, maxEntries: 6 }; }),
    }),
  );
  assert.ok(incomplete.text.startsWith(`${header} [scan incomplete]\n`));
  assert.equal(incomplete.usage.nested.truncated, true);
});

test("snapshot: trust framing and headings stay outside content budgets and are configurable", () => {
  const block = factBlock("one fact", "<!-- [44444441] -->");
  const rendered = renderSnapshot(
    { local: catalogue([fact("one fact", "<!-- [44444441] -->")]) },
    {
      projectName: "proj",
      budgets: budgetsWith((b) => { b.local.facts = { maxChars: block.length, maxEntries: 8 }; }),
      wrap: false,
    },
  );
  assert.equal(rendered.usage.local.facts.chars, block.length);
  assert.equal(rendered.usage.contentChars, block.length);
  assert.equal(
    rendered.text,
    `${SNAPSHOT_INTRO}\n\n## Project memory (proj)\n\n### Facts\n\n${block}`,
  );
  assert.equal(rendered.usage.chars, rendered.text.length);
  assert.ok(rendered.usage.chars > block.length, "framing adds characters above the content budget");

  const custom = renderSnapshot(
    {
      global: catalogue([fact("g", "<!-- [44444442] -->")]),
      local: catalogue([fact("l", "<!-- [44444443] -->")]),
      nested: scanOf([{ rel: "child", facts: 1, notes: 0 }]),
    },
    {
      intro: "CUSTOM FRAMING",
      globalHeading: "GLOBAL",
      projectHeading: "PROJECT",
      factsHeading: "FACTS",
      notesHeading: "NOTES",
      nestedHeading: "NESTED",
      nestedNote: "NESTED NOTE",
      tag: "memory",
      budgets: wideBudgets(),
    },
  );
  assert.ok(custom.text.startsWith("<memory>\n\nCUSTOM FRAMING\n\nGLOBAL\n\nFACTS\n\n"));
  assert.match(custom.text, /PROJECT\n\nFACTS\n\n<!-- \[44444443\] -->\nl/);
  assert.match(custom.text, /NESTED\nNESTED NOTE\n- child — 1 fact, 0 notes\n\n<\/memory>$/);

  const noHeadings = renderSnapshot(
    { local: catalogue([fact("l")]) },
    {
      intro: null,
      globalHeading: null,
      projectHeading: null,
      factsHeading: null,
      notesHeading: null,
      nestedHeading: null,
      tag: null,
      budgets: wideBudgets(),
    },
  );
  assert.equal(noHeadings.text, "l");
});

test("snapshot: rendering is byte-stable and does not mutate inputs", () => {
  const facts = [
    fact("b", "<!-- [55555552] -->"),
    fact("a", "<!-- [55555551] pin -->"),
  ];
  const notes = [
    note("notes/z.md", "55555556", "Z", "2026-01-01T00:00Z", "2026-01-01T00:00Z"),
    note("notes/a.md", "55555555", "A", "2026-01-01T00:00Z", "2026-01-01T00:00Z"),
  ];
  const nested = scanOf([
    { rel: "z", facts: 1, notes: 0 },
    { rel: "a/b", facts: 1, notes: 0 },
    { rel: "a", facts: 1, notes: 0 },
  ]);
  const input = { global: catalogue(), local: catalogue(facts, notes), nested };
  const snapshotBefore = JSON.stringify({
    facts: facts.map((entry) => ({ ...entry })),
    notes: notes.map((entry) => ({ ...entry, metadata: { ...entry.metadata }, entry: { ...entry.entry } })),
    stores: nested.stores.map((store) => ({ ...store })),
  });
  const options: RenderOptions = { projectName: "proj", budgets: wideBudgets() };
  const first = renderSnapshot(input, options);
  const second = renderSnapshot(input, options);
  assert.equal(first.text, second.text);
  assert.deepEqual(first.usage, second.usage);
  assert.deepEqual(first.state, second.state);
  assert.equal(JSON.stringify({
    facts: facts.map((entry) => ({ ...entry })),
    notes: notes.map((entry) => ({ ...entry, metadata: { ...entry.metadata }, entry: { ...entry.entry } })),
    stores: nested.stores.map((store) => ({ ...store })),
  }), snapshotBefore);
  assert.ok(first.text.indexOf("notes/a.md") < first.text.indexOf("notes/z.md"));
  assert.ok(first.text.indexOf("- a —") < first.text.indexOf("- a/b —"));
});

test("snapshot: note timestamps sort chronologically across offsets, seconds and fractions", () => {
  const notes = [
    note("notes/a.md", "77777771", "A", "2026-01-01T00:00Z", "2026-01-03T00:00:00Z"),
    note("notes/b.md", "77777772", "B", "2026-01-02T00:00Z", "2026-01-02T19:00:00-05:00"),
    note("notes/c.md", "77777773", "C", "2026-01-03T00:00Z", "2026-01-03T01:00:00+02:00"),
    note("notes/d.md", "77777774", "D", "2026-01-02T00:00Z", "2026-01-02T23:30:00.500Z"),
    note("notes/e.md", "77777775", "E", "2026-01-02T00:00Z", "2026-01-02T23:30:00Z"),
  ];
  const rendered = renderSnapshot(
    { local: catalogue([], notes) },
    plainOptions({ budgets: wideBudgets() }),
  );
  // b and a are the same instant (19:00-05:00 = 00:00Z), so created desc puts b first.
  // d has a fractional second after e; c is 01:00+02:00 = 23:00Z, older than both.
  assert.equal(rendered.text, [
    "- [77777772] [[notes/b.md]] B",
    "- [77777771] [[notes/a.md]] A",
    "- [77777774] [[notes/d.md]] D",
    "- [77777775] [[notes/e.md]] E",
    "- [77777773] [[notes/c.md]] C",
  ].join("\n"));
});

test("snapshot: zero budgets omit every section with accurate usage", () => {
  const zero = { maxChars: 0, maxEntries: 0 };
  const zeroBudgets: SnapshotBudgets = {
    global: { facts: { ...zero }, notes: { ...zero } },
    local: { facts: { ...zero }, notes: { ...zero } },
    nested: { ...zero },
  };
  const facts = [fact("one", "<!-- [99999991] -->"), fact("two", "<!-- [99999992] -->")];
  const notes = [note("notes/a.md", "99999993", "Alpha", "2026-01-01T00:00Z", "2026-01-01T00:00Z")];
  const rendered = renderSnapshot(
    { local: catalogue(facts, notes), nested: scanOf([{ rel: "child", facts: 1, notes: 0 }]) },
    plainOptions({ budgets: zeroBudgets }),
  );
  assert.equal(rendered.text, "");
  assert.equal(rendered.usage.chars, 0);
  assert.equal(rendered.usage.local.facts.chars, 0);
  assert.equal(rendered.usage.local.facts.shown, 0);
  assert.equal(rendered.usage.local.facts.total, 2);
  assert.equal(rendered.usage.local.facts.omitted, 2);
  assert.equal(rendered.usage.local.facts.truncated, true);
  assert.ok(rendered.usage.local.facts.totalChars > 0);
  assert.equal(rendered.usage.local.notes.omitted, 1);
  assert.equal(rendered.usage.nested.omitted, 1);
  assert.equal(rendered.usage.nested.truncated, true);

  const entriesZero = budgetsWith((b) => {
    b.local.facts = { maxChars: 10000, maxEntries: 0 };
  });
  const tailOnly = renderSnapshot(
    { local: catalogue(facts) },
    plainOptions({ budgets: entriesZero }),
  );
  assert.equal(tailOnly.text, "[2 older facts not shown: memory_read({query})]");
  assert.equal(tailOnly.usage.local.facts.shown, 0);
  assert.equal(tailOnly.usage.local.facts.chars, tailOnly.text.length);
});

test("snapshot: non-finite and negative budgets are rejected; fractions are floored", () => {
  for (const bad of [Infinity, -Infinity, NaN, -1]) {
    const budgets = budgetsWith((b) => { b.local.facts.maxChars = bad; });
    assert.throws(
      () => renderSnapshot({ local: catalogue([]) }, plainOptions({ budgets })),
      RangeError,
      `maxChars ${String(bad)} must throw even for an empty store`,
    );
    const entriesBudgets = budgetsWith((b) => { b.local.notes.maxEntries = bad; });
    assert.throws(
      () => renderSnapshot({ local: catalogue([]) }, plainOptions({ budgets: entriesBudgets })),
      RangeError,
    );
    assert.throws(() => fitWholeEntries(["a"], { maxChars: bad }), RangeError);
    assert.throws(() => fitWholeEntries(["a"], { maxChars: 10, maxEntries: bad }), RangeError);
    assert.throws(() => fitWholeEntries([], { maxChars: bad }), RangeError);
    assert.throws(() => fitWholeEntries(["a"], { maxChars: 10, pinned: bad }), RangeError);
  }
  const floored = renderSnapshot(
    { local: catalogue([fact("one"), fact("two"), fact("three")]) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: 10000, maxEntries: 1.9 }; }) }),
  );
  assert.equal(floored.usage.local.facts.shown, 1);
  const fitted = fitWholeEntries(["aaa", "bbb"], { maxChars: 5.9, maxEntries: 2.9 });
  assert.equal(fitted.shown, 0, "5.9 floors to 5, shorter than the omission line and blocks");
});

test("snapshot: unicode is counted in UTF-16 units and entries are never split", () => {
  const meta = "<!-- [88888881] -->";
  const line = "Ship 🚀🔥 café 𝄞";
  const block = factBlock(line, meta);
  assert.equal("🚀".length, 2);
  const exact = renderSnapshot(
    { local: catalogue([fact(line, meta)]) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: block.length, maxEntries: 8 }; }) }),
  );
  assert.equal(exact.text, block);
  assert.equal(exact.usage.local.facts.chars, block.length);
  assert.equal(exact.text.toWellFormed(), exact.text);

  const oneShort = renderSnapshot(
    { local: catalogue([fact(line, meta)]) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.facts = { maxChars: block.length - 1, maxEntries: 8 }; }) }),
  );
  assert.equal(oneShort.text, "");
  assert.equal(oneShort.usage.local.facts.shown, 0);
  assert.equal(oneShort.text.toWellFormed(), oneShort.text);

  const description = "Café 𝄞 with enough padding to leave room for the omission line";
  const noteLine = `- [88888882] [[notes/🚀.md]] ${description}`;
  const notes = [note("notes/🚀.md", "88888882", description, "2026-01-01T00:00Z", "2026-01-01T00:00Z")];
  const noteFit = renderSnapshot(
    { local: catalogue([], notes) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.notes = { maxChars: noteLine.length, maxEntries: 8 }; }) }),
  );
  assert.equal(noteFit.text, noteLine);
  assert.equal(noteFit.usage.local.notes.chars, noteLine.length);
  assert.equal(noteFit.text.toWellFormed(), noteFit.text);
  const noteDropped = renderSnapshot(
    { local: catalogue([], notes) },
    plainOptions({ budgets: budgetsWith((b) => { b.local.notes = { maxChars: noteLine.length - 1, maxEntries: 8 }; }) }),
  );
  assert.equal(noteDropped.text, "[1 older note not shown: memory_read({query})]");
  assert.equal(noteDropped.usage.local.notes.shown, 0);
  assert.equal(noteDropped.text.toWellFormed(), noteDropped.text);

  const fitted = fitWholeEntries(["a🚀b", "c"], {
    maxChars: 3,
    maxEntries: 1,
    tail: () => "",
  });
  assert.equal(fitted.text, "");
  assert.equal(fitted.shown, 0);
  assert.equal(fitted.text.toWellFormed(), fitted.text);
});

test("snapshot: fitWholeEntries fits the largest k, handles header and empty tail, and sectionUsage totals", () => {
  const blocks = ["aaaa", "bbbb", "cccc"];
  const fitted = fitWholeEntries(blocks, {
    maxChars: 100,
    maxEntries: 2,
    separator: "\n--\n",
    tail: (counts) => `...${counts.omitted}`,
  });
  assert.equal(fitted.text, "aaaa\n--\nbbbb\n--\n...1");
  assert.equal(fitted.shown, 2);
  assert.equal(fitted.omitted, 1);
  assert.equal(fitted.chars, fitted.text.length);
  assert.equal(fitted.totalChars, "aaaa\n--\nbbbb\n--\ncccc".length);

  const header = fitWholeEntries(blocks, {
    maxChars: 100,
    maxEntries: 2,
    separator: "\n",
    header: "HEAD",
    pinned: 1,
    tail: (counts) => `(${counts.omittedPinned}/${counts.omitted})`,
  });
  assert.equal(header.text, "HEAD\naaaa\nbbbb\n(0/1)");
  assert.equal(header.totalChars, "HEAD\naaaa\nbbbb\ncccc".length);

  const zeroHeader = fitWholeEntries(blocks, {
    maxChars: "HEAD\n+3".length,
    maxEntries: 3,
    separator: "\n",
    header: "HEAD",
    tail: (counts) => `+${counts.omitted}`,
  });
  assert.equal(zeroHeader.text, "HEAD\n+3");
  assert.equal(zeroHeader.shown, 0);
  assert.equal(zeroHeader.truncated, true);

  const combined = sectionUsage(
    { ...emptyUse(), chars: 10, shown: 2, total: 3, omitted: 1, omittedPinned: 1, truncated: true, totalChars: 40 },
    { ...emptyUse(), chars: 5, shown: 1, total: 1, totalChars: 5 },
  );
  assert.deepEqual(combined, {
    chars: 15,
    shown: 3,
    total: 4,
    omitted: 1,
    omittedPinned: 1,
    truncated: true,
    totalChars: 45,
  });
  const combinedArray = sectionUsage([
    { ...emptyUse(), chars: 1, totalChars: 2 },
    { ...emptyUse(), chars: 3, totalChars: 4, truncated: true },
  ]);
  assert.equal(combinedArray.chars, 4);
  assert.equal(combinedArray.totalChars, 6);
  assert.equal(combinedArray.truncated, true);
});

async function tempStore(t: TestContext): Promise<StorePaths> {
  const root = await mkdtemp(join(tmpdir(), "pi-remember-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = resolveStores(root, join(root, "global"), ".agents").local;
  const init = await initializeMemory(paths);
  assert.equal(init.status, "initialized");
  return paths;
}

test("snapshot: state comes from the same catalogue read and note bodies are never read", async (t) => {
  const paths = await tempStore(t);
  const added = await appendEntry(paths, "first durable fact");
  assert.equal(added.duplicate, false);
  const bodySentinel = "BODY_SENTINEL_DO_NOT_INJECT";
  const stored = await writeNote(paths, "Deploy target", `${bodySentinel}\n`, "deploy-target");
  assert.equal(stored.duplicate, false);

  const local = await readCatalogueWithEntries(paths);
  const nested = scanOf([{ rel: "child", facts: 1, notes: 0 }]);
  const rendered = renderSnapshot(
    { global: catalogue(), local, nested },
    { projectName: "proj", budgets: wideBudgets() },
  );
  assert.deepEqual(rendered.state, stateFromCatalogue(local, nested));
  const expectedState: SnapshotState = {
    facts: local.facts,
    notes: local.notes.map((noteRecord) => ({
      id: noteRecord.metadata.id,
      rel: noteRecord.rel,
      description: noteRecord.metadata.description,
      created: noteRecord.metadata.created,
      modified: noteRecord.metadata.modified,
    })),
    nested: [{ rel: "child", facts: 1, notes: 0 }],
  };
  assert.deepEqual(rendered.state, expectedState);
  assert.ok(!rendered.text.includes(bodySentinel));
  assert.ok(!JSON.stringify(rendered.state).includes(bodySentinel));
  assert.match(rendered.text, /Deploy target/);
  assert.match(rendered.text, /first durable fact/);
  assert.equal(DEFAULT_SNAPSHOT_BUDGETS.local.facts.maxEntries, 8);
});
