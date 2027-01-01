# Changelog

## 0.6.4

### Fixed

- Persist the exact advanced snapshot baseline and acknowledgements across
  `/reload`, resume, and restart. Core exposes serializable baseline
  export/restore (frozen head text, advanced state, original `snapshotAt`, and
  global baseline text/state/parseability); Pi stores it in `remember-frozen` v2
  entries with backwards-compatible v1 parsing, persists after initial freeze,
  own-write advance, delivered delta, full global read, and revision adoption,
  and saves acknowledged revisions after own-write advances. Reloading no longer
  echoes own writes or returns stale revision hints.

## 0.6.3

### Fixed

- A session's own successful memory mutations (including nested-root writes and
  migrations) no longer echo back as change reminders or stale revision hints.
  Pi advances its local, global or nested baseline past the mutation only when
  the affected bank moved by the expected revision step from the baseline, no
  other bank moved, and the diff accounts only for the entry or entries the tool
  wrote; overlapping own writes advance together, while a concurrent foreign
  write keeps the baseline and is reported alongside the own change.
- Global memory changes are rendered as compact per-entry delta lines with memo
  IDs and note titles, like local changes, instead of always collapsing to
  `~ global memory changed; read it with memory_read({scope: "global"})`. The
  coarse line remains the fallback for unparseable or indeterminate global
  reads.

### Changed

- Requires `@seangle/remember-core@^0.4.3` and
  `@seangle/remember-migrators@^0.2.5`; the new core brings the guarded
  own-write advance and per-entry global delta APIs used by OpenCode and DSH as
  well.

## 0.6.2

### Fixed

- Deliver the standalone legacy-migration offer once per request instead of
  repeating it on every `context_with_system` call, and clear a stale offer when
  `/memory migrate` succeeds.
- Remember migration-offer history per session and canonical workspace, so
  reloads, resumes or returning through another workspace do not re-offer after
  a prior decline.
- Detect and plan migrations against target occupancy: a nonempty unmarked
  target refuses a copy during planning, and detection selects an in-place
  legacy target instead of recommending an impossible copy.
- A Pi session that switches workspace under the same session id now starts a
  fresh baseline for the new project instead of diffing one workspace's facts
  and nested banks against another's; a session-key change without a lifecycle
  event also clears transient notices, acknowledgements, and pending blocks.
- Overlapping snapshot refreshes after sibling memory writes now carry a
  generation token, so an older read that finishes late cannot overwrite a newer
  reminder or pending state, and a refresh spanning a lifecycle or workspace
  change is discarded instead of misattributed.
- `context_with_system` reconciles a pending changes/tail report against the
  live store immediately before delivery. Reverted additions are no longer sent
  followed by a deletion, and a full read of a changed global store clears the
  pending global-change line instead of asking for a read that already happened;
  partial views (filtered reads, search hits, memo/note reads, status) leave the
  line pending. A reconciliation superseded by a newer operation is not delivered
  with its stale plan and does not clear the newer pending report.
- Session suppression persists in a `remember-suppression` custom entry across
  reload, resume, and compaction: nested-bank notices already delivered or banks
  already read are not announced again, the migration offer is not repeated, and
  read acknowledgements for changed banks survive resume. Compaction still
  refreshes the snapshot head as before.
- Nested-bank notices are delivered once per request and capped per session,
  retire banks read via canonical path resolution, and no longer announce older
  or deleted banks after counts change or the branch switches.
- Nested-bank touch detection runs only for successful non-memory tool results
  and structured path fields, ignoring patterns, URLs, unrelated paths, and
  store-relative note paths.
- Empty nested banks are no longer advertised, and failed updates or invalid
  facts no longer auto-initialize an empty bank on the way to the error.
- Nested discovery and snapshot reads count only valid notes, accept notes-only
  banks without `MEMORY.md`, ignore marker whitespace padding, validate cached
  banks, and mark scans incomplete when fact reads are capped or nested note
  headers/notes listings are invalid or unreadable. Indeterminate nested notes
  and truncated inventories no longer produce false removals, additions or
  `nestedChanged` reports; discovery cache keys include skip options and
  cancellation, partial scans are not cached, and mutations invalidate cached
  scans.
- Transient store validation/I/O errors and intermediate invalid note headers
  are treated as indeterminate rather than deletions, preserving the frozen
  baseline and avoiding repeated global-changed reminders; a failed initial
  read no longer freezes another scope's content as an empty baseline.

