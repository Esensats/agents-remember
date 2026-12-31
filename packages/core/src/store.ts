import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { chmod, link, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, isAbsolute, relative, resolve, sep } from "node:path";
import { minuteStamp, parseNote, readNoteHeader, serializeNote, type NoteMetadata } from "./notes.ts";
import { factTooLong, normalizeFact, rawFactTooLong, tokenize } from "./text.ts";
import {
  readStoreRevision, storeHasPendingMutation, withStoreMutation,
  StoreRevisionError, type StoreLockHandle,
} from "./coordination.ts";
export type { NoteMetadata } from "./notes.ts";
export * from "./coordination.ts";

/** Record intent, publish one state change, bump the revision, and clear intent. */
async function commitWithRevision<T>(
  handle: StoreLockHandle,
  store: StorePaths,
  publish: () => Promise<T>,
): Promise<T> {
  await handle.beginRevisionIntent();
  let result: T;
  try {
    result = await publish();
  } catch (error) {
    try {
      await handle.clearRevisionIntent();
    } catch {
      // Preserve the original publish error. Release still checks ownership,
      // and a remaining intent can be recovered by a later writer.
    }
    throw error;
  }
  await handle.completeRevisionIntent();
  return result;
}

export type Scope = "global" | "local";
export type MemoId = string & { readonly __memoId: unique symbol };

export function parseMemoId(input: string): MemoId | null {
  return /^[a-f0-9]{8}$/i.test(input) ? input.toLowerCase() as MemoId : null;
}

export function entryId(entry: MemoryEntry): MemoId | null {
  const match = entry.meta?.match(/\[([a-f0-9]{8})\]/i);
  return match ? parseMemoId(match[1]) : null;
}

/**
 * A fact's metadata comment can carry the bare token `pin`, e.g.
 * `<!-- 2026-12-11T19:32Z [037433a2] pin -->`. Tokens are whitespace-delimited
 * (or at the comment boundary), so punctuation like `note-pin-tree` is data,
 * not the token. Absent means not pinned, so no store needs backfilling.
 */
const PIN_TOKEN = /(^|\s)pin(?=\s|$)/i;

/** Return the exact inside text of one `<!-- ... -->` comment, or null. */
function commentInner(meta: string | undefined): string | null {
  if (meta === undefined || !meta.startsWith("<!--") || !meta.endsWith("-->")) return null;
  return meta.slice(4, -3);
}

/** True when the entry's metadata comment carries the whitespace-delimited `pin` token. */
export function isPinned(entry: MemoryEntry): boolean {
  const inner = commentInner(entry.meta);
  return inner !== null && PIN_TOKEN.test(inner);
}

/**
 * Return the metadata comment with `pin` added or removed, keeping its timestamp,
 * ID and every other token. Idempotent; a missing comment stays missing.
 */
export function withPin(meta: string | undefined, on: boolean): string | undefined {
  if (meta === undefined) return meta;
  const inner = commentInner(meta);
  if (inner === null) return meta;
  if (PIN_TOKEN.test(inner) === on) return meta;
  if (on) {
    // Keep pin before real supersedes tokens so metadata stays in one canonical order.
    const spans = scanSupersedes(inner);
    if (spans.length > 0) {
      const at = spans[0].start;
      const before = inner.slice(0, at).replace(/[ \t]+$/, "");
      const after = inner.slice(at);
      return `<!--${before} pin ${after}-->`;
    }
    return `<!--${inner.replace(/[ \t]+$/, "")} pin -->`;
  }
  const cleaned = inner.replace(/(^|\s+)pin(?=\s|$)/i, "").replace(/[ \t]+$/, "");
  return `<!--${cleaned} -->`;
}

/**
 * Supersedes links are additive tokens in a fact's metadata comment, e.g.
 * `<!-- 2026-12-19T10:00Z [newid] pin supersedes oldid -->`. A token needs
 * whitespace or the comment start before `supersedes` and a complete eight-hex
 * ID followed by whitespace or the comment end. Punctuation-separated text
 * such as `note-supersedes-tree` or `#supersedes deadbeef` is untouched.
 * Notes never carry these tokens.
 */
interface SupersedesSpan {
  id: MemoId;
  start: number;
  end: number;
}

function scanSupersedes(inner: string): SupersedesSpan[] {
  const spans: SupersedesSpan[] = [];
  const pattern = new RegExp("(^|\\s)supersedes[ \\t]+([a-f0-9]{8})(?=\\s|$)", "gi");
  for (const match of inner.matchAll(pattern)) {
    const id = parseMemoId(match[2]);
    if (id === null) continue;
    const index = match.index ?? 0;
    spans.push({ id, start: index + match[1].length, end: index + match[0].length });
  }
  return spans;
}

/** Remove supersedes pairs from metadata text for query matching, preserving other tokens. */
export function stripSupersedesTokens(meta: string | undefined): string {
  if (meta === undefined) return "";
  const inner = commentInner(meta);
  if (inner === null) return meta;
  return `<!--${inner.replace(/(^|\s)supersedes[ \t]+[a-f0-9]{8}(?=\s|$)/gi, "")}-->`;
}

/** The ordered, deduplicated fact IDs an entry supersedes. */
export function supersedesIds(entry: MemoryEntry): MemoId[] {
  const inner = commentInner(entry.meta);
  if (inner === null) return [];
  const ids: MemoId[] = [];
  for (const span of scanSupersedes(inner)) if (!ids.includes(span.id)) ids.push(span.id);
  return ids;
}

/**
 * Replace the entry's `supersedes <id>` tokens with `ids`, deduplicated and
 * dropping the entry's own ID. Timestamp, ID, `pin`, punctuation, unknown
 * tokens and every unrelated byte are preserved; passing the existing list
 * returns the same comment byte for byte. A missing or non-comment value is
 * untouched.
 */
export function withSupersedes(meta: string | undefined, ids: readonly string[]): string | undefined {
  if (meta === undefined) return meta;
  const inner = commentInner(meta);
  if (inner === null) return meta;
  const own = /\[([a-f0-9]{8})\]/i.exec(inner)?.[1]?.toLowerCase();
  const desired: MemoId[] = [];
  for (const raw of ids) {
    const id = parseMemoId(String(raw));
    if (id === null || id === own || desired.includes(id)) continue;
    desired.push(id);
  }
  const rawSpans = scanSupersedes(inner);
  if (rawSpans.length === desired.length && rawSpans.every((span, index) => span.id === desired[index])) return meta;
  const cleaned = inner.replace(/(^|\s)supersedes[ \t]+[a-f0-9]{8}(?=\s|$)/gi, "").replace(/[ \t]+$/, "");
  const additions = desired.map((id) => `supersedes ${id}`).join(" ");
  if (additions.length > 0) return `<!--${cleaned.replace(/[ \t]+$/, "")} ${additions} -->`;
  return `<!--${cleaned} -->`;
}

/** Entries in this scope whose metadata supersedes `id` (reverse lookup). */
export function supersededBy(entries: readonly MemoryEntry[], id: string): MemoryEntry[] {
  const target = parseMemoId(id);
  if (target === null) return [];
  return entries.filter((entry) => noteReference(entry) === null && supersedesIds(entry).includes(target));
}

export type SupersedesResolution =
  | { status: "ok"; ids: MemoId[] }
  | { status: "error"; message: string };

/** Validate the shape of a `supersedes` argument: an array of eight-hex IDs. */
export function resolveSupersedes(value: unknown): SupersedesResolution {
  if (!Array.isArray(value)) return { status: "error", message: "supersedes must be an array of memo IDs." };
  const ids: MemoId[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return { status: "error", message: "supersedes must contain only strings." };
    const id = parseMemoId(raw);
    if (id === null) {
      return { status: "error", message: `Invalid supersedes memo ID ${JSON.stringify(raw)}: expected eight hexadecimal characters.` };
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { status: "ok", ids };
}

export function noteReference(entry: MemoryEntry): string | null {
  return entry.line.match(/^#note\s+\[\[([^\]]+)\]\]/)?.[1] ?? null;
}

/** Atomic replacement, retaining permissions and following existing symlinks. */
async function replaceFile(path: string, content: string): Promise<void> {
  const target = realpathSync(path);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const mode = (await stat(target)).mode & 0o7777;
  try {
    await writeFile(temporary, content, { flag: "wx", mode });
    await chmod(temporary, mode); // Creation mode alone is reduced by the process umask.
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Publish a complete file atomically without ever overwriting an existing pathname. */
async function createFileExclusive(path: string, content: string, mode = 0o600): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode });
    await chmod(temporary, mode);
    await link(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** Check existing store-relative components without following links or creating directories. */
function assertNoRedirect(store: StorePaths, path: string): void {
  const rel = relative(resolve(store.dir), resolve(path));
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new MemoryConflictError("Memory path is outside its store; refusing to use it.");
  }
  let current = store.dir;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new MemoryConflictError("Memory path contains a symlink; refusing to use it.");
      }
    } catch (error) {
      if (isObject(error) && error.code === "ENOENT") return;
      throw error;
    }
  }
}

/** Notes/recovery may not be redirected through a symlink, even inside a versioned store. */
async function ensureOwnedDirectory(store: StorePaths, path: string, mode: number): Promise<void> {
  assertNoRedirect(store, path);
  await mkdir(path, { recursive: true, mode });
  assertNoRedirect(store, path);
}

/** Recovery is local undo history: ignore it before publishing any record. */
async function ensureRecoveryDirectory(store: StorePaths): Promise<void> {
  await ensureOwnedDirectory(store, store.recoveryDir, 0o700);
  const ignoreFile = join(store.recoveryDir, ".gitignore");
  assertNoRedirect(store, ignoreFile);
  if (!existsSync(ignoreFile)) {
    try { await createFileExclusive(ignoreFile, "*\n"); }
    catch (error) {
      // Another writer may have installed its own rules. Never replace them.
      if (!isObject(error) || error.code !== "EEXIST") throw error;
    }
  }
  assertNoRedirect(store, ignoreFile);
  if (!lstatSync(ignoreFile).isFile()) {
    throw new MemoryConflictError("Recovery .gitignore is not a regular file; refusing to use it.");
  }
}

