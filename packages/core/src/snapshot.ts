import { describeCounts, type NestedScan, type NestedStore } from "./discover.ts";
import { stateFromCatalogue, type SnapshotState } from "./delta.ts";
import { isPinned, noteReference, type Catalogue, type MemoryEntry, type NoteRecord } from "./store.ts";
import { NESTED_SECTION_HEADER, SNAPSHOT_INTRO } from "./text.ts";

/**
 * Host-neutral, structured snapshot rendering.
 *
 * Facts, note descriptions and nested banks each have their own character and
 * entry-count budget. Entries are atomic: a fact line, its metadata comment and
 * a note catalogue line are never cut in half. When a budget excludes entries,
 * one omission line says how many did not fit. Fixed trust framing and section
 * headings stay outside every content budget.
 *
 * This module is pure: it takes already-read catalogues and a nested scan, never
 * touches the filesystem, and returns deterministic bytes plus usage and the
 * snapshot state for the same catalogue read. `buildSnapshot` and
 * `middleTruncate` remain in `inject.ts` for compatibility.
 */

/** One section's limits. `maxChars` counts the section body and its omission line. */
export interface SectionBudget {
  /** Characters the section body, omission line included, may use. */
  maxChars: number;
  /** Whole entries the section may show. Omission counts still include all entries. */
  maxEntries: number;
}

/** Independent facts and note budgets for one scope. */
export interface ScopeBudget {
  facts: SectionBudget;
  notes: SectionBudget;
}

/** Independent budgets for the global scope, the project scope and nested banks. */
export interface SnapshotBudgets {
  global: ScopeBudget;
  local: ScopeBudget;
  nested: SectionBudget;
}

/** Default entries-per-section counts and character caps follow Pi Pocket's project defaults. */
export const DEFAULT_SNAPSHOT_BUDGETS: SnapshotBudgets = {
  global: {
    facts: { maxChars: 1200, maxEntries: 8 },
    notes: { maxChars: 400, maxEntries: 8 },
  },
  local: {
    facts: { maxChars: 1200, maxEntries: 8 },
    notes: { maxChars: 400, maxEntries: 8 },
  },
  nested: { maxChars: 400, maxEntries: 6 },
};

/** What one rendered section used, and what its budget left out. */
export interface SectionUse {
  /** Characters in the rendered section body (omission line included). */
  chars: number;
  /** Entries shown. */
  shown: number;
  /** Entries available before the budget. */
  total: number;
  /** Entries available but not shown. */
  omitted: number;
  /** Omitted entries that were pinned facts (always 0 for notes and nested banks). */
  omittedPinned: number;
  /** True when anything was left out, or a nested scan was incomplete. */
  truncated: boolean;
  /** Characters all entries would have taken without any budget. */
  totalChars: number;
}

/** Per-section usage and totals for one render. */
export interface RenderUsage {
  global: { facts: SectionUse; notes: SectionUse };
  local: { facts: SectionUse; notes: SectionUse };
  nested: SectionUse;
  /** Characters in the full rendered text, framing and headings included. */
  chars: number;
  /** Sum of every section's rendered `chars` (bodies and omission lines only). */
  contentChars: number;
  /** Sum of every section's `totalChars` (all entries, no budget). */
  totalChars: number;
  /** Sum of every section's `shown` entries. */
  shown: number;
  /** Sum of every section's `total` entries. */
  total: number;
  /** True when any section is truncated or a nested scan was incomplete. */
  truncated: boolean;
}

/** Counting context passed to an omission-line formatter. */
export interface FitTailCounts {
  omitted: number;
  omittedPinned: number;
  omittedOthers: number;
}

/** Options for fitting whole blocks into one section budget. */
export interface FitWholeEntriesOptions {
  /** Character budget for the rendered section, header and omission line included. */
  maxChars: number;
  /** Whole blocks shown at most. Default: no entry-count limit. */
  maxEntries?: number;
  /** Joiner between blocks and before the omission line when there is no header. Default `\n\n`. */
  separator?: string;
  /** Leading text counted in the budget and joined to the body with one newline. */
  header?: string;
  /** Leading blocks that are pinned facts, for accurate pinned-overflow counts. */
  pinned?: number;
  /** Omission-line text for the counts that did not fit. */
  tail?: (counts: FitTailCounts) => string;
}

