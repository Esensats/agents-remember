# @seangle/opencode-remember

Durable, plain-file memory for [OpenCode](https://opencode.ai/): curated facts,
Markdown notes, lexical search, stable memo IDs, recovery, and a per-request
session snapshot. Save knowledge that was expensive to obtain and will matter
again — not transcripts, todos, or temporary debugging state.

This is the OpenCode adapter for
[agents-remember](https://github.com/Esensats/agents-remember). It registers a
server plugin: ten `memory_*` tools, a `/memory` command, and a system-prompt
snapshot. No host SDK is imported at runtime; the adapter maps the engine onto
OpenCode's plugin API and uses only Node built-ins.

## Install

Add the plugin to `opencode.json(c)` and reload OpenCode (`/reload`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@seangle/opencode-remember",
      "options": {
        "dirName": ".agents",
        "injectCharsLocal": 3000,
      },
    },
  ],
}
```

A local checkout works the same way with an absolute directory:

```jsonc
{
  "plugins": [
    { "package": "/absolute/path/to/agents-remember/packages/opencode" },
  ],
}
```

Run `pnpm install` and `npm run build` in the repository first; local packages
load their compiled `dist/`. Requires Node.js **>=22.15** and OpenCode **>=2.2**
(the `@opencode/plugin` peer dependency supplies types only).

## Stores and context

| Scope | Default path |
|---|---|
| Local | `<project-root>/.agents/memory` — shared with compatible agent adapters |
| Global | `$XDG_DATA_HOME/opencode/memory` (`~/.local/share/opencode/memory`) — OpenCode-owned |

Facts live in `MEMORY.md`; notes live in `notes/<date>-<slug>.md` with validated
`description`, `memory-id`, `created-date`, and `last-modified-date` frontmatter.
The `remember.json` marker records store format version 1. Updates and deletions
produce recovery records for conflict-aware undo.

The snapshot is written into the system prompt once per session and then held
byte-identical. The system prompt is the first bytes of every request, so
re-rendering it after a write would discard the provider's cached prefix for the
whole conversation. A later change is delivered once as a `<system_reminder>`
synthetic message: it appends at the end, leaves the head untouched, and the
baseline advances so the next block holds only what is new. Global changes use
per-entry delta lines with the coarse global read line only as a fallback for
unparseable or indeterminate reads; a session's own successful memory mutation
advances past that change (guarded against concurrent foreign writes) so the
tool result does not echo back as a reminder. The frozen snapshot
also captures the local, global and nested bank revisions from the same
consistent read. Equal revisions add no bytes; when a bank moved, a whole
bounded scope-labelled hint (`local: memory revision N (snapshot at M); re-read
memory with memory_read or memory_status.`, also `global` or `nested <rel>`)
rides in the same `deltaChars`-bounded reminder, with the delta re-rendered to
fit both. Only banks whose whole line was delivered are acknowledged; any
remaining lines stay pending for a later request. A `memory_read`,
`memory_search` or `memory_status` acknowledges only banks whose content the
result actually showed (an unfiltered read, matching filtered lines, or a status
report) and the revision from that same read; empty filtered results, failed
reads, alternate roots, unselected scopes and later concurrent changes clear
nothing. A failed `/memory status` leaves pending hints. A fresh block that races a mutation
carries the hint once in its header. `memory_status` reports a revision for
local, global and each nested bank; nested counts and revision come from the
same consistent read. Missing `.revision` reads 0 and reads/status never create
the sidecar; malformed or symlinked sidecars report an error and never inject a
false empty snapshot. Facts and a derived note catalogue ride in context; note
bodies stay on disk until read or searched.
Snapshots use core's structured whole-entry renderer: facts, note titles and
nested banks have independent character and entry-count budgets per scope, whole
entries with metadata comments are never cut, pinned facts come first and then
newest-first, note titles sort by modified date, and each truncated section
adds one accurate omission line (including pinned overflow). Known `#note`
references are deduplicated from facts because note titles list every note.
`injectCharsGlobal` and `injectCharsLocal` each cap that scope's facts and notes
sections by default (3,000 characters each; facts and notes default to 8 entries
each). Optional per-section options set independent caps and entry counts (see
Configuration). Newly rendered snapshots have different bytes than the older
20/80 middle-truncated block; an existing frozen session snapshot keeps its
bytes. `memory_status` reports per-section snapshot usage and effective
per-section budgets/overrides. When memory exists but no entry fits the
configured budget, the snapshot is a bounded cue naming `memory_read` and
`memory_status` instead of an empty block or no-memory cue. Child workspaces with a bank of their own are discovered below the
resolved project root and listed under `## Nested workspace memory` with their
relative label and advertised absolute canonical root (counts only, never their
facts); read one with `memory_read({root: "<advertised absolute path>"})`.
Under `repo-shared` mapped linked worktrees are skipped while separate nested
repositories and non-Git banks are kept. Their number is bounded by a
depth-limited, cached walk.

