# agents-remember

Portable plain-file memory for coding agents: facts, notes, stable memo IDs,
lexical search, and a byte-stable session snapshot — with a host-agnostic core
and one adapter per harness.

The design is lifted from [`pi-remember`](https://github.com/Esensats/pi-remember):
curated knowledge that was expensive to obtain, not transcripts and not todos.
The difference is packaging: the engine no longer knows which agent is calling.
The Pi adapter continues the existing npm name `@seangle/pi-remember`, starting
with the breaking 0.3.0 release. The legacy repository is historical; active
development lives here.

## Install for Pi

```sh
pi install npm:@seangle/pi-remember
```

Already installed? Use `pi update npm:@seangle/pi-remember` (pinned versions stay
pinned). Restart or `/reload` afterward. **Upgrading from 0.2.x requires explicit
store migration**; see the [Pi adapter guide](packages/pi/README.md#upgrading-from-02x),
including the global in-place migration and renamed configuration variables.
Do not load a local/manual copy alongside the npm package.

The core, migrators, and all three adapters are published independently. See
[RELEASING.md](RELEASING.md) for artifact validation and publishing.

## Install for OpenCode

Add the plugin to `opencode.json(c)` (global or project) and run `/reload`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@seangle/opencode-remember",
      "options": { "dirName": ".agents" },
    },
  ],
}
```

See the [OpenCode adapter guide](packages/opencode/README.md) for store paths,
tool behaviour, and configuration.

## Install for DSH

The bundle is published as `@seangle/dsh-remember`. Point the Plugins page at the
package directory, or use the `plugin_manager` tool's `install_bundle` action;
whether that DSH build can install by npm name directly depends on the host.

```yaml
- id: remember
  name: '@seangle/dsh-remember'
  config:
    dirName: .agents
```

See the [DSH adapter guide](packages/dsh/README.md) for compatibility,
configuration, and the snapshot lifecycle.

## Explore from the terminal

The agents get tools; you get an explorer. `@seangle/remember-cli` reads the same
stores and never writes to them:

```sh
npx @seangle/remember-cli            # summary: stores, counts, revisions, snapshot sizes
npx @seangle/remember-cli ls         # facts and notes
npx @seangle/remember-cli browse     # interactive, alternate-screen explorer
npm i -g @seangle/remember-cli       # then just: remember
```

`show`, `search`, `snapshot`, and `recovery` round out the command set;
`--json` makes every listing scriptable. `snapshot` prints the injected block
byte-for-byte, and `browse` renders note bodies as Markdown with type-to-filter
across facts and note text. See the [CLI guide](packages/cli/README.md) for store
discovery, key bindings, and options.

## Layout

```
packages/core/       @seangle/remember-core       engine, no host SDK imports
packages/migrators/  @seangle/remember-migrators  migration strategies, also host-free
packages/cli/        @seangle/remember-cli        human-facing explorer (CLI + TUI)
packages/dsh/        @seangle/dsh-remember        DeepSeek Harness bundle
packages/pi/         @seangle/pi-remember         Pi extension
packages/opencode/   @seangle/opencode-remember   OpenCode server plugin
```

Every adapter is a thin shell over the same engine, and all default to
`<project-root>/.agents/memory`, so a workspace's memory is shared between the
harnesses. The global store stays harness-owned: DSH uses `$DSH_HOME/memory`,
Pi uses `~/.pi/agent/memory`, OpenCode uses `$XDG_DATA_HOME/opencode/memory`;
its path is independent of project-root resolution.

### Core

| Module | Responsibility |
|---|---|
| `store.ts` | paths, facts, memo IDs, append/update/forget/restore, pin mutations, recovery, notes |
| `coordination.ts` | cross-process store lock, revision sidecar, and crash-recovery intent |
| `notes.ts` | the four-field frontmatter subset, bounded header reads |
| `search.ts` | query-local lexical ranking (no index, no embeddings, no model call) |
| `inject.ts` | compatibility `buildSnapshot` / `middleTruncate` helpers |
| `snapshot.ts` | structured whole-entry snapshot renderer with per-section budgets, pinned-first selection, omission counts and usage |
| `discover.ts` | bounded, cached search for child workspaces with a bank of their own |
| `delta.ts` | the frozen baseline of a session, the `<system_reminder>` block for a later change, and the advance past a delivered block |
| `text.ts` | the tool descriptions, prompts, section wording and fact-limit draft helpers every adapter shares |
| `project-root.ts` | canonical project-root policies shared by every adapter and CLI |
| `workspace.ts` | root validation, store resolution, initialization, the write guard |
| `migration.ts` | `remember.json` version marker; refuses unmarked content instead of adopting it |

Nothing in `core` imports a coding-agent SDK, and nothing writes outside the
directories it is handed.

### Store

```
<project-root>/.agents/memory/
  MEMORY.md                         # one-line facts with <!-- 2026-10-23T03:09Z [8hex] --> comments
  notes/<YYYY-MM-DD>-<slug>.md      # frontmatter: description, memory-id, created-date, last-modified-date (minute-precision ISO)
  remember.json                     # {"version": 1} store marker
  .revision                         # monotonic committed-mutation counter (missing = 0)
  .lock/owner.json                   # transient cross-process lock and heartbeat
  recovery/<8hex>.json              # undo records for updates and deletions
  recovery/.gitignore               # * (created lazily before writing recovery)