/** A fitted section body together with its usage numbers. */
export interface FittedSection extends SectionUse {
  text: string;
}

/** Input to `renderSnapshot`: catalogues and a nested scan that were already read. */
export interface SnapshotInput {
  /** Global catalogue, when the host has one. */
  global?: Catalogue | null;
  /** Project catalogue; the returned state is derived from this catalogue. */
  local?: Catalogue | null;
  /** Nested-bank scan or its already-selected stores. */
  nested?: NestedScan | NestedStore[] | null;
}

/** Configuration for `renderSnapshot`. All framing fields stay outside content budgets. */
export interface RenderOptions {
  /** Section budgets. Default `DEFAULT_SNAPSHOT_BUDGETS`. */
  budgets?: SnapshotBudgets;
  /** Project name in the default project heading. */
  projectName?: string;
  /** Include `#note [[...]]` reference lines from `MEMORY.md` as facts. Default true. */
  includeNoteRefs?: boolean;
  /** Fixed trust framing above the sections. Default `SNAPSHOT_INTRO`; empty omits it. */
  intro?: string | null;
  /** Global scope heading. `null` or `""` omits it. */
  globalHeading?: string | null;
  /** Project scope heading. `null` or `""` omits it. Default includes `projectName`. */
  projectHeading?: string | null;
  /** Facts subheading. `null` or `""` omits it. */
  factsHeading?: string | null;
  /** Note titles subheading. `null` or `""` omits it. */
  notesHeading?: string | null;
  /** Nested-bank heading, counted in the nested budget. `null` or `""` omits it. */
  nestedHeading?: string | null;
  /** Nested-bank explanation line, counted in the nested budget. */
  nestedNote?: string | null;
  /** Suffix added to the nested explanation when discovery was incomplete. */
  nestedIncompleteSuffix?: string;
  /** Enclosing tag name. Default `remember`; `null` emits no wrapper. */
  tag?: string | null;
  /** Emit the enclosing tag lines. Default true when a tag is present. */
  wrap?: boolean;
}

/** The result of one pure render: bytes, usage and state from the same catalogue read. */
export interface RenderedSection {
  text: string;
  usage: RenderUsage;
  /** Ledger state derived from the local catalogue and the nested scan. */
  state: SnapshotState;
}

const DEFAULT_GLOBAL_HEADING = "## Global memory";
const DEFAULT_PROJECT_HEADING = "## Project memory";
const DEFAULT_FACTS_HEADING = "### Facts";
const DEFAULT_NOTES_HEADING = "### Note titles";
const DEFAULT_NESTED_HEADING = "## Nested workspace memory";
const DEFAULT_NESTED_INCOMPLETE = " [scan incomplete]";

/** Code-unit comparison: stable regardless of the host locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function emptyUse(): SectionUse {
  return { chars: 0, shown: 0, total: 0, omitted: 0, omittedPinned: 0, truncated: false, totalChars: 0 };
}

function useOnly(fitted: FittedSection): SectionUse {
  return {
    chars: fitted.chars,
    shown: fitted.shown,
    total: fitted.total,
    omitted: fitted.omitted,
    omittedPinned: fitted.omittedPinned,
    truncated: fitted.truncated,
    totalChars: fitted.totalChars,
  };
}

function limitValue(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * Fit whole blocks into one section budget.
 *
 * Picks the largest `k <= maxEntries` whose blocks, optional header and
 * omission line fit `maxChars`. If no block fits but the omission line alone
 * does, it returns the omission line; if even that does not fit, it returns
 * `""` with `truncated: true`. A block is never cut.
 */