A workspace whose project store does not exist yet gets a short cue in place of
the snapshot: it says no memory exists there, and that the first fact is worth
saving. An initialized but empty store injects nothing.

The workspace is the **session's** directory, not the plugin's load location.
Project memory uses the shared **`repo-shared`** root policy by default: a Git
repository, its subdirectories and linked worktrees share the main working-tree
bank; separate nested repositories and non-Git directories keep their own banks.
Set `projectRootPolicy` to `worktree-isolated` to give a linked worktree its own
bank, or `directory` to use the exact target directory. Unknown policy values
are rejected at load with a clear error. An explicit `root` that is a Git
working-tree root, is outside Git, or already has `.agents/memory` stays that
exact directory. Existing stores are never moved, merged or deleted: if
`repo-shared` ignores an older bank with content, `memory_status` reports both
paths and distinguishes them. A linked-worktree bank stays reachable with
`worktree-isolated` or its explicit root; a plain subdirectory bank is not kept
by `worktree-isolated` and needs `directory` or its explicit root. To merge
manually, back up both stores, copy or rewrite missing facts and notes, verify,
then archive or remove the old directory yourself. `memory_migrate` only
converts legacy `.pi/memory` with `pi-remember.json` and refuses an initialized
target, so it cannot merge an existing `.agents/memory` bank.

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
| `memory_init` | Create an empty project store on purpose | local |
| `memory_write` | Save one durable fact, at most 300 characters; reports similar facts and accepts `supersedes` links; an over-limit write returns a trimmed draft | local |
| `memory_store` | Save a Markdown note; `title` means its short description | local |
| `memory_read` | Read facts/catalogue, filter, or fetch a memo by ID/path | both |
| `memory_search` | Ranked lexical search over facts and note bodies | both |
| `memory_update` | Replace one memo's content, edit one fact by literal find/replace, or update fact `supersedes` links, preserving identity and path | local |
| `memory_forget` | Recoverably remove matches by text/description/path/metadata | local |
| `memory_restore` | Undo a deletion or update with its recovery ID | both |
| `memory_status` | Inspect paths, per-bank revisions, counts (including superseded facts), configuration, and snapshot size | both |
| `memory_migrate` | Explicitly migrate a supported legacy store | explicit paths or local defaults |

Fact length is counted in grapheme clusters (combining marks, ZWJ emoji and flags stay whole). An over-limit `memory_write` or fact `memory_update` reports the character count and overage, includes a trimmed draft cut at the last word boundary or grapheme boundary, and points to `memory_store` for multi-line text. Note bodies have no fact limit.

A saved fact reports up to three similar existing facts in the same scope without blocking the write. Similarity uses Unicode-aware 60% token containment with at least two shared tokens (Cyrillic and CJK included) and notes/duplicates excluded; pairs below the threshold get no warning. Pass `supersedes: ["<id>"]` on `memory_write` or `memory_update` (or `[]` to clear) to link replaced facts as whitespace-delimited metadata tokens; targets must be existing facts in the same scope, and notes cannot carry links. `memory_read` by ID adds `Supersedes` / `Superseded by` lines and `memory_status` counts superseded facts. Snapshots add no extra marker, but the raw metadata comment (including `supersedes <id>`) still appears there; search adds no marker. A metadata-only link update is recoverable and is not reported by the delta reminder; forgetting the old fact by ID keeps its replacement.