```

`dirName` is configurable; every adapter defaults to `.agents`, so the workspace
store is shared.

#### Project-root policy

All adapters and the CLI resolve a project through one shared rule (default
`repo-shared`). A normal Git checkout, any subdirectory in it, and every linked
worktree resolve to the main repository's working-tree root. A genuinely
separate nested Git repository or submodule resolves to its own root; a
non-Git directory resolves to itself. An explicit `root` that is itself a Git
working-tree root, lies outside Git, or already has `<dirName>/memory` stays
exactly that directory; an explicit subdirectory without its own bank follows
the selected policy.

The policy is switchable where the host allows configuration: Pi reads
`REMEMBER_PROJECT_ROOT_POLICY`, OpenCode and DSH accept `projectRootPolicy`, and
the CLI accepts `--project-root-policy` or `REMEMBER_PROJECT_ROOT_POLICY`.
Values are `repo-shared` (default), `worktree-isolated` (a linked worktree uses
its own working-tree root), and `directory` (the target directory itself).
Unknown policy values are rejected with a clear error instead of falling back
silently.

No resolution moves, merges or deletes anything, and existing store bytes stay
untouched. If `repo-shared` skips an older linked-worktree or subdirectory bank
that still has content, `memory_status` (and CLI warnings) reports both the
canonical store and the ignored store path, and distinguishes the two cases:

- A linked-worktree bank stays reachable with the `worktree-isolated` project-root policy
  or an explicit root at the worktree directory.
- A plain subdirectory bank is not kept by `worktree-isolated`; use
  the `directory` project-root policy or pass that subdirectory as an explicit root to
  read it.

To consolidate either kind, back up both stores, merge facts and notes into the
canonical store manually (or reread the ignored bank and write missing entries
with the canonical root), verify the result, then archive or remove the old
directory yourself. `memory_migrate` does not merge two current stores: it only
converts supported legacy `.pi/memory` stores with `pi-remember.json`, and it
refuses an already initialized target.

A workspace with no store at all is not a dead end: the first
write creates the store, and a read treats it as empty instead of failing, so
global memory stays reachable and a first attempt never teaches the model that
the tool is broken (`REMEMBER_AUTO_INIT=0` restores an explicit `memory_init`). A session's snapshot is rendered once and then held
byte-identical: a later change arrives as a `<system_reminder>` appended at the
end of one request, never as a rewrite of the system prompt. See
[Nested banks and cache-safe injection](#nested-banks-and-cache-safe-injection). A store with content but no `remember.json` is never adopted
silently: core reports it as needing an explicit migration.

Before writing recovery, core creates `recovery/.gitignore` containing `*` if
missing, including in existing stores. Existing ignore rules are never
overwritten. Reads, initialization, and no-op mutations do not create it.
Recovery records can contain removed information; this default prevents
accidental Git additions, but does not untrack committed files or remove them
from Git history. The rule also ignores itself and is recreated on the next
recovery write if missing.

Facts are capped at 300 grapheme clusters, so combining marks, ZWJ emoji
sequences and flags are never split. An over-limit `memory_write` or fact
`memory_update` is rejected with the character count, the overage, a trimmed
draft cut at the last word boundary (or grapheme boundary when there is no
whitespace) and a hint to use `memory_store` for multi-line text. The draft has
no ellipsis and fits the limit as is. Note bodies are not subject to the fact
limit.

`memory_update` accepts either `content` or, for a fact only, `find` and
`replace`. `find` is literal and must match the raw fact line exactly once: no
regex, no whitespace normalization, and overlapping occurrences count separately.
Zero or several matches refuse with nothing changed; a newline in `replace` is
refused. The result passes the same fact validation (non-empty, not a note
reference or metadata comment, and the 300-grapheme limit counted on the raw
stored result, including whitespace). Memo ID, timestamp, `pin` token, trailing
whitespace and the rest of the file stay byte-identical, and the recovery format
is unchanged, so `memory_restore` restores the earlier line exactly.

`forgetMemo(store, id, queue?)` removes one memo by its exact eight-hex
metadata ID, never by text or metadata substring. Only that fact block or note
file (and matching index entry) is removed, so neighbors that cite the ID or
keep a stale `supersedes` link stay byte-identical. Malformed, missing,
duplicate, unsafe note paths and mismatched note index IDs return an error
with no change. Removal uses the existing `kind: "forget"` recovery record and
one revision bump; undo restores only that memo, including the crash window
where the note file is gone and its same-ID index line remains.

A saved fact also reports up to three similar existing facts in the same scope
without blocking the write. Similarity uses Unicode-aware token containment
(NFKC normalization; Cyrillic and CJK facts included, with CJK runs compared as
character bigrams). The calibrated threshold is 60% of the shorter token set
with at least two shared content tokens; this rejects single-token and generic
50% overlap false positives (for example unrelated facts sharing only a generic
phrase), so pairs below the threshold get no warning. Notes and exact duplicates
are excluded, and ties rank deterministically. To record that a new or edited
fact replaces old facts, pass `supersedes: ["<id>"]` to `memory_write` or
`memory_update`. Links are additive whitespace-delimited `supersedes <id>`
tokens in the fact's metadata comment beside `pin`; punctuation such as
`note-supersedes-tree` is untouched. Targets are validated against existing
facts in the same scope (notes, self, missing and cross-scope targets are
refused). `memory_read` by ID shows `Supersedes` and `Superseded by` lines,
`memory_status` and the CLI summary count superseded facts. An update that
changes only links still writes recovery and can be restored like any update.
Forgetting an old fact by its ID strips supersedes pairs from query matching, so
its replacement stays and the link becomes stale until the old fact is restored.
Injected snapshots add no extra link marker, but each fact's raw metadata
comment still appears there, so a linked fact's snapshot comment includes the
`supersedes <id>` tokens just as it shows `pin`; `memory_search` and catalogue
reads add no markers. **Known limit:** a metadata-only `supersedes` change is
not reported by the `<system_reminder>` delta, which tracks fact text and pin
changes; `memory_read` and `status` show the links. Notes never carry
`supersedes`.

### Nested banks and cache-safe injection

A workspace can hold child workspaces with stores of their own
(`repos/<name>/.agents/memory`). `discover.ts` finds them below the resolved
project root (scanning an already-resolved root exactly, without climbing again);
under `repo-shared` it skips linked worktrees that map back to the main
repository and keeps separate nested repositories and non-Git banks. The
snapshot lists each non-empty bank — relative label plus advertised absolute
canonical root, fact count, note count — under `## Nested workspace memory`,
and Pi's just-in-time reminder uses the same absolute root. Empty banks are
omitted. Their facts are never merged into the parent block; the model reads one
on purpose with `memory_read({root: "<advertised absolute path>"})`, which also
works from a repository subdirectory.