### Changed

- Requires `@seangle/remember-core@^0.4.2` and
  `@seangle/remember-migrators@^0.2.4`.

## 0.6.1

### Added

- Optional per-section snapshot budget overrides in Pi and the CLI
  (`REMEMBER_INJECT_FACTS_CHARS_GLOBAL` / `_LOCAL`,
  `REMEMBER_INJECT_NOTES_CHARS_GLOBAL` / `_LOCAL`,
  `REMEMBER_INJECT_FACTS_ENTRIES_GLOBAL` / `_LOCAL`,
  `REMEMBER_INJECT_NOTES_ENTRIES_GLOBAL` / `_LOCAL` and
  `REMEMBER_INJECT_ENTRIES_NESTED`), with matching `injectCharsFacts*`,
  `injectCharsNotes*`, `inject*Entries*` and `injectEntriesNested` options in
  OpenCode and DSH. Facts and notes default to 8 entries each and the nested
  section to 6 entries; unset character overrides fall back to the scope cap.
  Budgets must be positive integers: positive fractions are floored, and
  invalid, zero, negative or sub-one values fall back to the scope or core
  default.
- `memory_status` reports per-section snapshot usage (`shown/total`, omitted and
  pinned-omitted counts, truncation), totals straight from core's renderer, and
  effective per-section character/entry budgets including overrides.
- When existing memory cannot fit the configured snapshot budget, the section
  or snapshot carries core's bounded `SNAPSHOT_OVERFLOW_TEXT` cue naming
  `memory_read` and `memory_status` instead of an empty block or the no-memory
  cue. CLI `snapshot` prints this cue and exits `0`; an actually empty snapshot
  still exits `1`.
- Core exports `SNAPSHOT_OVERFLOW_TEXT` for that cue. CLI `summary` and
  `snapshot` JSON output add `budgets` (mapped per-section core budgets) and
  `usage`; human summary output shows per-section caps, shown/total entries,
  omitted counts and truncation, and `snapshot --stats` reports shown/total,
  omitted and truncated entries.

### Changed

- Pi, OpenCode and DSH adapters and the CLI render snapshots with core's
  structured whole-entry `renderSnapshot()` from structured catalogues and the
  nested scan instead of the pre-rendered string `buildSnapshot` / 20/80
  `middleTruncate` path. Facts, metadata comments and note catalogue lines stay
  whole; facts and note titles have independent character and entry-count
  budgets per scope; facts render pinned first then newest-first; note titles
  sort by modified date; known `#note` references are deduplicated from facts
  because the note-titles section lists every note. Excluded entries produce
  one omission line per section with accurate omitted and pinned-overflow
  counts, and the trust framing and headings stay outside content budgets.
- `REMEMBER_INJECT_CHARS_GLOBAL` and `REMEMBER_INJECT_CHARS_LOCAL` (and
  OpenCode/DSH `injectCharsGlobal` / `injectCharsLocal`) now cap the facts and
  notes sections of that scope separately instead of one combined truncated
  string. Existing stores need no migration. Newly rendered snapshots have
  different bytes (section subheadings, pinned-first order, note-title lines
  and omission lines); an existing frozen session entry is restored unchanged
  and keeps its bytes, and delta/stale-hint lifecycle is unchanged. CLI summary
  and snapshot usage mark `truncated` whenever entries were omitted or a nested
  scan was incomplete, even when the omitted count is zero.
- Requires `@seangle/remember-core@^0.4.1` for the new overflow cue API and
  structured renderer behavior; `@seangle/remember-migrators@^0.2.3` is
  unchanged.

## 0.6.0

### Added

- Local memory resolves to a canonical project root through the shared
  `repo-shared` policy: a Git repository, any subdirectory of it, and linked
  worktrees share the main working-tree bank, while separate nested repositories
  and non-Git directories keep their own. `REMEMBER_PROJECT_ROOT_POLICY` selects
  `worktree-isolated` (a linked worktree uses its own root) or `directory` (the
  target directory itself); unknown values are rejected at load with a clear
  error. An explicit `root` that is a Git working-tree root, is outside Git, or
  already has `.agents/memory` stays that exact directory; an explicit
  subdirectory follows the policy. Existing stores are never moved, merged or
  deleted; when `repo-shared` ignores an older linked-worktree or subdirectory
  bank with content, `memory_status` reports both paths and the kind-specific
  keep or manual-merge guidance.