export interface StorePaths {
  scope: Scope;
  dir: string;
  memoryFile: string;
  recoveryDir: string;
  notesDir: string;
}

/**
 * Physical identity of a store directory: canonical path when it exists or its
 * parent can be resolved, otherwise the resolved lexical path. Two scope or
 * nested names that point at one physical store share this key.
 */
export async function physicalStoreDir(dir: string): Promise<string> {
  const absolute = resolve(dir);
  try {
    return await realpath(absolute);
  } catch {
    // The store may not exist yet; canonicalize its nearest existing ancestor.
    const remainder: string[] = [];
    let current = absolute;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return absolute;
      remainder.unshift(basename(current));
      try {
        return join(await realpath(parent), ...remainder);
      } catch {
        current = parent;
      }
    }
  }
}

export interface MemoryEntry {
  /** The `<!-- ... -->` comment line directly above this entry, if any. */
  meta?: string;
  /** Raw fact line (no trailing whitespace). */
  line: string;
}

export function resolveStores(
  cwd: string,
  globalDir: string,
  configDirName: string,
): Record<Scope, StorePaths> {
  const localDir = join(cwd, configDirName, "memory");
  return {
    global: {
      scope: "global",
      dir: globalDir,
      memoryFile: join(globalDir, "MEMORY.md"),
      recoveryDir: join(globalDir, "recovery"),
      notesDir: join(globalDir, "notes"),
    },
    local: {
      scope: "local",
      dir: localDir,
      memoryFile: join(localDir, "MEMORY.md"),
      recoveryDir: join(localDir, "recovery"),
      notesDir: join(localDir, "notes"),
    },
  };
}

/** Split raw MEMORY.md text into fact entries with their metadata comments. */
export function parseEntries(text: string): MemoryEntry[] {
  return entrySpans(text).map(({ entry }) => entry);
}

/** Locate entry lines and their metadata comments so edits preserve unrelated bytes. */
function entrySpans(text: string): {
  entry: MemoryEntry;
  start: number;
  end: number;
  metaStart?: number;
  metaEnd?: number;
}[] {
  const entries: { entry: MemoryEntry; start: number; end: number; metaStart?: number; metaEnd?: number }[] = [];
  let pendingMeta: string | undefined;
  let pendingMetaStart = 0;
  let pendingMetaEnd = 0;
  let start = 0;
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    const rawStart = start;
    const step = text.slice(start + raw.length, start + raw.length + 2) === "\r\n" ? 2 : 1;
    start += raw.length + step;
    if (trimmed.startsWith("<!--") && trimmed.endsWith("-->")) {
      pendingMeta = trimmed;
      const leading = raw.length - raw.trimStart().length;
      pendingMetaStart = rawStart + leading;
      pendingMetaEnd = pendingMetaStart + trimmed.length;
    } else if (trimmed.length > 0) {
      entries.push({
        entry: { meta: pendingMeta, line: raw.replace(/\s+$/, "") },
        start: rawStart,
        end: rawStart + raw.length,
        ...(pendingMeta === undefined ? {} : { metaStart: pendingMetaStart, metaEnd: pendingMetaEnd }),
      });
      pendingMeta = undefined;
    }
  }
  return entries;
}

export function serializeEntries(entries: MemoryEntry[]): string {
  if (entries.length === 0) return "";
  return (
    entries.map((e) => `${e.meta ? `${e.meta}\n` : ""}${e.line}`).join("\n\n") + "\n"
  );
}

/** Normalize for dedupe: strip metadata/tags/links, NFKC lowercase, collapse whitespace (Unicode-aware). */
export function normalizeForCompare(line: string): string {
  return line
    .normalize("NFKC")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/#[\p{L}\p{N}_-]+/gu, " ")
    .replace(/\[\[[\p{L}\p{N}_/.:-]+\]\]/gu, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim();
}

/** Existing entries that equal, contain, or are contained by the candidate. */
export function findDuplicates(existing: MemoryEntry[], candidate: string): MemoryEntry[] {
  const c = normalizeForCompare(candidate);
  if (c.length === 0) return [];
  return existing.filter((e) => {
    const n = normalizeForCompare(e.line);
    if (n.length === 0) return false;
    return n === c || n.includes(c) || c.includes(n);
  });
}

/**
 * Similar-but-not-identical entries for cross-scope warnings: either
 * normalized string containment with >=50% overlap, or token containment
 * (>=50% of the shorter entry's tokens appear in the other). Very short
 * entries are skipped — exact matches are handled by findDuplicates.
 */
export function findSimilar(existing: MemoryEntry[], candidate: string): MemoryEntry[] {
  const c = normalizeForCompare(candidate);
  if (c.length < 10) return [];
  const cTokens = new Set(c.split(" "));
  return existing.filter((e) => {
    const n = normalizeForCompare(e.line);
    if (n.length < 10 || n === c) return false;
    const shorter = Math.min(n.length, c.length);
    const longer = Math.max(n.length, c.length);
    if (shorter / longer >= 0.5 && (n.includes(c) || c.includes(n))) return true;
    const nTokens = new Set(n.split(" "));
    let inter = 0;
    for (const t of cTokens) if (nTokens.has(t)) inter++;
    return inter / Math.min(cTokens.size, nTokens.size) >= 0.5;
  });
}

/** CJK scripts written without word spaces: split runs into character bigrams. */
const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function similarityTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const token of tokenize(text)) {
    if (!CJK_SCRIPT.test(token)) {
      tokens.push(token);
      continue;
    }
    for (const part of token.match(CJK_RUNS) ?? []) {
      if (!CJK_SCRIPT.test(part)) {
        if (part.length >= 2) tokens.push(part);
        continue;
      }
      const chars = Array.from(part);
      if (chars.length === 1) tokens.push(chars[0]);
      else for (let index = 0; index < chars.length - 1; index++) tokens.push(chars[index] + chars[index + 1]);
    }
  }
  return tokens;
}

/** Calibrated token-containment threshold for same-scope similar-fact notes. */
export const SIMILAR_FACT_THRESHOLD = 0.6;
export const SIMILAR_FACT_LIMIT = 3;

/**
 * Rank existing facts that closely resemble a candidate fact. Only MEMORY.md
 * fact entries are considered: notes, note references and note bodies never
 * participate. Exact normalized duplicates are skipped (dedupe owns those),
 * as are candidates with fewer than two content tokens. A fact must share at
 * least two tokens and reach 60% containment of the shorter token set; that
 * rejects generic single-word overlap while catching rephrased facts. Results
 * are deterministic: score descending, then ID, line and original order.
 */
export function findSimilarFacts(
  existing: readonly MemoryEntry[],
  candidate: string,
  limit: number = SIMILAR_FACT_LIMIT,
): MemoryEntry[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const c = normalizeForCompare(candidate);
  if (c.length === 0) return [];
  const cTokens = new Set(similarityTokens(c));
  if (cTokens.size < 2) return [];
  const scored: { entry: MemoryEntry; score: number; index: number }[] = [];
  existing.forEach((entry, index) => {
    if (noteReference(entry) !== null) return;
    const n = normalizeForCompare(entry.line);
    if (n.length === 0 || n === c) return; // Exact duplicate is handled by findDuplicates.
    const nTokens = new Set(similarityTokens(n));
    if (nTokens.size < 2) return;
    let shared = 0;
    for (const token of cTokens) if (nTokens.has(token)) shared++;
    if (shared < 2) return;
    const score = shared / Math.min(cTokens.size, nTokens.size);
    if (score < SIMILAR_FACT_THRESHOLD) return;
    scored.push({ entry, score, index });
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const idA = entryId(a.entry) ?? "";
    const idB = entryId(b.entry) ?? "";
    if (idA !== idB) return idA < idB ? -1 : 1;
    if (a.entry.line !== b.entry.line) return a.entry.line < b.entry.line ? -1 : 1;
    return a.index - b.index;
  });
  return scored.slice(0, Math.floor(limit)).map((item) => item.entry);
}

/**
 * Why `ids` cannot be supersedes targets in this store, or null when every ID
 * names an existing fact in the same scope. Targets may not be the fact itself,
 * a note, or an absent/cross-scope memo.
 */
export async function supersedesTargetError(
  store: StorePaths,
  ids: readonly string[],
  selfId?: string | null,
): Promise<string | null> {
  const catalogue = await readCatalogueWithEntries(store);
  return supersedesTargetErrorFromCatalogue(catalogue, store.scope, ids, selfId);
}

function supersedesTargetErrorFromCatalogue(
  catalogue: Catalogue,
  scope: Scope,
  ids: readonly string[],
  selfId?: string | null,
): string | null {
  let self: MemoId | null = null;
  if (selfId !== undefined && selfId !== null) {
    self = parseMemoId(selfId);
    if (self === null) return "Invalid fact ID for supersedes validation.";
  }
  const wanted: MemoId[] = [];
  for (const raw of ids) {
    const id = parseMemoId(raw);
    if (id === null) {
      return `Invalid supersedes memo ID ${JSON.stringify(raw)}: expected eight hexadecimal characters.`;
    }
    if (!wanted.includes(id)) wanted.push(id);
  }
  if (wanted.length === 0) return null;
  const factIds = new Set<MemoId>();
  const noteIds = new Set<MemoId>();
  for (const entry of catalogue.facts) {
    const id = entryId(entry);
    if (id === null) continue;
    if (noteReference(entry) !== null) noteIds.add(id);
    else factIds.add(id);
  }
  for (const note of catalogue.notes) noteIds.add(note.metadata.id);
  for (const id of wanted) {
    if (self !== null && id === self) return `A fact cannot supersede itself (${id}).`;
    if (noteIds.has(id)) {
      return `Memo ${id} is a note in ${scope} memory; notes cannot be superseded or carry supersedes links. Only facts can supersede another fact.`;
    }
    if (!factIds.has(id)) {
      return `Supersedes target ${id} was not found as an existing fact in ${scope} memory. Links must target a fact in the same scope.`;
    }
  }
  return null;
}