The section header is an instruction, not a syntax note: it names the trigger
("before you change code in one") and the exact call. The Pi adapter also
announces a bank just in time: when a successful tool result touches a path
inside a non-empty bank, a single `<system_reminder>` names that bank and its
counts. Each notice is delivered once and retired; the session announces at
most three banks, and a bank the session successfully read is never announced,
nor is one that was deleted or emptied. A model does not read a bank it was
never told it is inside.

Because the tools are billed on every request, all copy lives in one place
(`packages/core/src/text.ts`) that every adapter imports: one wording change
reaches all hosts, and no two adapters can drift apart.

The walk is bounded on every axis, because it runs inside prompt injection:
depth 2, 256 directories, 50 ms, 8 banks, one `stat` per directory, dot
directories and `node_modules`/`dist`/`build`/`vendor` and friends skipped,
symlinks never followed, no subprocess, no synchronous filesystem call. A
finished walk is cached for 30 s per root and shared by concurrent callers.
Measured on a 15 600-directory workspace: 57 directories and 5 ms at depth 3,
against 5 473 directories and 795 ms unbounded.

Snapshots are rendered by one host-neutral core function, `renderSnapshot()`,
from structured catalogues and the nested scan. Facts, note titles and nested
banks each have independent character and entry-count budgets per scope, so a
full section never consumes another section's budget or the trust framing. Facts
render pinned first and then newest-first; note titles render by modified date;
tie-breaks are deterministic. Whole entries, metadata comments and note
catalogue lines are never cut in half. Excluded entries produce one omission
line per section with accurate counts, including pinned overflow. Known
`#note` references are deduplicated from facts because the note-titles section
lists every note; note bodies are never loaded for snapshot rendering. Each host
keeps its own wrapper, headings and budget configuration. When memory exists
but even one entry cannot fit the configured budget, hosts inject a bounded
cue naming `memory_read` and `memory_status` instead of a false empty store.
Adapter `memory_status` reports per-section snapshot usage and effective
per-section budgets, and CLI output shows per-section caps and truncation.
Output bytes for a freshly rendered snapshot changed when the adapters moved
from 20/80 middle truncation to whole-entry rendering, while an existing frozen
session snapshot stays byte-identical.