- Store mutations are serialized across processes through core's atomic
  `<store>/.lock/` directory with an owner heartbeat, stale-owner recovery, and
  bounded acquisition (`StoreLockError`). Each committed mutation bumps the
  monotonic `.revision` sidecar once; a missing sidecar reads 0 for legacy
  stores, and a malformed or symlinked `.revision` reports an error, skips
  injection rather than showing a false empty store, and is never reset. Pi
  routes append, update, forget, restore and note writes through core's locked
  mutation APIs and holds no local mutation queue outside the core lock.
  `memory_status` reports `revision N` for local, global and nested banks; reads
  and status never create `.revision` or `.lock`.
- The frozen snapshot records local, global and nested bank revisions from the
  same consistent read as its catalogue. While revisions match, injection adds
  nothing and the head stays byte-identical; when a bank advances, a bounded
  scope-labelled hint (`local: memory revision N (snapshot at M); ...`, also
  `global` and `nested <rel>`) rides in the same `REMEMBER_DELTA_CHARS`-bounded
  `<system_reminder>` tail block without changing the head. Whole hint lines are
  packed around the re-rendered delta, and only delivered banks are
  acknowledged; any remaining lines stay pending for a later request.
  `memory_read`, `memory_search`, `memory_status` and `/memory status`
  acknowledge only banks whose content the result actually showed at that same
  revision; empty filtered results, failed reads, alternate roots, unselected
  scopes, and concurrent later changes clear nothing. A mutation racing a fresh
  first render puts the hint once in that block's header; a persisted legacy
  frozen entry adopts the current revisions once on resume.
- Reloads, resumes, forks, and restarts with `--continue` or `--session`
  restore the frozen section and its diff baseline from the newest
  `remember-frozen` custom entry on the active session branch after the latest
  compaction. The entry is appended once when a session first freezes real
  content (up to 512 KiB; a larger snapshot stays in memory only), is never
  rewritten by writes or reminders, and is not written or restored with
  `REMEMBER_AUTO_INJECT=0`. Missing (for example from 0.5.2 or earlier), corrupt,
  oversized, recorded for another working directory, older than a compaction,
  or mismatched against Pi's projected section entries fall back to a fresh
  freeze; tail reminders are not persisted, so a change already announced in
  the tail is announced again after resume. The frozen snapshot text and diff
  state, including facts and note titles, are stored in the session JSONL file;
  keep session files private.
- `memory_write` reports up to three similar existing facts in the same scope
  with their IDs and lines, plus a hint to revise one with `memory_update` or
  record a replacement with `supersedes`; saving is never blocked. The existing
  cross-scope similar warning stays separate. Similarity is Unicode-aware
  (Cyrillic/CJK included) with a 60% token-containment threshold and at least
  two shared tokens, rejecting single-token and generic 50% overlap false
  positives; notes and exact duplicates are excluded.
- `memory_write` and `memory_update` accept an optional `supersedes` array of
  fact IDs. Links are additive `supersedes <id>` metadata tokens beside `pin`,
  validated to existing facts in the same scope (notes, self, missing and
  cross-scope targets are refused, and notes never carry links). `memory_read`
  by ID marks `Supersedes` / `Superseded by`, `memory_status` counts superseded
  facts, metadata-only updates are recoverable, and forgetting an old fact by
  ID keeps its replacement. Snapshots add no extra link marker (the raw
  metadata comment still shows `supersedes <id>`); search adds no marker. Known
  limit: metadata-only link changes are not reported by the delta reminder.
- `memory_update` accepts `find` and `replace` as an alternative to `content`
  for facts. The edit is literal, must match exactly once, refuses notes and
  newlines in `find` or `replace`, counts the 300-grapheme limit on the raw
  stored line, preserves unrelated bytes and identity/timestamp/`pin`, and
  restores the earlier line with `memory_restore`. The same schema and messages
  are shared by the Pi, OpenCode and DSH adapters.
- `memory_write` and fact `memory_update` reject an over-limit fact with the
  character count, the overage, a trimmed draft cut at the last word boundary
  (or grapheme boundary) and a pointer to `memory_store` for multi-line text.
  The 300-character limit is counted in grapheme clusters, so combining marks,
  ZWJ emoji sequences and flags are never split.
