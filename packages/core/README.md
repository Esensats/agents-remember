# @seangle/remember-core

Host-agnostic plain-file memory engine for coding agents. This is the shared
engine behind [agents-remember](https://github.com/Esensats/agents-remember);
Pi users should install
[@seangle/pi-remember](https://www.npmjs.com/package/@seangle/pi-remember).

- Facts in `MEMORY.md`; detailed notes in Markdown with validated frontmatter.
- Stable memo IDs, lexical search, derived catalogues, and bounded snapshots.
- Bounded, cached discovery of child workspaces that keep a bank of their own.
- A frozen per-session baseline plus `<system_reminder>` deltas, so an injected
  snapshot never rewrites the head of a conversation.
- In-place updates, recoverable deletion, and conflict-aware undo.
- Explicit workspace initialization and store-version guards.
- No host SDK imports, runtime dependencies, database, embeddings, or model calls.

## Install

```sh
npm install @seangle/remember-core
```

Requires Node.js >=22.15. Published code is plain ESM JavaScript.

Adapters supply store paths, configuration, mutation serialization, and UI.
The engine does not select a harness-specific global directory or migrate
legacy stores automatically. See the
[architecture and store documentation](https://github.com/Esensats/agents-remember#core)
and the [source API](https://github.com/Esensats/agents-remember/tree/main/packages/core/src).

A populated store requires `remember.json` with `{"version":1}`. Use
`@seangle/remember-migrators` for supported legacy stores; do not mark
unvalidated content as current by hand.

`resolveProjectRoot()` and `resolveProjectStores()` select the canonical project
bank root with filesystem reads only, without running Git or writing anything.
`repo-shared` (the default) maps repository subdirectories and linked worktrees
to the main working-tree root, `worktree-isolated` keeps a linked worktree
isolated, and `directory` uses the target directory itself. An explicit target
stays itself when it is a Git working-tree root, lies outside Git, or already
has `<configDir>/memory`; malformed `.git` markers fall back safely to the
canonical target instead of guessing. `parseProjectRootPolicy()`,
`isProjectRootPolicy()` and `projectRootPolicyError()` share policy validation
and clear rejection messages. `resolveProjectStores()` also returns `target`,
`policy`, `explicit`, and `shadows`: existing worktree or subdirectory banks
skipped by `repo-shared`, classified as `worktree` or `subdirectory`. Neither
store is changed. `shadowWarnings()` gives accurate, kind-specific keep and
manual-merge guidance. `workspaceRootOf()` returns the canonical root attached
to a resolved local store, and the global store path is independent of that
resolution.

`discoverNestedStores()` finds child workspaces under the resolved workspace
root, bounded by depth, directory count, wall-clock budget, and store count; it
never follows a symlink, runs a subprocess, or calls a synchronous filesystem
function, skips Git metadata and linked worktrees mapped back to the main
repository under `repo-shared`, deduplicates canonical store roots, and caches a
finished walk for 30 s. Pass `rootIsResolved: true` when the root came from
`resolveProjectStores` so an explicit worktree or existing subdirectory bank is
scanned exactly and never climbs into an enclosing repository. Each found store
carries its canonical `root`; `advertiseRoot()` returns the absolute canonical
path to show from any session working directory, and `advertisedNestedScan()`
builds the snapshot display copy with both relative label and absolute path.
`buildSnapshot()` lists what it found after the two scopes.

`renderSnapshot(input, options)` is the shared whole-entry snapshot renderer.
It takes already-read `Catalogue` values (`{ text, facts, notes }`) for the
global and project scopes plus a `NestedScan`, never touches the filesystem, and
returns `{ text, usage, state }`. Facts, note titles and nested banks have
independent `maxChars` and `maxEntries` budgets (`DEFAULT_SNAPSHOT_BUDGETS`
follows the 1,200-char / 8-fact, 400-char / 8-note and 400-char / 6-nested
defaults). Fact blocks, metadata comments and note catalogue lines stay whole:
an entry that does not fit is omitted, and one omission line per section counts
all omitted entries and omitted pinned facts. Pinned facts come first, then
remaining facts newest-first; notes sort by modified date, then created date,
then relative path; nested banks sort by depth then relative path. Fixed trust
framing and section headings stay outside content budgets; the nested heading
and explanation count inside the nested budget. Usage returns per-section
`chars`, `shown`, `total`, `omitted`, `omittedPinned`, `truncated` and
`totalChars`, plus totals. `fitWholeEntries()` exposes the same atomic fitting
primitive, and `sectionUsage()` sums section usage records. `SNAPSHOT_OVERFLOW_TEXT`
is the bounded cue hosts inject when memory exists but no entry fits the
configured budget. `buildSnapshot()` and `middleTruncate()` remain in `inject.ts`
for compatibility; adapters and the CLI use `renderSnapshot()`.

`SnapshotLedger` holds one frozen snapshot per session. Render the frozen text
for as long as the session lasts and append what `delta()` returns for a later
change: the system prompt stays byte-identical and the provider's prefix cache
survives writes. Global changes diff per entry (`globalText` and/or
`globalState` from `globalStateFromCatalogue()`), sharing the same compact
`+`/`~`/`-` lines and budget as local changes; the coarse
`GLOBAL_CHANGED_LINE` remains only as a fallback when a global read is
unparseable, has no entry identities, or is marked indeterminate. Rendering
never moves the baseline, so once a host has appended a block it calls
`advance(session, state, globalOptions)` with the state that block was rendered
from: the next `delta()` then names only newer changes, and a block the host
could not deliver is rendered again. `advanceGlobal()` moves only the global
baseline for a full global read; `get()` and `global()` expose the baselines so
adapters can verify a guarded own-write advance. `freeze()`, `advance()`,
`advanceGlobal()` and `adoptSnapshotRevisions()` move a baseline;
`exportBaseline()` and `restoreBaseline()` serialize and restore the exact
baseline (frozen head text, advanced state, original `snapshotAt`, and global
text/state/parseability) for reload/resume; `maxChars` can override the ledger
budget for one call. `captureState()` and `stateFromCatalogue()` build the diffable state from
a catalogue that is already read, with optional `SnapshotRevisions`
(`local`, `global`, and nested bank revisions) captured alongside the data.
`SnapshotLedger.snapshotAt(session)` returns the revisions captured at
`freeze()`; `advance()` moves only the delta baseline and never rewrites that
frozen-head revision.

`formatStaleHint(current, snapshotAt, maxChars?)` returns `""` when the two
revisions are equal, otherwise one bounded line:
`memory revision N (snapshot at M); re-read memory with memory_read or
memory_status.` `staleHintLines()` returns structured whole lines with stable
bank keys (`local`, `global`, `nested:<rel>`) for every changed,
unacknowledged bank. `formatStaleHints()` packs whole lines only and stops
before a line that does not fit. `planReminder(fullDelta, renderDeltaAtBudget,
hints, maxChars)` packs a delta and as many whole hint lines as fit, re-renders
the delta in the room left (including global entry lines), and returns only
the hint lines actually delivered. `acknowledgeHintLines()` merges only those
delivered keys. Adapters put the plan in the bounded tail reminder, never
advance or acknowledge an uncommitted DSH block, and put the hint in a fresh
block's header only when a mutation raced that first render. Equality adds no
bytes. `SnapshotLedger.adoptSnapshotRevisions()` supplies the current baseline
once for a legacy persisted entry that has no captured revisions.

Facts are capped at `FACT_LIMIT` (300 grapheme clusters) in `appendEntry` and
fact updates in `updateMemo`. `trimFactDraft` and `factTooLong` provide the
shared trimmed-draft rejection message used by every adapter.

`updateMemo` accepts a replacement content string or a `{find, replace}` edit.
`find` is literal, non-empty and must match the raw fact line exactly once;
`replace` may be empty but not contain a newline. Find/replace edits facts only
(refusing notes with a pointer to `content`) and validates the result like any
fact update, counting the 300-grapheme limit on the raw stored result while
preserving unrelated bytes such as trailing whitespace. `resolveUpdate` validates
the shared adapter arguments, including an optional `supersedes` array of
eight-hex memo IDs (duplicates are removed; `[]` clears links).

`forgetMemo(store, id, queue?)` removes exactly one fact or note by its
eight-hex metadata ID (`parseMemoId`); it never matches text or metadata
substrings. For a fact it removes only that metadata comment and fact line,
keeping every other byte of `MEMORY.md` intact, so neighbors that cite the ID
in text or metadata or keep a stale `supersedes` link stay byte-identical.
For a note it removes only that note file and any matching `MEMORY.md` index
entry, leaving other files untouched. Before reading and again before removal
it verifies that the note path is still inside `notesDir` with no symlink
ancestors; unsafe note references that cannot round-trip through recovery and
index entries whose metadata ID differs from the note ID are refused. It
returns a `ForgetMemoResult`: `{ status: "forgotten", removed, recoveryId }` on
success, or `{ status: "error", message, removed: [], recoveryId: null }` for
malformed IDs (`Invalid memo ID...`), missing IDs (`No entry or note with id
<id>.`), duplicate IDs (ambiguous; a note and its own index entry count as one
memo), unsafe note paths and mismatched note index IDs. Successful removal runs
under the store lock and the note queue, writes the existing `kind: "forget"`
recovery record for only the removed entry or note, and bumps `.revision` once.
Errors, duplicates, missing and refused targets change nothing and do not bump
the revision; a failed publish is rolled back or keeps a usable recovery
record. After a crash window where a forgotten note file is gone but its
same-ID `MEMORY.md` index line remains, `restoreEntry` restores only the note
bytes and does not duplicate the index line. Removed entries and note
references that cannot round-trip through recovery (unsafe paths or embedded
carriage returns) are refused before any change.

`findSimilarFacts` ranks existing same-scope facts for a candidate without
reading note bodies or returning note references. It uses Unicode-aware
normalization consistent with the search tokenizer (NFKC, Unicode letters,
numbers and marks; CJK runs become character bigrams) so Cyrillic and Chinese
facts participate. It skips normalized exact duplicates, requires at least two
shared content tokens and 60% containment of the shorter token set, and returns
at most three deterministically ranked entries. The 60% threshold is calibrated
to reject single-token and generic 50% overlap false positives (unrelated facts
sharing common words score below it and produce no warning). `appendEntry`
reports them in `AppendResult.similar` without blocking the write. `appendEntry`
and `updateMemo` accept `supersedes` targets, validate that every target is an
existing fact in the same scope (not a note, self or missing ID), and store
additive whitespace-delimited `supersedes <id>` tokens in the fact metadata
comment; punctuation-separated text and malformed IDs are not tokens.
`supersedesIds`, `withSupersedes`, `supersededBy`, `resolveSupersedes`,
`stripSupersedesTokens` and `supersedesTargetError` expose the parsing,
additive metadata edit, reverse lookup, query stripping and validation. A
metadata-only link change still writes a recovery record so `restoreEntry`
restores the previous comment; notes never carry links. `forgetEntries` strips
supersedes pairs before metadata query matching, so forgetting an old fact by ID
keeps its replacement. Recovery metadata fields must be complete single-line
comments; a record with `afterMeta` requires the previous `meta`, so malformed
records cannot inject lines or write `undefined`. Injected snapshots add no
extra marker, but the fact's raw metadata comment still prints there (so a
linked fact shows `supersedes <id>` as it shows `pin`); `memory_search` and
catalogue reads add no marker. `statMemory` counts superseded facts
(`superseded`). Known limit: metadata-only `supersedes` changes are not reported
by `SnapshotLedger` / `diffStates`, which track fact text and pin changes.

Mutations to one store are serialized across processes with a lock directory
`<store>/.lock/` created by atomic `mkdir` and holding `owner.json` (a random
token, pid, hostname, boot id and process start when available, timestamps, and
an optional revision intent). The owner refreshes a heartbeat while it holds the
lock; stale owners are reclaimed by atomic rename-to-stale followed by a recheck,
then removed. A lock directory with no valid owner file becomes stale after a
short acquisition window (200 ms by default). Acquisition is bounded and fails
with `StoreLockError`. `release()` removes the lock only when its token and
directory identity still match.

Every committed state change bumps the monotonic `<store>/.revision` sidecar by
exactly one. A missing file means 0 for legacy stores; a malformed file is a
`StoreRevisionError` and is never reset. Appends of new facts or notes, updates
that write, forgets that remove entries, successful restores, and pin token
changes commit a revision. Duplicates, no-ops, unchanged or failed operations,
reads, and status do not create or bump it. Intent is recorded before data is
published and cleared after the revision is written. Recovery is monotonic and
at-least-once: a crash after intent is recorded but before data is published can
still advance the revision without a data change. Publish failures preserve
their original error, and recovery records created before a practical cleanup
failure are removed when the data was not changed. `readStoreRevision()` reads
the counter. `readStoreSnapshot()` checks for a pending lock/intent and retries
a revision/content/revision read while a writer moves it or holds an intent, and
fails with `StoreRevisionError` if a pending intent remains. `statMemory()`
includes `revision`. `pinEntry()` changes only the `pin` metadata token and
preserves unknown tokens and unrelated bytes.

This coordination relies on local filesystem semantics for atomic directory
creation, rename, and metadata visibility. On NFS or another network filesystem
without those guarantees, or with unsynchronized clocks, the lock may not exclude
writers on different hosts. External editors that rewrite store files without
using the core engine bypass the lock. Store locks are not recursive: a nested
request from the same process is refused with `StoreLockError` instead of
deadlocking. `initializeMemory` and the migrator strategies do not acquire the
store lock (they rely on exclusive creation and a staged rename). Memory is agent-writable data, not trusted instructions; do not
store secrets.

Before writing recovery, the engine creates `recovery/.gitignore` containing
`*` if missing, without overwriting existing rules. Reads, initialization, and
no-op mutations leave recovery untouched. Recovery can retain removed content;
ignoring it does not untrack committed records or remove them from Git history.

## License

Apache-2.0. Copyright 2026 Esensats.