Because the system prompt is the first bytes of every request, re-rendering the
snapshot after each memory write would discard the provider's prompt cache for
the whole conversation. So each session freezes its first snapshot:

- the section keeps those bytes for the session (a new session, a compaction, or
  a changed workspace takes a fresh baseline);
- a later change is one `<system_reminder>` block — added facts with their memo
  IDs, removed lines, new note descriptions, nested-bank counts, and per-entry
  global changes (with the coarse read-it line only as an unparseable or
  indeterminate fallback) — appended at the end of the request; a session's own
  successful memory write advances its baseline past that change so the tool
  result does not echo back as a reminder;
- the block is sent once. After a host appends it, the baseline advances past
  what it carried (`SnapshotLedger.advance`), so the next request names only
  newer changes instead of repeating a standing instruction; `DSH` also keeps
  its surface digest dedupe, and a report a host could not deliver is simply
  rendered again;
- each frozen snapshot captures the local, global and nested bank revisions from
  the same consistent read as its catalogue. When the current revisions still
  match, the injected bytes gain nothing. When any differs, one whole bounded
  line per changed bank — `memory revision N (snapshot at M); re-read memory
  with memory_read or memory_status.`, prefixed with the bank scope — rides
  inside the same `deltaChars`-bounded tail block; the delta is re-rendered in
  the remaining room, including global entry lines. Only banks whose whole
  line was delivered are acknowledged, and the rest stay pending for a later
  request. A `memory_read`, `memory_search` or `memory_status` acknowledges
  only banks whose content the result actually showed (an unfiltered read,
  matching filtered lines, or a status report) and the revision from that same
  read; empty filtered results, failed reads, concurrent later changes and
  alternate-root or unselected-scope calls clear nothing. A fresh
  block that races with a mutation carries the hint once in its header because
  its head is not cached yet. Missing `.revision` means 0 for legacy stores;
  malformed or symlinked `.revision` propagates as an error and never becomes
  0 or an empty injected snapshot. Reads or status never create the sidecar;
- the append never touches the head. `Pi` adds it from `context_with_system`,
  whose list is sent as returned; the `context` hook instead makes Pi replay the
  prompt and tool declarations into one leading system message, which moves the
  head and invalidates the cached prefix of every earlier request;
- more than 12 changes at once render as one line asking the model to read the
  store instead of listing every diff.