export async function readMemoryText(store: StorePaths): Promise<string> {
  if (!existsSync(store.memoryFile)) return "";
  return readFile(store.memoryFile, "utf8");
}

export interface NoteRecord {
  entry: MemoryEntry;
  rel: string;
  path: string;
  metadata: NoteMetadata;
}

export function noteEntry(rel: string, metadata: NoteMetadata): MemoryEntry {
  return { meta: `<!-- ${metadata.created} [${metadata.id}] -->`, line: `#note [[${rel}]] ${metadata.description}` };
}

export interface NotesScan {
  /** Every valid note, once each. */
  notes: NoteRecord[];
  /** Existing note paths whose header is invalid or could not be read. */
  invalid: string[];
  /** True when part of the notes tree could not be enumerated. */
  incomplete: boolean;
}

/**
 * Discover only note metadata, reporting note paths that exist but cannot be
 * used in this read. A malformed or temporarily unreadable note is not an
 * absent note: callers that compare snapshots must not turn it into a deletion,
 * while other facts and notes stay readable.
 */
export async function readNotesWithStatus(store: StorePaths): Promise<NotesScan> {
  const result: NotesScan = { notes: [], invalid: [], incomplete: false };
  if (!existsSync(store.notesDir)) return result;
  // An externally linked notes directory is not part of this store.
  let notesInfo;
  try {
    notesInfo = lstatSync(store.notesDir);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return result;
    result.incomplete = true;
    return result;
  }
  if (notesInfo.isSymbolicLink() || !notesInfo.isDirectory()) return result;
  let realNotesDir: string;
  let realStoreDir: string;
  try {
    realNotesDir = realpathSync(store.notesDir);
    realStoreDir = realpathSync(store.dir);
  } catch {
    result.incomplete = true;
    return result;
  }
  if (!realNotesDir.startsWith(realStoreDir + sep)) return result;
  const stores = { local: store, global: store };
  async function walk(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      result.incomplete = true;
      return;
    }
    for (const child of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, child.name);
      // Do not traverse symlink directories. resolveNotePath also excludes escaped files.
      if (child.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!child.isFile() || !child.name.endsWith(".md")) continue;
      const rel = relative(store.dir, path).split(sep).join("/");
      let resolved;
      try {
        resolved = resolveNotePath(stores, rel, [store.scope]);
      } catch {
        result.incomplete = true;
        continue;
      }
      if (resolved.status === "error" || !resolved.absPath.startsWith(realNotesDir + sep)) continue;
      let metadata;
      try {
        metadata = await readNoteHeader(resolved.absPath);
      } catch {
        // One malformed or unreadable note must not hide valid facts or block
        // unrelated writes. Record the path as indeterminate instead.
        result.invalid.push(rel);
        continue;
      }
      if (metadata) result.notes.push({ entry: noteEntry(rel, metadata), rel, path: resolved.absPath, metadata });
      else result.invalid.push(rel);
    }
  }
  await walk(store.notesDir);
  result.invalid.sort();
  return result;
}

/** Discover only note metadata. Bodies are read only by explicit reads, updates and search. */
export async function readNotes(store: StorePaths): Promise<NoteRecord[]> {
  return (await readNotesWithStatus(store)).notes;
}

/** A derived catalogue, never persisted back into MEMORY.md. */
export async function readCatalogue(store: StorePaths): Promise<string> {
  return (await readCatalogueWithEntries(store)).text;
}

/** The catalogue text together with the entries it was built from, read once. */
export interface Catalogue {
  text: string;
  /** Facts from MEMORY.md, metadata comments retained. */
  facts: MemoryEntry[];
  /** Every valid note, once each. */
  notes: NoteRecord[];
  /** Existing note paths that could not be validated in this read. */
  invalidNotes?: string[];
  /** True when part of the notes tree could not be enumerated. */
  notesIncomplete?: boolean;
}

export async function readCatalogueWithEntries(store: StorePaths): Promise<Catalogue> {
  const factsText = await readMemoryText(store);
  const facts = parseEntries(factsText);
  const scan = await readNotesWithStatus(store);
  const notes = scan.notes;
  const refs = new Set(facts.map(noteReference).filter((rel) => rel !== null));
  const derived = notes.filter((note) => !refs.has(note.rel));
  const catalogue = serializeEntries(derived.map((note) => ({ ...note.entry,
    meta: `<!-- ${note.metadata.created} [${note.metadata.id}] modified ${note.metadata.modified} -->` })));
  return {
    text: factsText + (factsText && catalogue && !factsText.endsWith("\n") ? "\n" : "") + catalogue,
    facts,
    notes,
    ...(scan.invalid.length > 0 ? { invalidNotes: scan.invalid } : {}),
    ...(scan.incomplete ? { notesIncomplete: true } : {}),
  };
}

/** Structured catalogue identities changed by one own mutation. */
export interface StoreMutationInfo {
  /** Store directory that changed. */
  dir: string;
  beforeRevision: number;
  afterRevision: number;
  /** Fact IDs the tool result says changed. */
  factIds?: string[];
  /** Fact lines without a memo ID that the tool result says changed. */
  factLines?: string[];
  /** Note relative paths the tool result says changed. */
  noteRels?: string[];
  /** Maximum catalogue changes this mutation can account for. */
  maxChanges: number;
  /** Expected revision step; default 1, 0 for a migration that does not bump revisions. */
  revisionStep?: number;
}

/** Structured mutation information for one successful migration into `target`. */
export async function migrationMutationInfo(
  target: string,
  beforeRevision: number,
  afterRevision: number,
): Promise<StoreMutationInfo | undefined> {
  try {
    const paths: StorePaths = {
      scope: "local",
      dir: target,
      memoryFile: join(target, "MEMORY.md"),
      recoveryDir: join(target, "recovery"),
      notesDir: join(target, "notes"),
    };
    const catalogue = await readCatalogueWithEntries(paths);
    const noteRels = [...new Set(catalogue.notes.map((note) => note.rel))];
    const knownNotes = new Set(noteRels);
    const factIds: string[] = [];
    const factLines: string[] = [];
    for (const entry of catalogue.facts) {
      const rel = noteReference(entry);
      if (rel !== null && knownNotes.has(rel)) continue;
      const id = entryId(entry);
      if (id !== null) {
        if (!factIds.includes(id)) factIds.push(id);
      } else if (!factLines.includes(entry.line)) {
        factLines.push(entry.line);
      }
    }
    return {
      dir: target,
      beforeRevision,
      afterRevision,
      ...(factIds.length === 0 ? {} : { factIds }),
      ...(factLines.length === 0 ? {} : { factLines }),
      ...(noteRels.length === 0 ? {} : { noteRels }),
      maxChanges: factIds.length + factLines.length + noteRels.length,
      revisionStep: 0,
    };
  } catch {
    return undefined;
  }
}

export interface StoreSnapshot {
  revision: number;
  /** Catalogue text, facts and derived notes, read consistently with revision. */
  text: string;
  facts: MemoryEntry[];
  notes: NoteRecord[];
  invalidNotes?: string[];
  notesIncomplete?: boolean;
}

/**
 * Read a store catalogue together with a matching revision. Checks for a
 * pending mutation/intent before and after the content read, and retries if
 * the revision changes around it or a writer is between data and revision.
 */
export async function readStoreSnapshot(
  store: StorePaths,
  options: { maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<StoreSnapshot> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 100);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 10);
  let pendingSeen = false;
  for (let attempt = 1; ; attempt++) {
    const pendingBefore = await storeHasPendingMutation(store);
    const before = await readStoreRevision(store);
    const catalogue = await readCatalogueWithEntries(store);
    const after = await readStoreRevision(store);
    const pendingAfter = await storeHasPendingMutation(store);
    const final = await readStoreRevision(store);
    const pending = pendingBefore || pendingAfter;
    if (pending) pendingSeen = true;
    if (!pending && before === after && after === final) {
      return {
        revision: final,
        text: catalogue.text,
        facts: catalogue.facts,
        notes: catalogue.notes,
        ...(catalogue.invalidNotes === undefined ? {} : { invalidNotes: catalogue.invalidNotes }),
        ...(catalogue.notesIncomplete === true ? { notesIncomplete: true } : {}),
      };
    }
    if (attempt >= maxAttempts) {
      if (pendingSeen) {
        throw new StoreRevisionError(
          `Store ${JSON.stringify(store.dir)} has a pending mutation or revision intent; retry after the writer finishes.`,
        );
      }
      throw new StoreRevisionError(
        `Store revision kept changing while reading store ${JSON.stringify(store.dir)} (${maxAttempts} attempts).`,
      );
    }
    if (retryDelayMs > 0) await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
  }
}

export interface AppendOptions {
  /** Existing facts in this same store that the new fact supersedes. */
  supersedes?: readonly string[];
}

export interface AppendResult {
  duplicate: boolean;
  line: string;
  existing?: MemoryEntry[];
  id?: MemoId;
  /** Existing same-scope facts that read like the saved fact (at most 3). */
  similar: MemoryEntry[];
  /** Validated supersedes targets stored in the new fact's metadata. */
  supersedes: MemoId[];
}