export function fitWholeEntries(
  blocks: readonly string[],
  options: FitWholeEntriesOptions,
): FittedSection {
  const total = blocks.length;
  if (total === 0) return { text: "", ...emptyUse() };

  const maxChars = limitValue(options.maxChars, 0);
  const maxEntries = limitValue(options.maxEntries, total);
  const separator = options.separator ?? "\n\n";
  const header = options.header ?? "";
  const pinnedCount = Math.min(total, limitValue(options.pinned, 0));
  const tail = options.tail ?? ((counts: FitTailCounts) => `[${counts.omitted} more not shown]`);

  // prefix[k] is the joined length of the first k blocks with separators between them.
  const prefix: number[] = [0];
  for (let index = 0; index < total; index++) {
    prefix.push(prefix[index] + blocks[index].length + (index === 0 ? 0 : separator.length));
  }

  const tailText = (kept: number): string => {
    const omitted = total - kept;
    if (omitted <= 0) return "";
    const omittedPinned = pinnedCount - Math.min(kept, pinnedCount);
    return tail({
      omitted,
      omittedPinned,
      omittedOthers: omitted - omittedPinned,
    });
  };

  const render = (kept: number): string => {
    const body = kept > 0 ? blocks.slice(0, kept).join(separator) : "";
    const omission = tailText(kept);
    if (header !== "") {
      return [header, body, omission].filter((part) => part !== "").join("\n");
    }
    return [body, omission].filter((part) => part !== "").join(separator);
  };

  const lengthOf = (kept: number): number => {
    const body = kept > 0 ? prefix[kept] : 0;
    const omission = tailText(kept);
    if (header !== "") {
      return header.length +
        (body > 0 ? 1 + body : 0) +
        (omission !== "" ? 1 + omission.length : 0);
    }
    if (body > 0 && omission !== "") return body + separator.length + omission.length;
    if (body > 0) return body;
    return omission.length;
  };

  const limit = Math.min(total, maxEntries);
  let shown = -1;
  // Check every candidate; a larger k may fit even if a smaller one does not.
  for (let candidate = 1; candidate <= limit; candidate++) {
    if (lengthOf(candidate) <= maxChars) shown = candidate;
  }

  let text: string;
  if (shown >= 1) {
    text = render(shown);
  } else {
    shown = 0;
    const only = header !== ""
      ? [header, tailText(0)].filter((part) => part !== "").join("\n")
      : tailText(0);
    text = only.length <= maxChars ? only : "";
  }

  const fullBody = prefix[total];
  const totalChars = header !== "" && fullBody > 0 ? header.length + 1 + fullBody : fullBody;
  const omitted = total - shown;
  return {
    text,
    chars: text.length,
    shown,
    total,
    omitted,
    omittedPinned: pinnedCount - Math.min(shown, pinnedCount),
    truncated: omitted > 0,
    totalChars,
  };
}

/** Combine several section uses into one total record, for status and CLI lines. */
export function sectionUsage(sections: readonly SectionUse[]): SectionUse;
export function sectionUsage(...sections: SectionUse[]): SectionUse;
export function sectionUsage(...input: (SectionUse | readonly SectionUse[])[]): SectionUse {
  const list: SectionUse[] = [];
  for (const item of input) {
    if (Array.isArray(item)) list.push(...item);
    else list.push(item as SectionUse);
  }
  const total = emptyUse();
  for (const section of list) {
    total.chars += section.chars;
    total.shown += section.shown;
    total.total += section.total;
    total.omitted += section.omitted;
    total.omittedPinned += section.omittedPinned;
    total.truncated = total.truncated || section.truncated;
    total.totalChars += section.totalChars;
  }
  return total;
}

function factTail(counts: FitTailCounts): string {
  const noun = counts.omitted === 1 ? "fact" : "facts";
  if (counts.omittedPinned === 0) {
    return `[${counts.omitted} older ${noun} not shown: memory_read({query})]`;
  }
  const parts = [`${counts.omittedPinned} pinned`];
  if (counts.omittedOthers > 0) parts.push(`${counts.omittedOthers} other`);
  return `[${parts.join(" and ")} ${noun} not shown: memory_read({query})]`;
}