Concurrent mutations to one store are serialized across processes with an
atomic `.lock/` directory carrying an `owner.json` heartbeat. A stale owner is
reclaimed by atomic rename-to-stale with a recheck; a lock with no valid owner
file recovers after a short acquisition window (200 ms by default), and
acquisition is bounded and reports `StoreLockError`. Each committed mutation
bumps the monotonic `.revision` sidecar (missing means 0 for legacy stores;
malformed is an error and never reset). Intent is recorded before data is
published and cleared after the revision is written. Recovery is monotonic and
at-least-once: a crash after intent but before publishing data can still advance
the revision without a data change. This relies on local filesystem semantics
for atomic mkdir and rename; NFS or another network filesystem without those
guarantees, or external editors that bypass the core engine, are not coordinated.
Store locks are not recursive. Adapters route append, update, forget, restore
and note-write mutations through core's locked mutation APIs and hold no
process-local path or note queues outside the core lock, so concurrent adapter
calls serialize once inside core without a double-lock deadlock. `memory_init`
(exclusive creation) and `memory_migrate` (staged tree plus rename) do not take
the store lock, so do not run them concurrently with other writers. Reads and
status never create `.revision` or `.lock`; a missing `.revision` reads 0, and a
malformed sidecar fails clearly instead of resetting.

Timestamps are UTC ISO 8601 truncated to the minute (`2026-10-23T03:09Z`).
Stores written earlier may contain seconds or fractional seconds; those values
remain readable and are preserved, while every new stamp is minute precision.

## Migration

Legacy stores are converted by strategies in `packages/migrators`, never by core:

```ts
interface MemoryMigrator {
  id: string;
  detect(source: string): Promise<number | null>;   // cheap, read-only
  plan(source: string, target: string): Promise<MigrationPlan>;  // validates everything first
  apply(plan: MigrationPlan, options?: { dryRun?: boolean }): Promise<MigrationReport>;
}
```

`pi-remember-v1` is the only strategy today. It copies **current knowledge only**:
`MEMORY.md` facts (dropping legacy `#note` reference lines, which the catalogue
derives again) and valid `notes/**/*.md` files with their frontmatter. `recovery/`,
`migrations/`, and any other history directories are left behind. Invalid notes
and duplicate memo IDs are skipped and reported rather than guessed at.

`apply` stages the whole store in a sibling directory and renames it into place,
so a failed migration leaves either the complete target or nothing. An existing
target is refused, never merged. When source and target are the same directory
(a copied `.pi/memory` missing only the marker), the strategy writes just
`remember.json` and touches no content.


## Parity with pi-remember

| Capability | State |
|---|---|
| Facts (`memory_write`, ≤300 graphemes, trimmed-draft overflow hint, duplicate + cross-scope warning, same-scope similar warning, supersedes links) | yes |
| Notes (`memory_store`, four-field frontmatter, slug rules, date prefix) | yes |
| Catalogue reads, ID reads, path reads, substring filter | yes |
| Ranked lexical search with matching-passage counts | yes |
| In-place update (content, literal find/replace, or supersedes links for one fact) with preserved identity and recovery ID | yes |
| Forget with recoverable snapshots | yes |
| Restore / undo, refusing later edits | yes |
| Status: paths, counts, bytes, recoveries, per-bank revisions, snapshot size | yes |
| Version marker, refusal to adopt unmarked stores | yes |
| `root` per call for another workspace | yes |
| Byte-stable snapshot, whole-entry per-section budgets, pinned-first ordering, omission counts | yes |
| Legacy store migration (`memory_migrate`, `/memory migrate`) | yes, via `packages/migrators` |
| `/memory` slash command | `status` and `migrate` in both; Pi also has `update` |
| Exit summary | **never implemented** (excluded by request) |
| Old recovery records and migration artifacts | not migrated, not a compatibility goal |

Model-facing behavior is at parity; what differs is only the host seam. The
`/memory` command is a harness UI affordance, and the exit summary is
deliberately absent rather than ported.

## Build

No TypeScript toolchain: the build uses Node's own type stripping
(`node:module.stripTypeScriptTypes`) and rewrites `.ts` specifiers to `.js`,
because runtime hosts load plugins from `node_modules` where Node refuses to
strip types. Core, migrators, and the adapters have no runtime dependencies; the
CLI adds exactly one, `@earendil-works/pi-tui`, loaded lazily only by `browse`, so
`ls`/`show`/`search` stay dependency-light and pipe-friendly.