/** Append a fact line with a metadata comment. Refuses duplicates and non-fact forms. */
export async function appendEntry(
  store: StorePaths,
  content: string,
  options: AppendOptions = {},
): Promise<AppendResult> {
  let supersedes: MemoId[] | undefined;
  if (options.supersedes !== undefined) {
    const resolved = resolveSupersedes(options.supersedes);
    if (resolved.status === "error") throw new Error(resolved.message);
    supersedes = resolved.ids;
  }
  const line = normalizeFact(content);
  if (line.length === 0) return { duplicate: false, line: "", similar: [], supersedes: [] };
  if (noteReference({ line })) {
    throw new Error("A fact cannot be a note reference; write a note with memory_store instead.");
  }
  if (line.startsWith("<!--") && line.endsWith("-->")) {
    throw new Error("A fact cannot be a metadata comment.");
  }
  const lengthError = factTooLong(line);
  if (lengthError) throw new Error(lengthError);
  return withStoreMutation(store.dir, async (handle) => {
    await mkdir(store.dir, { recursive: true });
    const id = parseMemoId(randomUUID().slice(0, 8))!;
    const catalogue = await readCatalogueWithEntries(store);
    if (supersedes !== undefined) {
      const targetError = supersedesTargetErrorFromCatalogue(catalogue, store.scope, supersedes, id);
      if (targetError !== null) throw new Error(targetError);
    }
    const existing = parseEntries(catalogue.text);
    const dups = findDuplicates(existing, content);
    if (dups.length > 0) {
      return { duplicate: true, line: "", existing: dups, similar: [], supersedes: [] };
    }
    const similar = findSimilarFacts(catalogue.facts, line);
    const stamp = minuteStamp();
    const meta = withSupersedes(`<!-- ${stamp} [${id}] -->`, supersedes ?? [])!;
    const chunk = `\n${meta}\n${line}\n`;
    await commitWithRevision(handle, store, async () => {
      const existingText = await readMemoryText(store);
      const nextText = existingText + chunk;
      if (existsSync(store.memoryFile)) await replaceFile(store.memoryFile, nextText);
      else await writeFile(store.memoryFile, nextText, { encoding: "utf8", flag: "wx" });
    });
    return { duplicate: false, line, id, similar, supersedes: supersedes ?? [] };
  });
}

export interface ForgetResult {
  removed: MemoryEntry[];
  recoveryId: string | null;
}

/** Remove entries whose line or meta contains the query (case-insensitive). */
export async function forgetEntries(
  store: StorePaths, query: string,
  queue: MutationQueue = async (_path, operation) => operation(),
): Promise<ForgetResult> {
  const q = query.toLowerCase();
  if (!q.trim()) return { removed: [], recoveryId: null };
  if (!existsSync(store.dir)) return { removed: [], recoveryId: null };
  return withStoreMutation(store.dir, async (handle) => {
    const text = await readMemoryText(store);
    const entries = parseEntries(text);
    const removed: MemoryEntry[] = [];
    const kept: MemoryEntry[] = [];
    const notes = (await readNotes(store)).filter((note) =>
      note.entry.line.toLowerCase().includes(q) || stripSupersedesTokens(note.entry.meta).toLowerCase().includes(q));
    for (const e of entries) {
      if (e.line.toLowerCase().includes(q) || stripSupersedesTokens(e.meta).toLowerCase().includes(q)) {
        removed.push(e);
      } else {
        kept.push(e);
      }
    }
    const indexed = new Set(removed.map(noteReference));
    removed.push(...notes.filter((note) => !indexed.has(note.rel)).map((note) => note.entry));
    if (removed.length === 0) return { removed, recoveryId: null };
    // Share ordinary edit/write queues: capture the latest body and delete it while
    // holding every selected note lock, always in deterministic path order.
    const locked = [...notes].sort((a, b) => a.path.localeCompare(b.path));
    async function forgetLocked(index: number): Promise<ForgetResult> {
      if (index < locked.length) return queue(locked[index].path, () => forgetLocked(index + 1));
      const snapshots = await Promise.all(notes.map(async (note) => {
        if (lstatSync(note.path).isSymbolicLink()) throw new MemoryConflictError("Selected note became a symlink; retry after inspecting it.");
        const noteText = await readFile(note.path, "utf8");
        const parsed = parseNote(noteText);
        if (!parsed || parsed.metadata.id !== note.metadata.id) throw new MemoryConflictError("Selected note identity changed; read it again before forgetting it.");
        return { rel: note.rel, text: noteText, mode: (await stat(note.path)).mode & 0o777 };
      }));
      const noteRels = new Set(notes.map((note) => note.rel));
      const deletedEntries = [...removed.filter((entry) => !noteRels.has(noteReference(entry) ?? "")),
        ...snapshots.map((note) => noteEntry(note.rel, parseNote(note.text)!.metadata))];
      const id = randomUUID().slice(0, 8);
      await commitWithRevision(handle, store, async () => {
        await ensureRecoveryDirectory(store);
        const recordPath = join(store.recoveryDir, `${id}.json`);
        const record = { id, scope: store.scope, timestamp: minuteStamp(), kind: "forget",
          entries: deletedEntries, notes: snapshots };
        await createFileExclusive(recordPath, JSON.stringify(record, null, 2));
        if (entries.some((entry) => removed.includes(entry))) {
          try {
            await replaceFile(store.memoryFile, serializeEntries(kept));
          } catch (error) {
            try { await rm(recordPath, { force: true }); } catch { /* preserve the publish error */ }
            throw error;
          }
        }
        for (const note of notes) await rm(note.path);
      });
      return { removed: deletedEntries, recoveryId: id };
    }
    return forgetLocked(0);
  });
}
/** The exact bracketed eight-hex ID slot in an entry's metadata comment. */
function metadataSlotId(entry: MemoryEntry): MemoId | null {
  const inner = commentInner(entry.meta);
  if (inner === null) return null;
  const match = /(?:^|\s)\[([a-f0-9]{8})\](?=\s|$)/i.exec(inner);
  return match ? parseMemoId(match[1]) : null;
}

/** Bytes of one entry block: its metadata comment line (if any) and fact line, with the fact line ending. */
function entryBlockSpan(
  text: string,
  span: { start: number; end: number; metaStart?: number },
): { start: number; end: number } {
  let start = span.start;
  if (span.metaStart !== undefined) {
    const newline = text.lastIndexOf("\n", span.metaStart - 1);
    start = newline === -1 ? 0 : newline + 1;
  }
  let end = span.end;
  if (text.startsWith("\r\n", end)) end += 2;
  else if (text[end] === "\n") end += 1;
  return { start, end };
}

function removeEntryBlocks(
  text: string,
  spans: readonly { start: number; end: number; metaStart?: number }[],
): string {
  const blocks = spans.map((span) => entryBlockSpan(text, span))
    .sort((a, b) => b.start - a.start);
  let next = text;
  for (const block of blocks) next = next.slice(0, block.start) + next.slice(block.end);
  return next;
}

type NotePathCheck =
  | { status: "ok" }
  | { status: "missing" }
  | { status: "unsafe"; message: string };

/** Recheck that a note path is still inside notesDir with no symlink ancestors. */
function checkSafeNotePath(store: StorePaths, path: string): NotePathCheck {
  try {
    assertNoRedirect(store, path);
    const notesDir = resolve(store.notesDir);
    const target = resolve(path);
    const rel = relative(notesDir, target);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new MemoryConflictError("Note path is outside its notes directory; refusing to use it.");
    }
    assertNoRedirect(store, notesDir);
    const notesInfo = lstatSync(notesDir);
    if (notesInfo.isSymbolicLink() || !notesInfo.isDirectory()) {
      throw new MemoryConflictError("Notes directory is not a real directory; refusing to use it.");
    }
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new MemoryConflictError("Note path is not a regular file; refusing to use it.");
    }
    const realNotes = realpathSync(notesDir);
    const realTarget = realpathSync(path);
    if (!realTarget.startsWith(realNotes + sep)) {
      throw new MemoryConflictError("Note path resolves outside its notes directory; refusing to use it.");
    }
    return { status: "ok" };
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return { status: "missing" };
    return {
      status: "unsafe",
      message: `Unsafe note path: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Refuse removed entries that cannot round-trip through a forget recovery record. */
function entryRecoveryPreflight(store: StorePaths, entry: MemoryEntry): string | null {
  if (!isMemoryEntry(entry)) {
    return "Unsafe memo entry for recovery; refusing to forget it.";
  }
  const rel = noteReference(entry);
  if (rel !== null) {
    try {
      recoveryNoteTarget(store, rel);
    } catch (error) {
      return `Unsafe note reference ${JSON.stringify(rel)}; refusing to forget it: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }
  return null;
}

