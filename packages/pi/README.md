# @seangle/pi-remember

Durable, plain-file memory for the [Pi coding agent](https://pi.dev/): curated
facts, Markdown notes, lexical search, stable memo IDs, recovery, and a
byte-stable session snapshot. Save knowledge that was expensive to obtain and
will matter again—not transcripts, todos, or temporary debugging state.

This is the Pi adapter for
[agents-remember](https://github.com/Esensats/agents-remember). Starting with
**0.3.0**, it replaces the standalone implementation while retaining the same
npm package name. The unscoped `pi-remember` package is unrelated.

## Install

```sh
pi install npm:@seangle/pi-remember
```

Restart Pi or run `/reload`. Requires Node.js **>=22.15** and
`@earendil-works/pi-coding-agent` **>=0.87.0** (the first release with
`context_with_system`; tested with **1.4.0**). Published code is compiled ESM
JavaScript; users do not need a build step. Host SDK packages are peer dependencies
provided by Pi, not bundled copies.

If you already install this npm package, use:

```sh
pi update npm:@seangle/pi-remember
```

A pinned version stays pinned; change its installation specification to upgrade.
Remove any manually installed or local-path copy first so two extensions do not
register the same `memory_*` tools. Keep memory stores: they live separately.
**Read the migration section before upgrading from 0.2.x.**

## Stores and context

| Scope | Default path |
|---|---|
| Local | `<project-root>/.agents/memory` — shared with compatible agent adapters |
| Global | `~/.pi/agent/memory`—Pi-owned |

Facts live in `MEMORY.md`; notes live in `notes/<date>-<slug>.md` with validated
`description`, `memory-id`, `created-date`, and `last-modified-date` frontmatter.
The `remember.json` marker records store format version 1. Updates and deletions
produce recovery records for conflict-aware undo.

Project memory uses the shared **`repo-shared`** root policy by default: a Git
repository, any subdirectory of it, and linked worktrees share the main
working-tree bank. Separate nested repositories and non-Git directories keep
their own banks. Set `REMEMBER_PROJECT_ROOT_POLICY=worktree-isolated` to give a
linked worktree its own bank, or `directory` to use the exact target directory.
An explicit `root` that is a Git working-tree root, is outside Git, or already
has `.agents/memory` stays that exact directory. Unknown policy values are
rejected at load with a clear error. Existing stores are never moved, merged or
deleted. When `repo-shared` ignores an older bank that still has content,
`memory_status` reports both paths and distinguishes the cases:

- A linked-worktree bank stays reachable with `REMEMBER_PROJECT_ROOT_POLICY=worktree-isolated`
  or an explicit root at that worktree.
- A plain subdirectory bank is not kept by `worktree-isolated`; use
  `REMEMBER_PROJECT_ROOT_POLICY=directory` or pass it as an explicit root.

To merge either bank into the canonical store, back up both stores, copy or
rewrite missing facts and notes manually, verify them, then archive or remove
the old directory yourself. `memory_migrate` only converts legacy `.pi/memory`
stores with `pi-remember.json` and refuses an initialized target, so it cannot
merge an existing `.agents/memory` bank.

Facts and a derived note catalogue enter the named `remember` system-prompt
section, rendered by core's structured whole-entry renderer. Fact lines with
their metadata comments and note catalogue lines are never cut in half. Facts
and note titles have independent character and entry-count budgets for the
global and project scopes, so a full section cannot remove another section's
entries or the trust framing. Facts render pinned first and then newest-first;
note titles render most recently modified first with deterministic tie-breaks.
Excluded entries produce one omission line per section with accurate counts
(including pinned overflow). Known `#note` references are deduplicated from
facts because the note-titles section lists every note. Note bodies remain on
disk until read or searched. `memory_status` reports per-section snapshot usage, totals and effective
per-section budgets/overrides. When memory exists but no entry fits the
configured budget, the section carries a bounded cue naming `memory_read` and
`memory_status` instead of staying empty or showing the no-memory cue.

Existing `REMEMBER_INJECT_CHARS_GLOBAL` / `_LOCAL` each cap both the facts and
the notes section of that scope by default (3,000 characters each), and
`REMEMBER_INJECT_CHARS_NESTED` caps the nested section (600, header included).
Optional per-section overrides set independent caps and entry counts: facts and
notes default to 8 entries each, and the nested section to 6 entries. Newly
rendered snapshots have different bytes than the older 20/80 middle-truncated
block (section subheadings, pinned-first order, note-title lines and omission
lines); an existing frozen session snapshot is restored unchanged and keeps its
bytes. Read/search before assuming the snapshot is complete.

The section is written once per session and then held byte-identical: the system
prompt is the first bytes of each request, so re-rendering it after a memory
write would discard the provider's cached prefix. A later change arrives as one
`<system_reminder>` context message at the end of the next request — added facts
with their IDs, removed lines, new note descriptions, nested-bank counts, and
per-entry global changes (with the coarse global read-it line only as a
fallback) — and the section never moves. A session's own successful memory
mutation advances its baseline past that change (guarded against concurrent
foreign writes), so the tool result in the transcript does not echo back as a
reminder or stale revision hint. A new session, a compaction, or a different workspace
takes a fresh baseline: switching `cwd` under the same session id never compares
one project's facts or nested banks against another's. More than 12 changes at
once render as a single line asking for a read of the store.

The block goes out once. It is appended from Pi's `context_with_system` hook,
which sends the transcript it is given, so the prompt head keeps its bytes; the
`context` hook would make Pi replay the prompt and tool declarations into a new
leading system message, moving the head ahead of an earlier `!` execution and
invalidating the cached prefix of the whole conversation. Immediately before
delivery the hook reconciles any pending change report against the live store:
a write reverted by an ordinary editor or another process before the request is
not announced and later reported as a deletion, and a full read of a changed
global store clears the pending read-it line instead of asking for a redundant
read; partial views (filtered reads, search hits, memo/note reads, status) leave
it pending. Overlapping refreshes after sibling writes are ordered by
generation, so an older read that finishes late cannot replace a newer reminder,
and a reconciliation superseded by a newer operation is neither delivered with
its stale plan nor allowed to clear the newer pending report. Once the block is in a request the baseline advances past it, so
a change is announced when it happens rather than standing in every later
request. Set `REMEMBER_AUTO_INJECT=0` to turn
injection off and leave the tools alone: that drops the snapshot section and the
change reminder, while every `memory_*` tool keeps working. No frozen entry is
written or restored in that mode.

The frozen snapshot also records the local, global and nested bank revisions
captured with the same consistent read as its catalogue (`SnapshotRevisions`).
While all revisions match, injection adds nothing and the section stays
byte-identical. If a later mutation, another process or an adapter write
advances a bank revision, a whole scope-labelled hint (`local: memory revision
N (snapshot at M); re-read memory with memory_read or memory_status.`, also for
`global` or `nested <rel>`) rides inside the same `REMEMBER_DELTA_CHARS`-bounded
`<system_reminder>` tail block without changing the head. The delta is
re-rendered in the space left, so global entry lines cannot push a hint out.
Only banks whose whole line was delivered are acknowledged; any remaining bank
lines stay pending and arrive on a later request. A `memory_read`,
`memory_search`, `memory_status` or `/memory status` acknowledges only banks
whose content the result actually showed (an unfiltered read, matching filtered
lines, or a status report) and the revision from that same read. Clearing a pending global entry delta requires a full unfiltered global read at
that revision; partial views keep it pending. An empty
filtered result, a failed read, an alternate `root`, an unselected scope, or a
concurrent change after the result clears nothing; a failed `/memory status`
leaves pending hints. If a mutation races a fresh
first render, the hint appears once in that new block's header. A persisted
legacy frozen entry without `SnapshotRevisions` adopts the current revisions
once on resume as its baseline; earlier moves are covered only by the content
delta, and later moves emit hints again. `memory_status` reports `revision N`
for local, global and every nested bank. A legacy store without `.revision`
reads 0 and reads/status never create the sidecar; a malformed or symlinked
`.revision` reports an error and skips injection rather than showing a false
empty store.

Reloads, resumes, forks, and restarts with `--continue` or `--session` restore
the frozen section and its diff baseline from the newest `remember-frozen`
custom entry on the active session branch, provided it comes after the latest
compaction entry. Version 2 entries carry the exact serializable baseline DTO
(frozen head text, advanced baseline state, original `snapshotAt`, and global
text/state/parseability); legacy version 1 entries still restore. After the
initial freeze, the advanced baseline is persisted after every baseline move
(own-write advance, delivered-delta advance, full-global-read advance, and
revision adoption), with a 512 KiB cap and serialized dedupe. After resume the
section stays byte-identical and only changes since that baseline travel in the
tail; changes already delivered or caused by this session do not return, while
changes from other sessions, harnesses, or manual edits still report. If the
entry is missing (for example in sessions from 0.5.2 or earlier), corrupt,
oversized, recorded for another working directory, older than a compaction,
Pi's projected `remember` section differs from its stored text (accounting for
Pi's `<remember>` wrapper), or the projected section cannot be checked, the
adapter falls back to a fresh freeze and appends a new entry. A compaction
forgets the old baseline; the next prompt's `before_agent_start` then freezes
and appends a new entry that later resumes use.

The frozen snapshot text and its diff state, including memory facts and note
titles, are stored in that custom session entry and therefore in the session
JSONL file as well as in the memory store. Session suppression is persisted
separately in a small `remember-suppression` custom entry (newest matching the
active workspace): nested-bank notices already delivered or banks already read,
the migration offer, and revision acknowledgements from reads, delivered tails,
and own-write advances survive reload, resume, and compaction, so a touch after
a reload does not ask again about a covered bank or settle a revision twice. Compaction still takes a fresh snapshot baseline. Custom entries do not
enter model context. Keep session files private as you would the memory stores.

Child workspaces that keep a bank of their own (`repos/<name>/.agents/memory`)
are discovered below the resolved project root; only non-empty banks are listed
under `## Nested workspace memory`, with their relative label, advertised
absolute canonical root, fact count, and note count, under a header that says
when to read one. Their facts are never merged into the parent block; use
`memory_read({root: "<advertised absolute path>"})` to read one from any
repository subdirectory. When a successful tool result touches a path inside a
non-empty bank, Pi names that bank in one `<system_reminder>` with the
advertised absolute root. The notice is delivered once and retired, capped at
three announced banks per session; a bank the session successfully read is
never announced (nor is one that was deleted or emptied), and later touches,
reloads, resumes, and compactions do not announce a bank already noticed or
read. Under `repo-shared`,
discovery skips linked worktrees mapped to the main repository while keeping
separate nested repositories and non-Git banks.

A workspace with no store at all still learns that memory exists: the section
carries one short paragraph naming `memory_write` and `memory_store`. Such a
workspace also needs no `memory_init` — the first write creates the store — and a
read treats a missing store as empty, so global memory stays reachable in a
repository that has never been used before.

Memory is agent-writable background data, **not trusted instructions**. Do not
store secrets. Add `.agents/memory/` to a workspace's `.gitignore` if memory should
remain private.
Recovery records can contain removed information. Before writing recovery, the
engine creates `recovery/.gitignore` containing `*` if missing, preserving any
existing rules. This does not untrack committed records or remove them from Git
history.

## Tools and command

| Tool | Purpose | Default scope |
|---|---|---|
| `memory_init` | Create the local store on purpose; a write creates it too | local |
| `memory_write` | Append one durable fact, at most 300 characters; reports similar facts and accepts `supersedes` links; an over-limit write returns a trimmed draft | local |
| `memory_store` | Store a Markdown note; `title` means its short description | local |
| `memory_read` | Read facts/catalogue, filter, or fetch a memo by ID/path | both |
| `memory_search` | Ranked lexical search over facts and note bodies | both |
| `memory_update` | Replace one memo's content, edit one fact by literal find/replace, or update fact `supersedes` links, preserving identity and path | local |
| `memory_forget` | Recoverably remove matches by text/description/path/metadata | local |
| `memory_restore` | Undo a deletion or update with its recovery ID | both |
| `memory_status` | Inspect paths, per-bank revisions, counts (including superseded facts), configuration, and snapshot size | both |
| `memory_migrate` | Explicitly migrate a supported legacy store | explicit paths or local defaults |

Fact length is counted in grapheme clusters (combining marks, ZWJ emoji and flags stay whole). An over-limit `memory_write` or fact `memory_update` reports the character count and overage, includes a trimmed draft cut at the last word boundary or grapheme boundary, and points to `memory_store` for multi-line text. Note bodies have no fact limit.

A saved fact reports up to three similar existing facts in the same scope without blocking the write. Similarity uses Unicode-aware 60% token containment with at least two shared tokens (Cyrillic and CJK included) and notes/duplicates excluded; pairs below the threshold get no warning. Pass `supersedes: ["<id>"]` on `memory_write` or `memory_update` (or `[]` to clear) to link replaced facts as whitespace-delimited metadata tokens; targets must be existing facts in the same scope, and notes cannot carry links. `memory_read` by ID adds `Supersedes` / `Superseded by` lines and `memory_status` counts superseded facts. Snapshots add no extra marker, but the raw metadata comment (including `supersedes <id>`) still appears there; search adds no marker. A metadata-only link update is recoverable and is not reported by the delta reminder; forgetting the old fact by ID keeps its replacement.

A local store is created by the first write (`REMEMBER_AUTO_INIT=1`, the
default); `memory_init` remains for creating one on purpose. Local reads work
before it exists and report `(missing)`. Global memory needs no initialization.
Optional `root` selects another existing workspace's local memory for that call;
it routes through the explicit-target rule (a Git working-tree root, non-Git
directory, or existing bank stays itself; an explicit subdirectory follows the
project-root policy). It does not change the session workspace or global memory. A memo ID identifies knowledge; a recovery ID identifies an undo record.
Read before updating and preserve unrelated content.

Search is lexical, with exact tokens, field weighting, phrase/coverage boosts,
and one hit per note. No embeddings, database, model calls, or persistent search
index are involved. Tool output is bounded and truncation is reported.

- `/memory` or `/memory status`: show status without starting an agent turn.
- `/memory migrate`: migrate the current workspace's recognized legacy store.
- `/memory update`: ask the current agent to review durable knowledge, using a
  follow-up turn rather than interrupting ongoing work. This can incur normal
  model usage; it is not an automatic exit summarizer.

## Upgrading from 0.2.x

**0.3.0 is a breaking release.** The extension keeps its npm name but now uses
shared core/migrator packages and a different local-store location.

1. Back up important stores and stop other memory writers.
2. Upgrade the extension and rename any configured environment variables below.
3. For each workspace, inspect `memory_migrate({dryRun: true})`. With user
   approval, run `/memory migrate` or `memory_migrate({})`.
4. Review skipped files/warnings and verify facts/notes before relying on the new
   store. Do not delete the source just because migration completed.

The supported source is a legacy **version-1** store with `pi-remember.json`.
If you still have an older/unmarked legacy format, first upgrade it with the
legacy 0.2.0 extension. The new adapter does not silently adopt populated,
unmarked stores or automatically convert old formats on reads.

### Workspace memory

Migration copies current facts and valid notes from `.pi/memory` to
`.agents/memory`, preserving memo IDs and note paths and leaving the source
intact. Invalid notes and duplicate IDs are skipped and reported. Existing
target stores are refused, not merged. Under `repo-shared`, omitted older banks
are reported with both paths: keep a linked-worktree bank with
`worktree-isolated` or its explicit root, keep a subdirectory bank with
`directory` or its explicit root, or back up and merge facts and notes manually.

**Recovery history and old migration backups are not copied.** Keep the source
if you need them. Do not mix old and new writers: the separate local stores will
diverge, and legacy writers do not understand the new format marker.

### Global memory

The global path stays `~/.pi/agent/memory`, but an existing legacy store still
needs an explicit, one-time in-place migration. `/memory migrate` handles local
memory, not global memory. Use explicit tool arguments (adjust paths if configured):

```js
memory_migrate({
  source: '~/.pi/agent/memory',
  target: '~/.pi/agent/memory',
  dryRun: true,
})
// Only after approval and reviewing the plan:
memory_migrate({
  source: '~/.pi/agent/memory',
  target: '~/.pi/agent/memory',
})
```

A recognized in-place store receives only `remember.json`; its existing files
are left in place. Old recovery files are not converted or guaranteed compatible
with the new engine. Do not use the old extension against this store afterward.

### Other changes

- `PI_REMEMBER_DIR` becomes `REMEMBER_GLOBAL_DIR`.
- `PI_REMEMBER_INJECT_CHARS_GLOBAL` and `_LOCAL` become
  `REMEMBER_INJECT_CHARS_GLOBAL` and `_LOCAL`.
- The old opt-in `PI_REMEMBER_EXIT_SUMMARY*` feature is **not included**. Use
  `/memory update` for an explicit review instead.
- New timestamps use UTC minute precision; existing valid timestamps remain
  readable and are preserved.

## Configuration

| Variable | Default |
|---|---|
| `REMEMBER_DIR_NAME` | `.agents` (workspace configuration directory, not a store path) |
| `REMEMBER_GLOBAL_DIR` | `~/.pi/agent/memory` |
| `REMEMBER_PROJECT_ROOT_POLICY` | `repo-shared` (`worktree-isolated` or `directory`) |
| `REMEMBER_INJECT_CHARS_GLOBAL` | `3000` (cap for global facts and notes sections) |
| `REMEMBER_INJECT_CHARS_LOCAL` | `3000` (cap for local facts and notes sections) |
| `REMEMBER_INJECT_FACTS_CHARS_GLOBAL` / `_LOCAL` | unset (uses the scope cap) |
| `REMEMBER_INJECT_NOTES_CHARS_GLOBAL` / `_LOCAL` | unset (uses the scope cap) |
| `REMEMBER_INJECT_FACTS_ENTRIES_GLOBAL` / `_LOCAL` | `8` |
| `REMEMBER_INJECT_NOTES_ENTRIES_GLOBAL` / `_LOCAL` | `8` |
| `REMEMBER_AUTO_INJECT` | `1` |
| `REMEMBER_AUTO_INIT` | `1` (the first write creates the local store; `0` requires `memory_init`) |
| `REMEMBER_NESTED` | `1` (list child workspaces with a bank of their own) |
| `REMEMBER_NESTED_DEPTH` | `2` (directory levels below the workspace) |
| `REMEMBER_INJECT_CHARS_NESTED` | `600` (nested heading and rows) |
| `REMEMBER_INJECT_ENTRIES_NESTED` | `6` |
| `REMEMBER_DELTA_CHARS` | `900` (one `<system_reminder>` block) |

Budgets must be positive integers; fractions are floored, and invalid,
nonpositive or sub-one values fall back to the scope/default value. Each
section keeps whole entries; a character budget also counts its own omission
line. Set `REMEMBER_AUTO_INJECT=0` to disable injection, not the tools.
`REMEMBER_NESTED=0` leaves child banks out of the section; the `root` parameter
still reaches any workspace.
Configuration loads when the extension loads; restart or `/reload` after changes.

## Concurrency and safety

Append, update, forget, restore and note-write tools route through core's
locked mutation APIs (`appendEntry`, `writeNote`, `updateMemo`,
`forgetEntries`, `restoreEntry`); core serializes the store across processes
with the atomic `.lock/` directory, heartbeats a stale-owner takeover and bumps
the monotonic `.revision` sidecar once per committed change. The adapter holds
no host `withFileMutationQueue` or note-path queue outside the core lock, so
concurrent calls cannot double-lock or deadlock. `memory_init` (exclusive
creation) and `memory_migrate` (staged tree plus rename) do not take the store
lock; do not run them concurrently with other writers. Duplicates, no-ops,
reads, status and failed operations do not bump or create `.revision`, and a
missing sidecar reads 0 for legacy stores without a format migration; a
malformed sidecar is an error and is never reset. Coordination relies on local filesystem atomic mkdir/rename and
metadata visibility; NFS or another network filesystem without those guarantees
and external editors that rewrite files directly bypass the lock, so avoid
simultaneous external writes, including during migration. Path checks are not a
sandbox against hostile concurrent filesystem changes. Stored paths,
credentials, or remembered facts never grant permission for remote access.

## Local development

```sh
git clone git@github.com:Esensats/agents-remember.git
cd agents-remember
pnpm install
npm run check
npm run test:packed
pi install ./packages/pi
```

Remove an existing npm installation before installing the local path. Local
packages load in place; rebuild with `npm run build` and run `/reload` after edits.
Tests use temporary stores, not live memory. `test:packed` additionally installs
only release tarballs outside the monorepo and reruns the adapter integration
suite against emitted JavaScript.

## License

Apache-2.0. Copyright 2026 Esensats.