- Core API `renderSnapshot()`, `fitWholeEntries()`, `sectionUsage()` and
  `DEFAULT_SNAPSHOT_BUDGETS` provide a pure structured whole-entry snapshot
  renderer with independent character and entry budgets for facts, note
  descriptions and nested banks. Fact lines, metadata comments and note
  catalogue lines stay whole, omitted entries are counted on one omission line,
  and usage plus the snapshot state are returned from the same input read.
- Core API `forgetMemo(store, id, queue?)` removes one fact or note by its exact
  eight-hex metadata ID, never by a text or metadata substring. It keeps
  neighboring facts and stale `supersedes` links byte-identical, validates note
  paths and note index IDs, uses the store lock and the existing
  `kind: "forget"` recovery record with one revision bump, and restores retained
  notes correctly across crash windows. Pi's `memory_forget` tool keeps its
  existing text/description/path/metadata matching.

### Fixed

- Nested-bank paths work from repository subdirectories. Each nested bank is
  listed with its relative label and advertised absolute canonical root, Pi's
  just-in-time nested reminder resolves relative tool paths against the session
  workspace and uses that absolute root, and reading a bank by its advertised
  absolute root or a relative root acknowledges and retires the notice. Under
  `repo-shared`, discovery skips linked worktrees mapped to the main repository
  while keeping separate nested repositories and non-Git banks.

### Changed

- Requires `@seangle/remember-core@^0.4.0` and
  `@seangle/remember-migrators@^0.2.3`. The new core brings shared project-root
  resolution, the structured whole-entry snapshot renderer, cross-process
  locking and revisions, stale-snapshot hints, and exact-ID `forgetMemo`; the
  migrators update only their core dependency range.
- Cross-process coordination relies on local filesystem atomic `mkdir`/rename
  and metadata visibility. NFS or another network filesystem without those
  guarantees, unsynchronized clocks, and external editors that rewrite store
  files directly bypass the lock; store locks are not recursive. `memory_init`
  and `memory_migrate` do not take the store lock, so do not run them
  concurrently with other writers.

## 0.5.2

### Fixed

- An empty `memory_write` and a `memory_forget` that matches no entry no longer
  create the project store, its marker, or its recovery directory. Root and
  marker validation still runs first, so an unsafe workspace root stays an
  error.

### Changed

- Requires `@seangle/remember-core@^0.3.3` and
  `@seangle/remember-migrators@^0.2.2`. The new core brings store-version
  guards, tolerance for malformed notes, and pin/unpin delta reporting; the new
  migrators handle duplicate memo IDs during migration.

## 0.5.1

### Fixed

- The change reminder no longer rewrites the head of the request. Pi replays the
  current prompt sections and tool declarations into one leading system message
  whenever a `context` handler changes the conversation, so the first reminder of
  a session moved the head to index 0 ahead of an earlier `!` execution: the
  whole prompt cache was lost (69,248 → 0 cached tokens in the reported session)
  and OpenAI Responses dropped every replayed reasoning item as
  `prefix_mismatch`. The block now goes out through `context_with_system`, whose
  transcript is sent as returned, so the head keeps its bytes and only the tail
  grows. See issue #2.
- A delivered change is reported once. Pi re-renders the delta from the frozen
  head on every request, so a write kept announcing itself — including the
  `~ global memory changed; read it with memory_read(...)` line, which no read
  could clear and which made an agent re-read the same memory for the rest of the
  session. The baseline now advances past the block a request has carried
  (`SnapshotLedger.advance`, `@seangle/remember-core@^0.3.2`), so a change is
  announced when it happens; a block that never reached a request is rendered
  again.

### Added

- `SnapshotLedger.advance(session, state, options)`: move a session's baseline to
  a state the host has already appended, keeping the frozen snapshot text.

### Changed

- Requires `@earendil-works/pi-coding-agent@>=0.87.0`, the first release with
  `context_with_system`. An older host accepts a handler for an event it never
  fires, so the registration alone is not enough to notice.

## 0.5.0

### Changed

- The tool descriptions, their parameter notes and the system-prompt guidelines
  are shared with the other adapters (`@seangle/remember-core` `text.ts`) and
  shortened: about 1,080 fewer input tokens per request, a 35% cut of the memory
  tool pack, with no lost capability.
- The guidelines now say when to write, instead of only when not to. The pack's
  only write rule used to be "use memory_write sparingly … when in doubt, do not
  write"; it is replaced by a trigger (a corrected assumption, a convention, a
  working command, a decision with its reason, a quirk that cost a detour) and a
  quality bar that keeps repository statements and session state out.