/** Refuse note references that cannot round-trip through a forget recovery record. */
function noteRecoveryPreflight(
  store: StorePaths,
  rel: string,
  metadata: NoteRecord["metadata"],
): string | null {
  try {
    recoveryNoteTarget(store, rel);
    const entry = noteEntry(rel, metadata);
    if (!isMemoryEntry(entry) || !isRecoveryMeta(entry.meta) ||
        noteReference(entry) !== rel || entryId(entry) !== metadata.id) {
      return `Unsafe note reference ${JSON.stringify(rel)} for memo ${metadata.id}; refusing to forget it.`;
    }
    return null;
  } catch (error) {
    return `Unsafe note reference ${JSON.stringify(rel)} for memo ${metadata.id}; refusing to forget it: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
}

export type ForgetMemoResult =
  | { status: "forgotten"; removed: MemoryEntry[]; recoveryId: string }
  | { status: "error"; message: string; removed: MemoryEntry[]; recoveryId: null };

function forgetMemoError(message: string): ForgetMemoResult {
  return { status: "error", message, removed: [], recoveryId: null };
}

async function publishForgetMemo(
  store: StorePaths,
  handle: StoreLockHandle,
  options: {
    entries: MemoryEntry[];
    memoryNext?: string;
    notes?: { rel: string; text: string; mode: number }[];
    notePath?: string;
    noteId?: MemoId;
  },
): Promise<ForgetMemoResult> {
  if (options.notePath !== undefined) {
    const check = checkSafeNotePath(store, options.notePath);
    if (check.status === "missing") return forgetMemoError(`No entry or note with id ${options.noteId}.`);
    if (check.status === "unsafe") return forgetMemoError(check.message);
  }
  const recoveryId = randomUUID().slice(0, 8);
  const record = {
    id: recoveryId,
    scope: store.scope,
    timestamp: minuteStamp(),
    kind: "forget",
    entries: options.entries,
    ...(options.notes === undefined ? {} : { notes: options.notes }),
  };
  await commitWithRevision(handle, store, async () => {
    await ensureRecoveryDirectory(store);
    const recordPath = join(store.recoveryDir, `${recoveryId}.json`);
    await createFileExclusive(recordPath, JSON.stringify(record, null, 2));
    let noteRemoved = false;
    try {
      if (options.notePath !== undefined) {
        const check = checkSafeNotePath(store, options.notePath);
        if (check.status !== "ok") {
          throw new MemoryConflictError(check.status === "missing"
            ? `No entry or note with id ${options.noteId}.`
            : check.message);
        }
        await rm(options.notePath);
        noteRemoved = true;
      }
      if (options.memoryNext !== undefined) {
        await replaceFile(store.memoryFile, options.memoryNext);
      }
    } catch (error) {
      let rolledBack = true;
      if (noteRemoved && options.notePath !== undefined && options.noteId !== undefined &&
          options.notes?.[0] !== undefined) {
        try {
          const check = checkSafeNotePath(store, options.notePath);
          if (check.status === "unsafe") throw new MemoryConflictError(check.message);
          if (check.status === "missing") await mkdir(resolve(options.notePath, ".."), { recursive: true });
          await createFileExclusive(options.notePath, options.notes[0].text, options.notes[0].mode);
        } catch {
          rolledBack = false;
        }
      }
      if (rolledBack) {
        try { await rm(recordPath, { force: true }); } catch { /* preserve the publish error */ }
      }
      throw error;
    }
  });
  return { status: "forgotten", removed: options.entries, recoveryId };
}

/**
 * Forget exactly one fact or note by its eight-hex metadata ID. Other facts
 * that cite the ID in text or metadata, including supersedes links, stay
 * byte-identical. Duplicate IDs, unknown IDs and malformed IDs change nothing.
 */
export async function forgetMemo(
  store: StorePaths,
  id: string,
  queue: MutationQueue = async (_path, operation) => operation(),
): Promise<ForgetMemoResult> {
  const memoId = typeof id === "string" ? parseMemoId(id) : null;
  if (memoId === null) {
    return forgetMemoError("Invalid memo ID: expected exactly eight hexadecimal characters.");
  }
  if (!existsSync(store.dir)) return forgetMemoError(`No entry or note with id ${memoId}.`);
  return withStoreMutation(store.dir, async (handle) => {
    const text = await readMemoryText(store);
    const spans = entrySpans(text);
    const entryMatches = spans.filter((span) => metadataSlotId(span.entry) === memoId);
    const noteMatches = (await readNotes(store)).filter((note) => note.metadata.id === memoId);
    const ambiguous = () => forgetMemoError(
      `Ambiguous memo ID: ${memoId}. Duplicate IDs within a scope must be resolved manually.`,
    );

    if (noteMatches.length > 1) return ambiguous();
    if (noteMatches.length === 1) {
      const note = noteMatches[0];
      const referencing = spans.filter((span) => noteReference(span.entry) === note.rel);
      const mismatched = referencing.find((span) => {
        const entryMemoId = metadataSlotId(span.entry);
        return entryMemoId !== null && entryMemoId !== memoId;
      });
      if (mismatched !== undefined) {
        return forgetMemoError(`Note ${note.rel} has an index entry with a different memo ID (${
          metadataSlotId(mismatched.entry)
        }), not ${memoId}; refusing to forget it.`);
      }
      const matchingIndex = referencing.filter((span) => metadataSlotId(span.entry) === memoId);
      const unownedIndex = referencing.filter((span) => metadataSlotId(span.entry) === null);
      const otherEntries = entryMatches.filter((span) => noteReference(span.entry) !== note.rel);
      if (matchingIndex.length > 1 || otherEntries.length > 0) return ambiguous();
      const indexSpans = [...matchingIndex, ...unownedIndex];
      const unsafeRel = noteRecoveryPreflight(store, note.rel, note.metadata);
      if (unsafeRel !== null) return forgetMemoError(unsafeRel);
      return queue(note.path, async () => {
        const beforeRead = checkSafeNotePath(store, note.path);
        if (beforeRead.status === "missing") return forgetMemoError(`No entry or note with id ${memoId}.`);
        if (beforeRead.status === "unsafe") return forgetMemoError(beforeRead.message);
        let noteText: string;
        try {
          noteText = await readFile(note.path, "utf8");
        } catch (error) {
          if (isObject(error) && error.code === "ENOENT") {
            return forgetMemoError(`No entry or note with id ${memoId}.`);
          }
          throw error;
        }
        const parsed = parseNote(noteText);
        if (!parsed || parsed.metadata.id !== memoId) {
          return forgetMemoError("Selected note identity changed; read it again before forgetting it.");
        }
        const afterRead = checkSafeNotePath(store, note.path);
        if (afterRead.status === "missing") return forgetMemoError(`No entry or note with id ${memoId}.`);
        if (afterRead.status === "unsafe") return forgetMemoError(afterRead.message);
        const unsafeEntry = noteRecoveryPreflight(store, note.rel, parsed.metadata);
        if (unsafeEntry !== null) return forgetMemoError(unsafeEntry);
        let mode: number;
        try {
          mode = (await stat(note.path)).mode & 0o777;
        } catch (error) {
          if (isObject(error) && error.code === "ENOENT") {
            return forgetMemoError(`No entry or note with id ${memoId}.`);
          }
          throw error;
        }
        return publishForgetMemo(store, handle, {
          entries: [noteEntry(note.rel, parsed.metadata)],
          notes: [{ rel: note.rel, text: noteText, mode }],
          ...(indexSpans.length === 0 ? {} : { memoryNext: removeEntryBlocks(text, indexSpans) }),
          notePath: note.path,
          noteId: memoId,
        });
      });
    }

    if (entryMatches.length > 1) return ambiguous();
    if (entryMatches.length === 0) return forgetMemoError(`No entry or note with id ${memoId}.`);
    const span = entryMatches[0];
    const unsafeEntry = entryRecoveryPreflight(store, span.entry);
    if (unsafeEntry !== null) return forgetMemoError(unsafeEntry);
    const memoryNext = removeEntryBlocks(text, [span]);
    if (noteReference(span.entry) !== null) {
      // An orphaned note reference has no note file; omit snapshots so undo restores the line.
      return publishForgetMemo(store, handle, { entries: [span.entry], memoryNext });
    }
    return publishForgetMemo(store, handle, { entries: [span.entry], notes: [], memoryNext });
  });
}

export type RestoreResult =
  | { status: "restored"; scope: Scope; entries: MemoryEntry[] }
  | { status: "error"; message: string };

type MutationQueue = <T>(path: string, operation: () => Promise<T>) => Promise<T>;

class InvalidRecoveryRecordError extends Error {
  constructor(message: string) { super(message); this.name = "InvalidRecoveryRecordError"; }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemoryEntry(value: unknown): value is MemoryEntry {
  return isObject(value) && typeof value.line === "string" && !/[\r\n]/.test(value.line) &&
    (value.meta === undefined || (typeof value.meta === "string" && !/[\r\n]/.test(value.meta)));
}

/** Recovery metadata must be one complete comment on one line, never injected content. */
function isRecoveryMeta(value: unknown): value is string {
  return typeof value === "string" && !/[\r\n]/.test(value) &&
    value.startsWith("<!--") && value.endsWith("-->") && value.length >= 7;
}

/** Restore old deletion records or undo targeted updates, without overwriting later changes. */
export async function restoreEntry(
  stores: Record<Scope, StorePaths>,
  recoveryId: string,
  queue: MutationQueue = async (_path, operation) => operation(),
  scopes: readonly Scope[] = ["global", "local"],
  validateStore?: (store: StorePaths) => string | null,
  prepareStore?: (store: StorePaths) => Promise<void>,
): Promise<RestoreResult | null> {
  const parsedId = parseMemoId(recoveryId);
  if (!parsedId) return null;
  const matches = scopes.filter((scope) => {
    const file = join(stores[scope].recoveryDir, `${parsedId}.json`);
    assertNoRedirect(stores[scope], file);
    return existsSync(file);
  });
  if (matches.length === 0) return null;
  if (matches.length > 1) return { status: "error", message: "Ambiguous recovery ID across scopes; no changes made." };
  const scope = matches[0];
  const store = stores[scope];
  return queue(store.memoryFile, () => withStoreMutation(store.dir, async (handle) => {
    const error = validateStore?.(store);
    if (error) return { status: "error", message: error };
    const file = join(store.recoveryDir, `${parsedId}.json`);
    assertNoRedirect(store, file);
    // A queued sibling restore may already have consumed this record.
    if (!existsSync(file)) return null;
    const readRecord = async (): Promise<Record<string, unknown>> => {
      assertNoRedirect(store, file);
      let record: unknown;
      try { record = JSON.parse(await readFile(file, "utf8")); }
      catch (cause) { throw new InvalidRecoveryRecordError(`Cannot read recovery record: ${String(cause)}`); }
      if (!isObject(record) || record.id !== parsedId || record.scope !== scope) {
        throw new InvalidRecoveryRecordError("Recovery record ID/scope mismatch or invalid record.");
      }
      return record;
    };
    let record = await readRecord();
    // Preflight every recovered reference before preparation can mutate the store,
    // including legacy deletion records that contain references but no snapshots.
    try {
      if (typeof record.noteRel === "string") recoveryNoteTarget(store, record.noteRel);
      if (Array.isArray(record.entries)) {
        for (const entry of record.entries) {
          const rel = isMemoryEntry(entry) ? noteReference(entry) : null;
          if (rel !== null) recoveryNoteTarget(store, rel);
        }
      }
      if (Array.isArray(record.notes)) {
        for (const note of record.notes) {
          if (isObject(note) && typeof note.rel === "string") recoveryNoteTarget(store, note.rel);
        }
      }
    } catch (cause) { return { status: "error", message: String(cause) }; }
    try { await prepareStore?.(store); }
    catch (cause) { return { status: "error", message: String(cause) }; }
    // Migration may have rewritten the recovery record along with its note paths.
    if (prepareStore) record = await readRecord();
    if (record.kind === "update") {
      if (typeof record.memoId !== "string" || !parseMemoId(record.memoId) ||
          typeof record.before !== "string" || typeof record.after !== "string" ||
          (record.meta !== undefined && !isRecoveryMeta(record.meta)) ||
          (record.afterMeta !== undefined && !isRecoveryMeta(record.afterMeta)) ||
          (record.afterMeta !== undefined && !isRecoveryMeta(record.meta)) ||
          (record.noteRel !== undefined && typeof record.noteRel !== "string") ||
          (record.afterMeta !== undefined && typeof record.noteRel === "string")) {
        throw new InvalidRecoveryRecordError("Invalid update recovery record.");
      }
      try { if (typeof record.noteRel === "string") recoveryNoteTarget(store, record.noteRel); }
      catch (cause) { return { status: "error", message: String(cause) }; }
      const memo = await readMemo(stores, record.memoId, [scope]);
      if (memo.status === "error") return memo;
      const expectedMeta = record.afterMeta !== undefined ? record.afterMeta : record.meta;
      if (memo.entry.meta !== expectedMeta || memo.noteRel !== record.noteRel) {
        return { status: "error", message: "Memo identity/reference changed since the update; recovery retained." };
      }
      if (!memo.notePath && (/[\r\n]/.test(record.before) || /[\r\n]/.test(record.after))) {
        throw new InvalidRecoveryRecordError("Invalid fact recovery content.");
      }
      const before = record.before;
      const after = record.after;
      const metaRestoreChanged = record.afterMeta !== undefined && record.afterMeta !== record.meta;
      if (metaRestoreChanged && (memo.metaStart === undefined || memo.metaEnd === undefined)) {
        return { status: "error", message: "Memo metadata changed since the update; recovery retained." };
      }
      const restore = async (): Promise<RestoreResult> => {
        assertNoRedirect(store, file);
        if (memo.noteRel !== undefined) recoveryNoteTarget(store, memo.noteRel);
        if (memo.notePath) assertNoRedirect(store, memo.notePath);
        const current = memo.notePath ? await readFile(memo.notePath, "utf8") : memo.text.slice(memo.start, memo.end);
        if (current !== after) return { status: "error", message: "Memo changed since the update; refusing to overwrite later edits. Recovery retained." };
        await commitWithRevision(handle, store, async () => {
          if (memo.notePath) await replaceFile(memo.notePath, before);
          else if (metaRestoreChanged) {
            const restoredMeta = record.meta as string | undefined;
            const next = replaceFactSpans(memo.text, memo, true, restoredMeta, true, before);
            await replaceFile(store.memoryFile, next);
          } else {
            await replaceFile(store.memoryFile, memo.text.slice(0, memo.start) + before + memo.text.slice(memo.end));
          }
          await rm(file);
        });
        return {
          status: "restored", scope,
          entries: [memo.notePath ? memo.entry : {
            ...memo.entry,
            ...(metaRestoreChanged ? { meta: record.meta as string | undefined } : {}),
            line: before.replace(/\s+$/, ""),
          }],
        };
      };
      return memo.notePath ? queue(memo.notePath, restore) : restore();
    }
    if ((record.kind !== undefined && record.kind !== "forget") ||
        !Array.isArray(record.entries) || !record.entries.every(isMemoryEntry)) {
      throw new InvalidRecoveryRecordError("Invalid deletion recovery record.");
    }
    const text = await readMemoryText(store);
    const current = parseEntries(await readCatalogue(store));
    const entries = record.entries;
    const notes: { rel: string; text: string; path: string; mode: number; id: MemoId }[] = [];
    if (record.notes !== undefined) {
      if (!Array.isArray(record.notes)) throw new InvalidRecoveryRecordError("Invalid deletion note snapshots.");
      const paths = new Set<string>();
      for (const value of record.notes) {
        if (!isObject(value) || typeof value.rel !== "string" || typeof value.text !== "string" ||
            (value.mode !== undefined && (typeof value.mode !== "number" || !Number.isInteger(value.mode) || value.mode < 0 || value.mode > 0o777))) {
          throw new InvalidRecoveryRecordError("Invalid deletion note snapshot.");
        }
        const path = recoveryNoteTarget(store, value.rel);
        const parsed = parseNote(value.text);
        if (!parsed || paths.has(path) || !entries.some((entry) =>
          noteReference(entry) === value.rel && entryId(entry) === parsed.metadata.id)) {
          throw new InvalidRecoveryRecordError("Missing, duplicate or mismatched recovered note metadata.");
        }
        paths.add(path);
        if (existsSync(path)) return { status: "error", message: "A recovered note path already exists; recovery retained." };
        notes.push({ rel: value.rel, text: value.text, path, id: parsed.metadata.id,
          mode: typeof value.mode === "number" ? value.mode : 0o600 });
      }
      if (entries.some((entry) => noteReference(entry) && !notes.some((note) => note.rel === noteReference(entry)))) {
        throw new InvalidRecoveryRecordError("Missing recovered note snapshot.");
      }
    }
    const ids = entries.map(entryId).filter((id) => id !== null);
    if (new Set(ids).size !== ids.length) {
      return { status: "error", message: "Recovery record contains duplicate memo IDs; recovery retained." };
    }
    const isRetainedNoteIndex = (entry: MemoryEntry, existing: MemoryEntry): boolean => {
      if (record.notes === undefined) return false;
      const rel = noteReference(entry);
      if (rel === null) return false;
      const note = notes.find((item) => item.rel === rel);
      if (note === undefined) return false;
      const entryMemoId = entryId(entry);
      return entryMemoId !== null && entryMemoId === note.id &&
        entryId(existing) === entryMemoId && noteReference(existing) === rel;
    };
    if (entries.some((entry) => current.some((existing) => {
      const conflict = (entryId(entry) !== null && entryId(entry) === entryId(existing)) ||
        entry.line === existing.line;
      return conflict && !isRetainedNoteIndex(entry, existing);
    }))) {
      return { status: "error", message: "A recovered entry already exists; refusing to duplicate or overwrite it. Recovery retained." };
    }
    const facts = record.notes === undefined ? entries : entries.filter((entry) => !noteReference(entry));
    const body = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${serializeEntries(facts)}`;
    const created: string[] = [];
    assertNoRedirect(store, file);
    for (const entry of entries) {
      const rel = noteReference(entry);
      if (rel !== null) recoveryNoteTarget(store, rel);
    }
    await commitWithRevision(handle, store, async () => {
      try {
        for (const note of notes) {
          recoveryNoteTarget(store, note.rel);
          await mkdir(resolve(note.path, ".."), { recursive: true });
          // Check again after directory creation, before exclusive file creation.
          recoveryNoteTarget(store, note.rel);
          await createFileExclusive(note.path, note.text, note.mode);
          created.push(note.path);
        }
        if (facts.length) {
          if (existsSync(store.memoryFile)) await replaceFile(store.memoryFile, body);
          else await writeFile(store.memoryFile, body, { flag: "wx" });
        }
      } catch (error) {
        for (const path of created) await rm(path, { force: true });
        throw error;
      }
      await rm(file);
    });
    return { status: "restored", scope, entries };
  }));
}