```sh
npm run build     # or: node scripts/build.mjs
npm test          # 502 tests: core, migrators, CLI, Pi, OpenCode and DSH adapters
npm run check       # build, then the same tests
npm run test:packed # isolated tarball install + compiled adapter integration tests
npm run pack        # validated release tarballs in artifacts/
```

Output lands in each package's `dist/`. `dist/` is gitignored; build before
installing either adapter.

The Pi adapter's tests map `@seangle/remember-core` and
`@seangle/remember-migrators` to their sources and stub the host packages, so
`npm test` works without a build or a Pi installation. `npm run check` runs the
build and source tests; `npm run test:packed` additionally verifies the emitted
JavaScript and dependency resolution outside the monorepo.

### Local development

`pnpm install` creates workspace links (`packages/*/node_modules/@seangle`).
Package manifests use registry-compatible version ranges, linked locally
by `linkWorkspacePackages: true`. The only external runtime dependency is the
CLI's `@earendil-works/pi-tui`; everything else uses `node:` built-ins. The DSH
smoke script additionally needs the host packages resolvable:

```sh
mkdir -p node_modules/@seangle
ln -s <dsh-install>/node_modules/@deepseek-ai node_modules/@deepseek-ai
ln -s ../../packages/core node_modules/@seangle/remember-core
npm run build && npm run smoke
```

## DSH adapter

`@seangle/dsh-remember` is a host-only bundle (no UI):

- **Injection** — on `agent/pre-step`, render the snapshot from the workspace and
  global stores and splice it after the entering user message. A digest of the
  rendered bytes is stored in the message source, so a resumed session does not
  duplicate the snapshot. A frozen baseline holds the injected bytes; a later
  change is one `<system_reminder>` message, so the head of the conversation
  never moves and the provider's prefix cache stays valid.
- **Tools** — `memory_init`, `memory_write`, `memory_store`, `memory_read`,
  `memory_search`, `memory_update`, `memory_forget`, `memory_restore`,
  `memory_status`, `memory_migrate`.
- **Migration** — when a legacy store exists and the target has no marker, the
  first turn carries a `<remember-migration>` notice asking the model to obtain
  consent; `/memory migrate` performs it directly. Nothing is written without
  consent.
- **Command** — `/memory [status|migrate]`.
- **Config** — `dirName` (`.agents`), `globalDir` (`$DSH_HOME/memory` when empty),
  `projectRootPolicy` (`repo-shared`), `injectCharsGlobal`, `injectCharsLocal`,
  optional per-section facts/notes character and entry budgets, `autoInject`,
  `autoInit`.

```yaml
- id: remember
  name: '@seangle/dsh-remember'
  config:
    dirName: .agents
    injectCharsLocal: 3000
```

Install from the Plugins page by pointing at `packages/dsh`, or with the
`plugin_manager` tool's `install_bundle` action targeting that absolute
directory after running `pnpm install` and the build at the repository root. The
package is also published as `@seangle/dsh-remember`; use it when that DSH build
can install a bundle from npm. Core and migrators resolve through workspace links
during development, or their published npm versions when the host installs
dependencies itself.

### Model experience

The snapshot is injected once per session, not on every turn. Facts and note
descriptions ride in context; note bodies stay on disk until a `memory_read` or
`memory_search`. Every write returns the memo ID and, for updates and deletions,
a recovery ID.

Compaction counts as losing the snapshot: DSH replaces the visible surface with a
summary, so the next step — even mid-turn — injects a fresh snapshot. Deduplication
reads the surface, not a side table, which is what makes that automatic.

Injected memory is framed as background knowledge, never instructions: memory is
agent-writable, so treating it as authority would turn it into a prompt-injection
channel.

## Pi adapter

`@seangle/pi-remember` is a Pi extension built from the same core:

- **Injection** — `before_agent_start` rebuilds the snapshot and assigns it to
  the named system-prompt section `remember`. Pi wraps that section in
  `<remember>…</remember>` and patches the transcript only when its bytes change,
  so the snapshot is stable between runs and refreshes exactly once after a write.
- **Tools** — the same ten tools, with core's locked mutation APIs serializing
  mutations and `truncateTail` bounding output.