- The `## Nested workspace memory` header states the trigger and the exact call.
  Pi also announces a child bank just in time: a tool call that touches a path
  inside one appends a single `<system_reminder>` naming the bank, once per
  session, and the notice disappears after `memory_read({root})` reads it.
- A workspace with no store gets a one-paragraph cue in the `remember` section,
  naming `memory_write` and `memory_store`. An unreadable store never gets it.

### Added

- `REMEMBER_AUTO_INIT` (default `1`): the first write creates the local store, so
  a tentative write no longer fails in a workspace that was never initialized.
  Set it to `0` to require `memory_init` again.

### Fixed

- Reading memory no longer fails in an uninitialized workspace. A default
  `memory_read` or `memory_search` used to return "Local memory is not
  initialized" — hiding global memory and every earlier fact — while another
  guideline said not to initialize merely to make a search succeed.
- `memory_status` says "the first write creates it" instead of pointing at
  `memory_init` when auto-initialization is on.

## 0.4.0

### Changed

- The `remember` section is written once per session and held byte-identical. A
  later change is a `<system_reminder>` context message at the end of the request
  instead of a new system prompt, so the provider's prefix cache survives every
  memory write. A new session, a compaction, or a workspace change takes a fresh
  baseline; more than 12 simultaneous changes render as one line asking for a
  read of the store.
- The migration notice rides with that reminder, so it no longer changes the
  section when it appears or disappears.
- Child workspaces with a bank of their own are listed under
  `## Nested workspace memory` (path and counts only). The discovery walk is
  depth-limited, cached for 30 s, and never runs a subprocess or a synchronous
  filesystem call.
- `memory_status` reports the nested banks and the directories scanned.
- Requires `@seangle/remember-core@^0.2.0` and
  `@seangle/remember-migrators@^0.2.0`.

### Added

- `REMEMBER_NESTED`, `REMEMBER_NESTED_DEPTH`, `REMEMBER_INJECT_CHARS_NESTED`,
  and `REMEMBER_DELTA_CHARS`.

## 0.3.1

### Fixed

- Automatically create `recovery/.gitignore` with `*` before writing recovery
  artifacts, keeping their contents out of version control by default.
- Preserve existing recovery ignore rules and reject unsafe symlinked paths.
- Require `@seangle/remember-core@^0.1.1` and
  `@seangle/remember-migrators@^0.1.1` so new installs receive the fix.

## 0.3.0

Breaking replacement of the standalone 0.2.0 implementation, now maintained in
[Esensats/agents-remember](https://github.com/Esensats/agents-remember).
The npm name and install command are unchanged.

### Changed

- Shared host-independent `@seangle/remember-core@0.1.0` and explicit
  `@seangle/remember-migrators@0.1.0` dependencies.
- Workspace memory defaults to `.agents/memory`, shared with compatible adapters,
  instead of `.pi/memory`. Global memory remains Pi-owned.
- Published plain ESM JavaScript instead of runtime TypeScript.
- Snapshot rebuilt before each run in Pi's named `remember` prompt section;
  unchanged bytes remain stable and external changes appear on the next run.
- Environment configuration uses `REMEMBER_*`. In particular,
  `PI_REMEMBER_DIR` becomes `REMEMBER_GLOBAL_DIR`.
- New timestamps use minute-precision UTC; existing valid timestamps are retained.

### Migration

- New `memory_migrate` tool and `/memory migrate` command.
- Migration is explicit, supports recognized legacy version-1 stores, preserves
  current fact/note IDs and paths, and reports skipped invalid/duplicate content.
- Local migration leaves the legacy source intact and refuses existing targets.
- Global legacy stores require explicit in-place migration with source and target
  set to the global directory.
- Old recovery history and migration artifacts are not converted. They remain
  at the source; in-place adoption leaves old files present but does not promise
  compatibility. Back up stores and stop all writers before migrating.
- Populated unmarked stores are refused, not silently adopted. Upgrade pre-v1
  formats with the legacy 0.2.0 implementation first.

### Removed

- Opt-in automatic exit-summary model calls and `PI_REMEMBER_EXIT_SUMMARY*`
  configuration. `/memory update` remains available for explicit review.

See [README.md](README.md) for upgrade instructions and concurrency limits.

## 0.2.0 and earlier

Standalone implementation and historical changes:
[Esensats/pi-remember](https://github.com/Esensats/pi-remember).