/** Check every existing ancestor, including dangling symlinks, before recovery creates anything. */
function recoveryNoteTarget(store: StorePaths, rel: string): string {
  if (!/^notes\/.+\.md$/.test(rel) || rel.includes("\\") || /[\x00-\x1f\x7f]/.test(rel) ||
      rel.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new InvalidRecoveryRecordError("Unsafe recovered note path.");
  }
  const path = join(store.dir, rel);
  assertNoRedirect(store, path);
  return path;
}

export interface MemoryStat {
  scope: Scope;
  path: string;
  exists: boolean;
  bytes: number;
  entries: number;
  /** Existing fact entries targeted by a supersedes link in the same scope. */
  superseded: number;
  recoveryCount: number;
  notesCount: number;
  revision: number;
}

export async function statMemory(store: StorePaths): Promise<MemoryStat> {
  const text = await readMemoryText(store);
  const revision = await readStoreRevision(store);
  let recoveryCount = 0;
  if (existsSync(store.recoveryDir)) {
    recoveryCount = (await readdir(store.recoveryDir)).filter((f) => f.endsWith(".json"))
      .length;
  }
  const notesCount = (await readNotes(store)).length;
  const entries = parseEntries(text);
  const facts = entries.filter((entry) => noteReference(entry) === null);
  const targeted = new Set<MemoId>();
  for (const fact of facts) for (const id of supersedesIds(fact)) targeted.add(id);
  let superseded = 0;
  for (const fact of facts) {
    const id = entryId(fact);
    if (id !== null && targeted.has(id)) superseded++;
  }
  return {
    scope: store.scope,
    path: store.memoryFile,
    exists: existsSync(store.memoryFile) || notesCount > 0,
    bytes: Buffer.byteLength(text, "utf8"),
    entries: entries.length,
    superseded,
    recoveryCount,
    notesCount,
    revision,
  };
}

// ---------------------------------------------------------------------------
// Notes (frontmatter is authoritative; references are derived on demand)
// ---------------------------------------------------------------------------

export function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-");
  return (
    Array.from(slug)
      .slice(0, 48)
      .join("")
      .replace(/^-+|-+$/g, "") || "note"
  );
}

export interface NoteResult {
  indexLine: string;
  notePath?: string;
  noteRel?: string;
  duplicate: boolean;
  existing?: MemoryEntry[];
  id?: MemoId;
}

/** Model-chosen basename only; the UTC creation date is always prepended. */
export function validNoteSlug(slug: string): boolean {
  return slug.length <= 80 && /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(slug);
}

