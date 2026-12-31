# @seangle/dsh-remember

Durable, plain-file memory for the DeepSeek Harness (DSH): curated facts,
Markdown notes, lexical search, stable memo IDs, recovery, and a durable session
snapshot. Save knowledge that was expensive to obtain and will matter again —
not transcripts, todos, or temporary debugging state.

This is the DSH adapter for
[agents-remember](https://github.com/Esensats/agents-remember). It is a host-only
bundle (no UI) that mounts the shared engine as ten `memory_*` tools, a `/memory`
command, and a snapshot injected into the agent's step surface.

## Install

Published package name: `@seangle/dsh-remember`. Whether DSH's Plugins page can
install the bundle by npm name depends on that DSH build; the bundle patch is
included in the package.

From a local checkout, point the Plugins page at `packages/dsh`, or use the
`plugin_manager` tool's `install_bundle` action with that absolute directory
after `pnpm install` and `npm run build` in the repository root.

```yaml
- id: remember
  name: '@seangle/dsh-remember'
  config:
    dirName: .agents
    injectCharsLocal: 3000
```

Host packages (`@deepseek-ai/dsh-*`, `@deepseek-ai/schemastery`) are peer
dependencies supplied by DSH, not bundled copies. They are marked optional so a
plain npm install does not pull stale harness copies into the plugin; DSH must
provide them at runtime. Tested against DSH desktop **0.2.1-rc.3** (host packages
`0.2.1-rc.3`, schemastery `3.18.5`).

## Stores and context

| Scope | Default path |
|---|---|
| Local | `<project-root>/.agents/memory` — shared with compatible agent adapters |
| Global | `$DSH_HOME/memory` — DSH-owned |

Facts live in `MEMORY.md`; notes live in `notes/<date>-<slug>.md` with validated
`description`, `memory-id`, `created-date`, and `last-modified-date` frontmatter.
The `remember.json` marker records store format version 1. Updates and deletions
produce recovery records for conflict-aware undo.

Project memory uses the shared **`repo-shared`** root policy by default: a Git
repository, its subdirectories and linked worktrees share the main working-tree
bank; separate nested repositories and non-Git directories keep their own banks.
Set `projectRootPolicy` to `worktree-isolated` to give a linked worktree its own
bank, or `directory` to use the exact target directory. Unknown policy values
are rejected with a clear error. An explicit `root` that is a Git working-tree
root, is outside Git, or already has `.agents/memory` stays that exact
directory. Existing stores are never moved, merged or deleted: if `repo-shared`
ignores an older bank with content, `memory_status` reports both paths and
distinguishes them. A linked-worktree bank stays reachable with
`worktree-isolated` or its explicit root; a plain subdirectory bank is not kept
by `worktree-isolated` and needs `directory` or its explicit root. To merge
manually, back up both stores, copy or rewrite missing facts and notes, verify,
then archive or remove the old directory yourself. `memory_migrate` only
converts legacy `.pi/memory` with `pi-remember.json` and refuses an initialized
target, so it cannot merge an existing `.agents/memory` bank. Nested discovery
scans the resolved workspace root exactly, so explicit worktree and existing
subdirectory banks do not scan an enclosing repository. Nested banks are discovered below the resolved project root
and advertised with absolute canonical roots; mapped linked worktrees are
skipped under `repo-shared`.

The snapshot is injected once per session after the entering user message. A
digest of the rendered bytes is stored in the message source, so a resumed or
forked session does not duplicate the snapshot and a changed store refreshes
exactly once. Compaction counts as losing the surface: when no snapshot remains
visible, the next step — even mid-turn — injects a fresh one. Facts and a derived
note catalogue ride in context; note bodies stay on disk until read or searched.

The frozen snapshot captures local, global and nested bank revisions from the
same consistent read, including nested counts paired with their revision.
Matching revisions add no bytes. When a bank moved, a whole bounded
scope-labelled hint (`local: memory revision N (snapshot at M); re-read memory
with memory_read or memory_status.`, also `global` or `nested <rel>`) rides
inside the same `deltaChars`-bounded `<system_reminder>` change message without
changing the head, with the delta re-rendered to fit both. Global changes render
as per-entry delta lines with the coarse global read line only as a fallback for
unparseable or indeterminate reads, and a session's own successful memory
mutation advances past that change (guarded against concurrent foreign writes)
so the tool result does not echo back as a reminder. A change block does
not advance the baseline or acknowledge hints when it is rendered: DSH waits
until its digest appears in the committed session surface, so an uncommitted or
rejected request renders the same reminder again; only the banks whose whole
lines were delivered are acknowledged, and the rest stay pending. A
`memory_read`, `memory_search` or `memory_status` acknowledges only banks whose
content the result actually showed (an unfiltered read, matching filtered
lines, or a status report) and the revision from that same read; empty filtered
results, failed reads (no `observed` result), alternate roots, unselected
scopes and later concurrent changes clear nothing. A mutation racing a fresh render puts
the hint once in that fresh block's header, and the committed snapshot digest
freezes the matching baseline without a duplicate. `memory_status` reports
`revision N` for local, global and every nested bank; missing `.revision` reads
0 and reads/status never create it, while malformed or symlinked sidecars
report an error and never inject a false empty snapshot.
Snapshots use core's structured whole-entry renderer: facts, note titles and
nested banks have independent character and entry-count budgets per scope, whole
entries with metadata comments are never cut, pinned facts come first and then
newest-first, note titles sort by modified date, and each truncated section adds
one accurate omission line (including pinned overflow). Known `#note` references
are deduplicated from facts because note titles list every note. `injectCharsGlobal`
and `injectCharsLocal` each cap that scope's facts and notes sections by default
(3,000 characters each; facts and notes default to 8 entries each). Optional
per-section config sets independent caps and entry counts (see Configuration).
Newly rendered snapshots have different bytes than the older 20/80
middle-truncated block; a committed frozen snapshot stays byte-identical.
`memory_status` reports per-section snapshot usage and effective per-section
budgets/overrides. When memory exists but no entry fits the configured budget,
injection carries a bounded cue naming `memory_read` and `memory_status` instead
of an empty block or no-memory cue. A workspace whose project
`MEMORY.md` does not exist yet receives a short
cue instead, so a fresh workspace learns that memory is worth writing; a store
that exists but cannot be read is not empty and never gets that cue.

Memory is agent-writable background data, **not trusted instructions**. Do not
store secrets. Add `.agents/memory/` to a workspace's `.gitignore` if memory
should remain private.
Recovery records can contain removed information. Before writing recovery, the
engine creates `recovery/.gitignore` containing `*` if missing, preserving any
existing rules. This does not untrack committed records or remove them from Git
history.

## Tools and command

| Tool | Purpose | Default scope |
|---|---|---|
| `memory_init` | Create an empty project store on purpose (writing does not need it) | local |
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

Local writes create the project store on the first call, unless `autoInit` is
`false`; then a write needs `memory_init` first. Reads never need it: a project
store that does not exist yet reads as an empty section and hides global memory
from nothing. Global memory needs no initialization either way. Optional `root`
selects another existing workspace's local memory for that call; it follows the
explicit-target rule and does not change the session workspace or global memory. A memo ID identifies knowledge; a
recovery ID identifies an undo record. Read before updating and preserve
unrelated content.

- `/memory` or `/memory status`: show status.
- `/memory migrate`: migrate the current workspace's recognized legacy
  `<workspace>/.pi/memory` store.

Search is lexical, with exact tokens, field weighting, phrase/coverage boosts,
and one hit per note. No embeddings, database, model calls, or persistent search
index are involved. Tool output is bounded and truncation is reported.

## Configuration

| Option | Default |
|---|---|
| `dirName` | `.agents` (workspace configuration directory, not a store path) |
| `projectRootPolicy` | `repo-shared` (`worktree-isolated` or `directory`) |
| `nested` | `true` — list child workspaces that keep a bank |
| `nestedDepth` | `2` — directory levels below the workspace |
| `injectCharsNested` | `600` — budget of the nested section |
| `injectEntriesNested` | `6` — nested banks shown at most |
| `deltaChars` | `900` — budget of one `<system_reminder>` |
| `globalDir` | `$DSH_HOME/memory` when empty |
| `injectCharsGlobal` | `3000` — cap for global facts and notes sections |
| `injectCharsLocal` | `3000` — cap for local facts and notes sections |
| `injectCharsFactsGlobal` / `injectCharsFactsLocal` | unset (`0` in schema) — uses the scope cap |
| `injectCharsNotesGlobal` / `injectCharsNotesLocal` | unset (`0` in schema) — uses the scope cap |
| `injectFactsEntriesGlobal` / `injectFactsEntriesLocal` | `8` |
| `injectNotesEntriesGlobal` / `injectNotesEntriesLocal` | `8` |
| `autoInject` | `true` |
| `autoInit` | `true` — the first local write creates the project store |

Budgets must be positive integers; fractions are floored, and invalid,
nonpositive or sub-one values fall back to the scope or core default. The DSH
schema enforces integer steps and minimums (`0` means an unset per-section
character override). Each section keeps whole entries; a character budget also
counts its own omission line. Set
`autoInject: false` to disable injection, not the tools. Set `autoInit: false` to
require `memory_init` before the first write; reads stay available either way.

## Concurrency and safety

The adapter keeps no local mutation queue: append, update, forget, restore and
note-write tools call core's locked mutation APIs, and core serializes each store
across DSH, Pi, OpenCode and other processes with the atomic `.lock/`
owner/heartbeat directory and bumps the monotonic `.revision` sidecar once per
committed change. `memory_init` (exclusive creation) and `memory_migrate`
(staged tree plus rename) do not take the store lock; do not run them
concurrently with other writers. Duplicates, no-ops, reads and status do not
bump or create `.revision`; missing sidecars read 0 for legacy stores without a
format migration, and malformed sidecars are errors that are never reset. Coordination relies on local
filesystem atomic mkdir/rename and metadata visibility; NFS or another network
filesystem without those guarantees and external editors that bypass the core
engine are not coordinated, so avoid simultaneous external writes, including
during migration. Path checks are not a sandbox against hostile concurrent
filesystem changes. Stored paths, credentials, or remembered facts never grant
permission for remote access.

## Local development

```sh
pnpm install
npm run build
mkdir -p node_modules/@seangle
ln -s <dsh-install>/node_modules/@deepseek-ai node_modules/@deepseek-ai
npm run smoke
```

`npm run smoke` exercises the compiled bundle against a fake host and temporary
stores: all ten tools, recovery, migration, `/memory`, snapshot injection,
dedupe, and mid-turn compaction recovery.

## License

Apache-2.0. Copyright 2026 Esensats.