Reads work before a project store exists: a missing store reads as empty, and
global memory stays visible. Writing does not need `memory_init` either: the
first write creates the project store and marks it. Set `autoInit: false` to
require `memory_init` again. Global memory needs no initialization. Optional
`root` selects another existing workspace's local memory for that call; it does
not change the session workspace or global memory. A memo ID identifies
knowledge; a recovery ID identifies an undo record. Read before updating and
preserve unrelated content.

The tools are registered under the `memory` namespace, so the effective tool
names stay `memory_*` while Code Mode reaches them as `tools.memory.init`,
`tools.memory.write`, and so on.

Search is lexical, with exact tokens, field weighting, phrase/coverage boosts,
and one hit per note. No embeddings, database, model calls, or persistent search
index are involved. Tool output is bounded and truncation is reported.

- `/memory` or `/memory status`: show status without starting an agent turn.
- `/memory migrate`: migrate the current workspace's recognized legacy store
  (`<workspace>/.pi/memory`) without starting an agent turn.

Tool failures are reported as text the model can read; the adapter never throws
across the plugin boundary.

## Configuration

Plugin options in `opencode.json(c)`:

| Option | Default |
|---|---|
| `dirName` | `.agents` (workspace configuration directory, not a store path) |
| `projectRootPolicy` | `repo-shared` (`worktree-isolated` or `directory`) |
| `nested` | `true` — list child workspaces that keep a bank |
| `nestedDepth` | `2` — directory levels below the session workspace |
| `injectCharsNested` | `600` — budget of the nested section |
| `injectEntriesNested` | `6` — nested banks shown at most |
| `deltaChars` | `900` — budget of one `<system_reminder>` |
| `globalDir` | `$XDG_DATA_HOME/opencode/memory` |
| `injectCharsGlobal` | `3000` — cap for global facts and notes sections |
| `injectCharsLocal` | `3000` — cap for local facts and notes sections |
| `injectCharsFactsGlobal` / `injectCharsFactsLocal` | unset — uses the scope cap |
| `injectCharsNotesGlobal` / `injectCharsNotesLocal` | unset — uses the scope cap |
| `injectFactsEntriesGlobal` / `injectFactsEntriesLocal` | `8` |
| `injectNotesEntriesGlobal` / `injectNotesEntriesLocal` | `8` |
| `autoInject` | `true` |
| `autoInit` | `true` — the first write creates the project store |

Budgets must be positive integers; fractions are floored, and invalid,
nonpositive or sub-one values fall back to the scope or core default. Each
section keeps whole entries; a character budget also counts its own omission
line. Set
`autoInject: false` to disable injection, not the tools. Set `autoInit: false`
to require `memory_init` before the first write. Configuration is read
when the plugin loads; OpenCode reloads plugins after a config save.

## Concurrency and safety

The adapter keeps no local mutation queue: append, update, forget, restore and
note-write tools call core's locked mutation APIs, and core serializes each store
across OpenCode, Pi, DSH and other processes with the atomic `.lock/`
owner/heartbeat directory and bumps the monotonic `.revision` sidecar once per
committed change. `memory_init` (exclusive creation) and `memory_migrate`
(staged tree plus rename) do not take the store lock; do not run them
concurrently with other writers. Duplicates, no-ops, reads and status do not
bump or create `.revision`; a missing sidecar reads 0 for existing stores with
no format migration, and a malformed sidecar is an error that is never reset. Coordination relies on local
filesystem atomic mkdir/rename and metadata visibility; NFS or another network
filesystem without those guarantees and external editors that rewrite store
files directly bypass the lock, so avoid simultaneous external writes, including
during migration. Path checks are not a sandbox against hostile concurrent
filesystem changes. Stored paths, credentials, or remembered facts never grant
permission for remote access.

## Local development

```sh
git clone git@github.com:Esensats/agents-remember.git
cd agents-remember
pnpm install
npm run check
npm run test:packed
```

Point `plugins` at `packages/opencode` in a project's `.opencode/opencode.json`
while developing. Local packages load in place; rebuild with `npm run build` and
run `/reload` after edits. Tests use temporary stores, not live memory.

## License

Apache-2.0. Copyright 2026 Esensats.