/** Write a standalone frontmatter note; never append its metadata to MEMORY.md. */
export async function writeNote(
  store: StorePaths,
  title: string,
  content: string,
  slug?: string,
): Promise<NoteResult> {
  if (slug !== undefined && !validNoteSlug(slug)) throw new InvalidNoteSlugError();
  return withStoreMutation(store.dir, async (handle) => {
    const existingEntries = parseEntries(await readCatalogue(store));
    const duplicates = findDuplicates(existingEntries, `#note [[notes/new.md]] ${title.trim()}`);
    if (duplicates.length > 0) {
      const existing = duplicates[0];
      const noteRel = noteReference(existing) ?? undefined;
      return { duplicate: true, existing: duplicates, indexLine: existing.line, noteRel, id: entryId(existing) ?? undefined };
    }
    const stamp = minuteStamp();
    const base = `${stamp.slice(0, 10)}-${slug ?? slugifyTitle(title)}`;
    const ids = new Set(existingEntries.map(entryId));
    let id: MemoId;
    do { id = parseMemoId(randomUUID().slice(0, 8))!; } while (ids.has(id));
    const metadata: NoteMetadata = { description: title.trim(), id, created: stamp, modified: stamp };
    const body = serializeNote(metadata, `${content.trim()}\n`);
    return commitWithRevision(handle, store, async () => {
      await ensureOwnedDirectory(store, store.notesDir, 0o700);
      for (let suffix = 1; ; suffix++) {
        const rel = `notes/${base}${suffix === 1 ? "" : `-${suffix}`}.md`;
        const abs = join(store.dir, rel);
        try { await createFileExclusive(abs, body); }
        catch (error) {
          if (isObject(error) && error.code === "EEXIST") continue;
          throw error;
        }
        return { indexLine: noteEntry(rel, metadata).line, notePath: abs, noteRel: rel, duplicate: false, id };
      }
    });
  });
}

class MemoryConflictError extends Error {
  constructor(message: string) { super(message); this.name = "MemoryConflictError"; }
}

class InvalidNoteSlugError extends Error {
  constructor() { super("Invalid note slug: use 1–80 letters/digits separated by hyphens, without a date, extension or path."); this.name = "InvalidNoteSlugError"; }
}

export type NoteResolution =
  | { status: "found"; store: StorePaths; absPath: string; rel: string }
  | { status: "error"; message: string };

/** Resolve existing scoped paths; reject traversal and symlinks outside a store. */
export function resolveNotePath(
  stores: Record<Scope, StorePaths>,
  input: string,
  scopes: Scope[] = ["global", "local"],
): NoteResolution {
  const matches: Extract<NoteResolution, { status: "found" }>[] = [];
  for (const scope of scopes) {
    const store = stores[scope];
    const dir = resolve(store.dir);
    const abs = isAbsolute(input) ? resolve(input) : resolve(dir, input);
    if (!abs.startsWith(dir + sep) || !existsSync(abs)) continue;
    const actual = realpathSync(abs);
    if (!actual.startsWith(realpathSync(dir) + sep) || !statSync(actual).isFile()) continue;
    matches.push({ status: "found", store, absPath: actual, rel: relative(dir, abs) });
  }
  if (matches.length === 1) return matches[0];
  return { status: "error", message: matches.length > 1
    ? `Ambiguous note path: ${input}. Specify scope 'local' or 'global'.`
    : `Note not found or outside the selected memory scope(s): ${input}.` };
}

export type MemoLookup =
  | { status: "found"; store: StorePaths; entry: MemoryEntry; text: string; start: number; end: number;
      metaStart?: number; metaEnd?: number; noteRel?: string; notePath?: string; noteText?: string }
  | { status: "error"; message: string };

/** Exact metadata ID lookup. Existing notes retain their index entry's ID. */
export async function readMemo(
  stores: Record<Scope, StorePaths>,
  input: string,
  scopes: Scope[] = ["global", "local"],
): Promise<MemoLookup> {
  const id = parseMemoId(input);
  if (!id) return { status: "error", message: "Invalid memo ID: expected exactly eight hexadecimal characters." };
  const matches: Extract<MemoLookup, { status: "found" }>[] = [];
  for (const scope of scopes) {
    const store = stores[scope];
    const text = await readMemoryText(store);
    const spans = entrySpans(text);
    for (const span of spans) {
      if (entryId(span.entry) === id) matches.push({ status: "found", store, text, ...span });
    }
    const refs = new Set(spans.map((span) => noteReference(span.entry)));
    for (const note of await readNotes(store)) {
      if (note.metadata.id === id && !refs.has(note.rel)) matches.push({ status: "found", store, entry: note.entry,
        text, start: 0, end: 0, noteRel: note.rel, notePath: note.path, noteText: await readFile(note.path, "utf8") });
    }
  }
  if (matches.length !== 1) return { status: "error", message: matches.length === 0
    ? `Memo not found: ${id}.`
    : `Ambiguous memo ID: ${id}. Specify scope; duplicate IDs within a scope must be resolved manually.` };
  const memo = matches[0];
  if (memo.notePath) return memo;
  const noteRel = noteReference(memo.entry);
  if (noteRel === null) return memo;
  if (!/^notes\/.+\.md$/.test(noteRel)) return { status: "error", message: `Unsafe note reference for memo ${id}.` };
  const resolved = resolveNotePath(stores, noteRel, [memo.store.scope]);
  if (resolved.status === "error") return resolved;
  if (!resolved.absPath.startsWith(realpathSync(memo.store.notesDir) + sep) ||
      (existsSync(memo.store.memoryFile) && resolved.absPath === realpathSync(memo.store.memoryFile))) {
    return { status: "error", message: `Note reference for memo ${id} points outside the notes directory.` };
  }
  return { ...memo, noteRel, notePath: resolved.absPath, noteText: await readFile(resolved.absPath, "utf8") };
}

export type UpdateResult =
  | { status: "updated"; entry: MemoryEntry; recoveryId: string }
  | { status: "unchanged"; entry: MemoryEntry }
  | { status: "error"; message: string };

/** Literal single-match edit for one fact line. */
export interface FactEdit {
  find: string;
  replace: string;
}

export interface UpdateOptions {
  /** Existing same-scope fact IDs to record as superseded. */
  supersedes?: readonly string[];
}

export type MemoUpdate =
  | string
  | FactEdit
  | { content: string; supersedes?: readonly string[] }
  | { find: string; replace: string; supersedes?: readonly string[] }
  | { supersedes: readonly string[] };

export type ResolvedUpdate =
  | { status: "ok"; update: MemoUpdate }
  | { status: "error"; message: string };

/** Validate memory_update arguments shared by every adapter and core. */
export function resolveUpdate(args: unknown): ResolvedUpdate {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { status: "error", message: "Give either content or both find and replace." };
  }
  const { content, find, replace, supersedes } = args as {
    content?: unknown; find?: unknown; replace?: unknown; supersedes?: unknown;
  };
  let parsedSupersedes: MemoId[] | undefined;
  if (supersedes !== undefined) {
    const result = resolveSupersedes(supersedes);
    if (result.status === "error") return result;
    parsedSupersedes = result.ids;
  }
  const hasContent = content !== undefined;
  const hasFind = find !== undefined;
  const hasReplace = replace !== undefined;
  if (hasContent) {
    if (hasFind || hasReplace) return { status: "error", message: "Give either content or both find and replace." };
    if (typeof content !== "string") return { status: "error", message: "content must be a string." };
    return {
      status: "ok",
      update: parsedSupersedes === undefined ? content : { content, supersedes: parsedSupersedes },
    };
  }
  if (hasFind || hasReplace) {
    if (!hasFind || !hasReplace) return { status: "error", message: "Give either content or both find and replace." };
    if (typeof find !== "string" || typeof replace !== "string") {
      return { status: "error", message: "find and replace must be strings." };
    }
    if (find.length === 0) return { status: "error", message: "find must not be empty." };
    if (/[\r\n]/.test(find) || /[\r\n]/.test(replace)) {
      return { status: "error", message: "find and replace must be single lines; newlines are not allowed." };
    }
    return {
      status: "ok",
      update: parsedSupersedes === undefined
        ? { find, replace }
        : { find, replace, supersedes: parsedSupersedes },
    };
  }
  if (parsedSupersedes !== undefined) {
    return { status: "ok", update: { supersedes: parsedSupersedes } };
  }
  return { status: "error", message: "Give either content or both find and replace." };
}

/** Replace one slice of a fact's metadata comment and/or its raw line. */
function replaceFactSpans(
  text: string,
  memo: { start: number; end: number; metaStart?: number; metaEnd?: number },
  metaChanged: boolean,
  metaAfter: string | undefined,
  lineChanged: boolean,
  lineAfter: string,
): string {
  if (!metaChanged) return text.slice(0, memo.start) + lineAfter + text.slice(memo.end);
  const metaStart = memo.metaStart!;
  const metaEnd = memo.metaEnd!;
  if (!lineChanged) return text.slice(0, metaStart) + metaAfter + text.slice(metaEnd);
  return text.slice(0, metaStart) + metaAfter + text.slice(metaEnd, memo.start) +
    lineAfter + text.slice(memo.end);
}