function noteTail(counts: FitTailCounts): string {
  const noun = counts.omitted === 1 ? "note" : "notes";
  return `[${counts.omitted} older ${noun} not shown: memory_read({query})]`;
}

function nestedTail(counts: FitTailCounts): string {
  return `- +${counts.omitted} more (memory_status)`;
}

function fitFacts(facts: readonly MemoryEntry[], budget: SectionBudget, includeNoteRefs: boolean): FittedSection {
  const candidates = includeNoteRefs
    ? facts
    : facts.filter((entry) => noteReference(entry) === null);
  const pinned = candidates.filter((entry) => isPinned(entry));
  const others = candidates.filter((entry) => !isPinned(entry)).reverse();
  const ordered = [...pinned, ...others];
  const blocks = ordered.map((entry) => entry.meta ? `${entry.meta}\n${entry.line}` : entry.line);
  return fitWholeEntries(blocks, {
    maxChars: budget.maxChars,
    maxEntries: budget.maxEntries,
    separator: "\n\n",
    pinned: pinned.length,
    tail: factTail,
  });
}

function fitNotes(notes: readonly NoteRecord[], budget: SectionBudget): FittedSection {
  const ordered = [...notes].sort((a, b) =>
    compareText(b.metadata.modified, a.metadata.modified) ||
    compareText(b.metadata.created, a.metadata.created) ||
    compareText(a.rel, b.rel));
  const blocks = ordered.map((note) =>
    `- [${note.metadata.id}] [[${note.rel}]] ${note.metadata.description}`);
  return fitWholeEntries(blocks, {
    maxChars: budget.maxChars,
    maxEntries: budget.maxEntries,
    separator: "\n",
    tail: noteTail,
  });
}

function nestedParts(nested: NestedScan | NestedStore[] | null | undefined): {
  stores: NestedStore[];
  truncated: boolean;
} {
  if (nested === null || nested === undefined) return { stores: [], truncated: false };
  if (Array.isArray(nested)) return { stores: nested, truncated: false };
  return { stores: nested.stores, truncated: nested.truncated };
}

function nestedDepth(rel: string): number {
  return rel.split("/").length;
}

function fitNested(
  nested: NestedScan | NestedStore[] | null | undefined,
  budget: SectionBudget,
  options: RenderOptions,
): FittedSection {
  const parts = nestedParts(nested);
  if (parts.stores.length === 0) {
    const use = emptyUse();
    return { text: "", ...use, truncated: parts.truncated };
  }
  const ordered = [...parts.stores].sort((a, b) =>
    nestedDepth(a.rel) - nestedDepth(b.rel) || compareText(a.rel, b.rel));
  const blocks = ordered.map((store) =>
    `- ${store.rel} — ${describeCounts(store.facts, store.notes)}`);
  const heading = options.nestedHeading === undefined
    ? DEFAULT_NESTED_HEADING
    : options.nestedHeading ?? "";
  const note = options.nestedNote === undefined
    ? NESTED_SECTION_HEADER
    : options.nestedNote ?? "";
  const suffix = parts.truncated
    ? (options.nestedIncompleteSuffix === undefined ? DEFAULT_NESTED_INCOMPLETE : options.nestedIncompleteSuffix)
    : "";
  const header = [
    heading,
    note === "" ? "" : `${note}${suffix}`,
  ].filter((line) => line !== "").join("\n");
  const fitted = fitWholeEntries(blocks, {
    maxChars: budget.maxChars,
    maxEntries: budget.maxEntries,
    separator: "\n",
    header,
    tail: nestedTail,
  });
  return { ...fitted, truncated: fitted.truncated || parts.truncated };
}

function withHeading(heading: string | null | undefined, body: string): string {
  if (body === "") return "";
  return heading ? `${heading}\n\n${body}` : body;
}