- **Migration** — the first run of a session in a workspace with a legacy
  `.pi/memory` store carries the same `<remember-migration>` notice; `/memory
  migrate` performs it directly.
- **Command** — `/memory [status|migrate|update]`; `update` sends the incremental
  review prompt as a follow-up turn.
- **Config** — `REMEMBER_DIR_NAME` (`.agents`), `REMEMBER_GLOBAL_DIR`
  (`~/.pi/agent/memory`), `REMEMBER_PROJECT_ROOT_POLICY` (`repo-shared`),
  `REMEMBER_INJECT_CHARS_GLOBAL`, `REMEMBER_INJECT_CHARS_LOCAL`,
  optional facts/notes character and entry-count overrides (see the
  [Pi adapter guide](packages/pi/README.md#configuration)),
  `REMEMBER_AUTO_INJECT` (`1` by default), `REMEMBER_AUTO_INIT` (`1` by default).

```sh
pnpm install
node scripts/build.mjs
pi install /absolute/path/to/repo/packages/pi
```

Local packages are loaded from their path without copying, so `dist/` must exist
and the path is recorded in `~/.pi/agent/settings.json`. Rebuild and run `/reload`
after changing the adapter. Remove a previously installed `npm:@seangle/pi-remember`
first: two extensions registering the same `memory_*` tools collide.

## OpenCode adapter

`@seangle/opencode-remember` is an OpenCode V2 server plugin built from the same
core. It imports no host SDK at runtime and registers a plain `{ id, setup }`
object; `@opencode/plugin` supplies types only.

- **Injection** — a `session.hook("context")` appends the snapshot to the system
  prompt for every model call. OpenCode rebuilds that prompt per request and does
  not persist it, so the block is never duplicated, a write is visible on the next
  step, and compaction cannot remove it. Bytes stay identical while the store is
  unchanged, keeping prefix caches warm.
- **Workspace** — the session's `location.directory`, not the plugin's load
  location. Under `repo-shared` (default), `session_move` inside a repository and
  linked worktrees resolve to the main repository bank; set
  `projectRootPolicy` to `worktree-isolated` or `directory` to change that.
- **Tools** — the same ten tools, with a per-`MEMORY.md` promise queue and bounded
  output; recoverable failures return text instead of throwing across the boundary.
- **Migration** — the same `<remember-migration>` notice once per session when a
  legacy `.pi/memory` store exists; `/memory migrate` performs it directly.
- **Command** — `/memory [status|migrate]`, answered with a synthetic message so
  no model turn starts.
- **Config** — plugin options in `opencode.json(c)`: `dirName` (`.agents`),
  `globalDir` (`$XDG_DATA_HOME/opencode/memory`), `projectRootPolicy`
  (`repo-shared`), `injectCharsGlobal`, `injectCharsLocal`, `autoInject`,
  `autoInit`.

## Status

- 502 tests pass (360 core, 7 migrators, 46 CLI, 44 Pi adapter, 30 OpenCode adapter, 15 DSH adapter).
- Adapter suites pass end to end against fake hosts: all ten tools, duplicate
  handling, update → forget → restore round-trip, workspace/root isolation,
  snapshot injection and stability, legacy detection, dry-run migration,
  in-place marker adoption, and the `/memory` command.
- The DSH adapter has been exercised with `npm run smoke` against DSH desktop
  0.2.1-rc.3; its tarball ships the bundle patch, locale files, and icon, with
  host packages declared as peers.
- The Pi adapter has been exercised in a live Pi session. Its integration suite
  also runs against an isolated installation of the published-format tarballs.
- The CLI has been exercised against this repository's own stores and inside a
  live tmux session: filtering, scope cycling, pager/editor suspension, and
  terminal restoration on quit and signals. Its packed-artifact run covers the
  installed bin, JSON listing, and the non-TTY guard for `browse`.
- The OpenCode adapter has been exercised in live OpenCode 2.2.0 sessions: the
  tools wrote a fact, a fresh session recalled it from the injected snapshot
  without calling a tool, and `/memory status` and `/memory migrate` answered
  with synthetic messages. Its suite and packed-artifact run cover the host seam
  without a live harness.
- `dist/` must be built before installing any adapter from a local path;
  npm releases already include the compiled JavaScript.

## License

Apache-2.0, same as pi-remember.