/** Called under the scope's memory-file mutation queue by the extension. */
export async function updateMemo(
  store: StorePaths, id: string, input: MemoUpdate,
  queueOrOptions: MutationQueue | UpdateOptions = async (_path, operation) => operation(),
  maybeOptions?: UpdateOptions,
): Promise<UpdateResult> {
  let queue: MutationQueue;
  let options: UpdateOptions;
  if (typeof queueOrOptions === "function") {
    queue = queueOrOptions;
    options = maybeOptions ?? {};
  } else {
    queue = async (_path, operation) => operation();
    options = maybeOptions ?? queueOrOptions ?? {};
  }
  let resolved: ResolvedUpdate;
  if (typeof input === "string") {
    resolved = resolveUpdate({
      content: input,
      ...(options.supersedes === undefined ? {} : { supersedes: options.supersedes }),
    });
  } else if (isObject(input) &&
      ("content" in input || "find" in input || "replace" in input || "supersedes" in input)) {
    const merged = { ...input } as Record<string, unknown>;
    if (options.supersedes !== undefined) merged.supersedes = options.supersedes;
    resolved = resolveUpdate(merged);
  } else {
    resolved = resolveUpdate(input);
  }
  if (resolved.status === "error") return resolved;
  const update = resolved.update;

  let contentInput: string | undefined;
  let edit: FactEdit | undefined;
  let supersedesInput: MemoId[] | undefined;
  let hasSupersedes = false;
  if (typeof update === "string") {
    contentInput = update;
  } else if ("find" in update) {
    edit = { find: update.find, replace: update.replace };
    if (update.supersedes !== undefined) {
      hasSupersedes = true;
      supersedesInput = [...update.supersedes] as MemoId[];
    }
  } else if ("content" in update) {
    contentInput = update.content;
    if (update.supersedes !== undefined) {
      hasSupersedes = true;
      supersedesInput = [...update.supersedes] as MemoId[];
    }
  } else {
    hasSupersedes = true;
    supersedesInput = [...update.supersedes] as MemoId[];
  }
  if (contentInput !== undefined && !contentInput.trim()) {
    return { status: "error", message: "Empty content — nothing updated." };
  }
  if (!existsSync(store.dir)) {
    return readMemo({ local: store, global: store }, id, [store.scope]);
  }
  return withStoreMutation(store.dir, async (handle) => {
    const memo = await readMemo({ local: store, global: store }, id, [store.scope]);
    if (memo.status === "error") return memo;
    const isNote = memo.noteText !== undefined;

    let metaAfter = memo.entry.meta;
    let metaChanged = false;
    if (hasSupersedes) {
      if (isNote) {
        return { status: "error", message: "Notes cannot carry supersedes links; only facts can supersede another fact." };
      }
      const targetError = await supersedesTargetError(store, supersedesInput ?? [], id);
      if (targetError !== null) return { status: "error", message: targetError };
      metaAfter = withSupersedes(memo.entry.meta, supersedesInput ?? []);
      metaChanged = metaAfter !== memo.entry.meta;
    }

    let before: string;
    let after: string;
    let lineChanged = false;
    if (edit !== undefined) {
      if (isNote) {
        return { status: "error", message: "find and replace edits facts only; use content to update a note." };
      }
      const line = memo.text.slice(memo.start, memo.end);
      let count = 0;
      let first = -1;
      for (let pos = line.indexOf(edit.find); pos !== -1; pos = line.indexOf(edit.find, pos + 1)) {
        if (first === -1) first = pos;
        count++;
      }
      if (count === 0) return { status: "error", message: `No match for find in memo ${id}; nothing changed.` };
      if (count > 1) {
        return { status: "error", message: `find matches ${count} times in memo ${id}; add surrounding context so it matches once. Nothing changed.` };
      }
      const edited = line.slice(0, first) + edit.replace + line.slice(first + edit.find.length);
      const checked = edited.trim();
      if (!checked) return { status: "error", message: "Empty content — nothing updated." };
      if (noteReference({ line: checked })) {
        return { status: "error", message: "Cannot turn a fact into a note reference using memory_update." };
      }
      if (checked.startsWith("<!--") && checked.endsWith("-->")) {
        return { status: "error", message: "A fact cannot be replaced with a metadata comment." };
      }
      const lengthError = rawFactTooLong(edited);
      if (lengthError) return { status: "error", message: lengthError };
      before = line;
      lineChanged = line !== edited;
      after = lineChanged ? edited : line;
    } else if (contentInput !== undefined) {
      if (isNote) {
        const content = contentInput;
        before = memo.noteText!;
        const parsed = parseNote(before);
        if (parsed) {
          if (parsed.body.trim() === content.trim()) {
            after = before;
          } else {
            after = serializeNote({ ...parsed.metadata, modified: minuteStamp() }, `${content.trim()}\n`);
            lineChanged = true;
          }
        } else {
          // Legacy low-level callers remain supported; extension entrypoints migrate first.
          const prefix = before.match(/^(?:<!-- pi-remember note: [^\r\n]* -->\r?\n)?# [^\r\n]*\r?\n(?:\r?\n)?/)?.[0] ?? "";
          if (before.slice(prefix.length).trim() === content.trim()) {
            after = before;
          } else {
            after = `${prefix}${content.trim()}\n`;
            lineChanged = true;
          }
        }
      } else {
        const normalized = normalizeFact(contentInput);
        const lengthError = factTooLong(normalized);
        if (lengthError) return { status: "error", message: lengthError };
        if (noteReference({ line: normalized })) {
          return { status: "error", message: "Cannot turn a fact into a note reference using memory_update." };
        }
        if (normalized.startsWith("<!--") && normalized.endsWith("-->")) {
          return { status: "error", message: "A fact cannot be replaced with a metadata comment." };
        }
        before = memo.text.slice(memo.start, memo.end);
        lineChanged = memo.entry.line !== normalized;
        after = lineChanged ? normalized : before;
      }
    } else {
      // Supersedes-only metadata update on a fact; a note was refused above.
      before = isNote ? memo.noteText! : memo.text.slice(memo.start, memo.end);
      after = before;
    }

    if (!lineChanged && !metaChanged) return { status: "unchanged", entry: memo.entry };
    if (metaChanged && (memo.metaStart === undefined || memo.metaEnd === undefined)) {
      return { status: "error", message: `Cannot locate metadata for memo ${id}; nothing changed.` };
    }

    const apply = async (): Promise<UpdateResult> => {
      // Ordinary file edits use this queue too. Do not overwrite a newer note body.
      if (memo.notePath && await readFile(memo.notePath, "utf8") !== before) {
        return { status: "error", message: "Note changed while preparing the update; read it again before retrying." };
      }
      const recoveryId = randomUUID().slice(0, 8);
      await commitWithRevision(handle, store, async () => {
        await ensureRecoveryDirectory(store);
        const recordPath = join(store.recoveryDir, `${recoveryId}.json`);
        const record = {
          kind: "update", id: recoveryId, scope: store.scope, timestamp: minuteStamp(),
          memoId: parseMemoId(id), before, after, meta: memo.entry.meta,
          ...(metaChanged ? { afterMeta: metaAfter } : {}),
          noteRel: memo.noteRel,
        };
        await createFileExclusive(recordPath, JSON.stringify(record, null, 2));
        try {
          if (memo.notePath) await replaceFile(memo.notePath, after);
          else {
            const next = replaceFactSpans(memo.text, memo, metaChanged, metaAfter, lineChanged, after);
            await replaceFile(store.memoryFile, next);
          }
        } catch (error) {
          try { await rm(recordPath, { force: true }); } catch { /* preserve the publish error */ }
          throw error;
        }
      });
      const entry = memo.notePath ? memo.entry : {
        ...memo.entry,
        meta: metaAfter,
        line: lineChanged ? after.replace(/\s+$/, "") : memo.entry.line,
      };
      return { status: "updated", entry, recoveryId };
    };
    return memo.notePath ? queue(memo.notePath, apply) : apply();
  });
}

export type PinResult =
  | { status: "updated"; entry: MemoryEntry; pinned: boolean }
  | { status: "unchanged"; entry: MemoryEntry; pinned: boolean }
  | { status: "error"; message: string };

interface LocatedFactMeta {
  entry: MemoryEntry;
  metaStart?: number;
  metaEnd?: number;
  metaRaw?: string;
}

function locateFactMeta(text: string, id: MemoId): LocatedFactMeta[] {
  const matches: LocatedFactMeta[] = [];
  let offset = 0;
  let pending: { start: number; end: number; raw: string; text: string } | undefined;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    let lineEnd = newline === -1 ? text.length : newline;
    if (lineEnd > offset && text[lineEnd - 1] === "\r") lineEnd--;
    const raw = text.slice(offset, lineEnd);
    const trimmed = raw.trim();
    if (trimmed.startsWith("<!--") && trimmed.endsWith("-->")) {
      pending = { start: offset, end: lineEnd, raw, text: trimmed };
    } else if (trimmed.length > 0) {
      const entry: MemoryEntry = {
        meta: pending?.text,
        line: raw.replace(/\s+$/, ""),
      };
      if (entryId(entry) === id) {
        matches.push({
          entry,
          metaStart: pending?.start,
          metaEnd: pending?.end,
          metaRaw: pending?.raw,
        });
      }
      pending = undefined;
    }
    if (newline === -1) break;
    offset = newline + 1;
  }
  return matches;
}

/**
 * Add or remove the `pin` token on one fact's metadata comment in MEMORY.md.
 * Keeps every other metadata token and all unrelated bytes. No-op pin requests
 * and errors do not change the store or its revision.
 */
export async function pinEntry(
  store: StorePaths, id: string, pinned: boolean = true,
): Promise<PinResult> {
  const memoId = parseMemoId(id);
  if (!memoId) return { status: "error", message: "Invalid memo ID: expected exactly eight hexadecimal characters." };
  if (!existsSync(store.dir)) return { status: "error", message: `Memo not found: ${memoId}.` };
  return withStoreMutation(store.dir, async (handle) => {
    const text = await readMemoryText(store);
    const matches = locateFactMeta(text, memoId);
    if (matches.length === 0) return { status: "error" as const, message: `Memo not found: ${memoId}.` };
    if (matches.length > 1) {
      return { status: "error" as const, message: `Ambiguous memo ID: ${memoId}. Specify scope; duplicate IDs within a scope must be resolved manually.` };
    }
    const located = matches[0];
    const nextMeta = withPin(located.entry.meta, pinned);
    if (nextMeta === located.entry.meta || located.metaStart === undefined || located.metaEnd === undefined || located.metaRaw === undefined) {
      return { status: "unchanged" as const, entry: located.entry, pinned: isPinned(located.entry) };
    }
    const raw = located.metaRaw;
    const open = raw.indexOf("<!--");
    const close = raw.lastIndexOf("-->") + 3;
    const nextRaw = raw.slice(0, open) + nextMeta + raw.slice(close);
    const nextText = text.slice(0, located.metaStart) + nextRaw + text.slice(located.metaEnd);
    const nextEntry: MemoryEntry = { ...located.entry, meta: nextMeta };
    await commitWithRevision(handle, store, async () => {
      await replaceFile(store.memoryFile, nextText);
    });
    return { status: "updated" as const, entry: nextEntry, pinned: isPinned(nextEntry) };
  });
}