/**
 * Render one complete snapshot from already-read catalogues and nested banks.
 *
 * Every input is treated as immutable, and identical input plus options always
 * yields identical bytes. The returned `state` comes from the same local
 * catalogue and nested scan, so a ledger never needs a second store read.
 */
export function renderSnapshot(input: SnapshotInput, options: RenderOptions = {}): RenderedSection {
  const budgets = options.budgets ?? DEFAULT_SNAPSHOT_BUDGETS;
  const includeNoteRefs = options.includeNoteRefs ?? true;
  const globalCatalogue = input.global ?? { text: "", facts: [], notes: [] };
  const localCatalogue = input.local ?? { text: "", facts: [], notes: [] };
  const state = stateFromCatalogue(localCatalogue, input.nested ?? undefined);

  const globalFacts = fitFacts(globalCatalogue.facts, budgets.global.facts, includeNoteRefs);
  const globalNotes = fitNotes(globalCatalogue.notes, budgets.global.notes);
  const localFacts = fitFacts(localCatalogue.facts, budgets.local.facts, includeNoteRefs);
  const localNotes = fitNotes(localCatalogue.notes, budgets.local.notes);
  const nestedFit = fitNested(input.nested, budgets.nested, options);

  const factsHeading = options.factsHeading === undefined ? DEFAULT_FACTS_HEADING : options.factsHeading;
  const notesHeading = options.notesHeading === undefined ? DEFAULT_NOTES_HEADING : options.notesHeading;
  const globalHeading = options.globalHeading === undefined ? DEFAULT_GLOBAL_HEADING : options.globalHeading;
  const projectHeading = options.projectHeading === undefined
    ? (options.projectName ? `${DEFAULT_PROJECT_HEADING} (${options.projectName})` : DEFAULT_PROJECT_HEADING)
    : options.projectHeading;

  const scope = (heading: string | null | undefined, facts: FittedSection, notes: FittedSection): string => {
    const factPart = withHeading(factsHeading, facts.text);
    const notePart = withHeading(notesHeading, notes.text);
    const body = [factPart, notePart].filter((part) => part !== "").join("\n\n");
    if (body === "") return "";
    return heading ? `${heading}\n\n${body}` : body;
  };

  const globalBlock = scope(globalHeading, globalFacts, globalNotes);
  const localBlock = scope(projectHeading, localFacts, localNotes);
  const nestedText = nestedFit.text;
  const contentParts = [globalBlock, localBlock, nestedText].filter((part) => part !== "");

  const globalUse = { facts: useOnly(globalFacts), notes: useOnly(globalNotes) };
  const localUse = { facts: useOnly(localFacts), notes: useOnly(localNotes) };
  const nestedUse = useOnly(nestedFit);
  const sectionUses = [
    globalUse.facts, globalUse.notes,
    localUse.facts, localUse.notes,
    nestedUse,
  ];
  const combined = sectionUsage(...sectionUses);

  if (contentParts.length === 0) {
    const usage: RenderUsage = {
      global: globalUse,
      local: localUse,
      nested: nestedUse,
      chars: 0,
      contentChars: combined.chars,
      totalChars: combined.totalChars,
      shown: combined.shown,
      total: combined.total,
      truncated: combined.truncated,
    };
    return { text: "", usage, state };
  }

  const intro = options.intro === undefined ? SNAPSHOT_INTRO : options.intro ?? "";
  const parts = [intro, ...contentParts].filter((part) => part !== "");
  const body = parts.join("\n\n");
  const tag = options.tag === undefined ? "remember" : options.tag;
  const wrap = (options.wrap ?? true) && tag !== null && tag !== "";
  const text = wrap ? `<${tag}>\n\n${body}\n\n</${tag}>` : body;

  const usage: RenderUsage = {
    global: globalUse,
    local: localUse,
    nested: nestedUse,
    chars: text.length,
    contentChars: combined.chars,
    totalChars: combined.totalChars,
    shown: combined.shown,
    total: combined.total,
    truncated: combined.truncated,
  };
  return { text, usage, state };
}
