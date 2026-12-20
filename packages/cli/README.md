# @seangle/remember-cli

Human-facing explorer for [`agents-remember`](../../README.md) plain-file
memory. The adapters give agents tools; this gives **you** the same stores as a
list, a search, and an interactive browser — from one small command.

Read-only by design: it never creates, edits, or deletes memory. A deletion made
by an agent stays recoverable, and nothing here can bypass that.

## Install

```sh
npx @seangle/remember-cli            # try it, no install
npm i -g @seangle/remember-cli       # daily driver → `remember`
pnpm dlx @seangle/remember-cli ls    # or bunx / dlx
```

Requires Node.js **>= 22.15**. Zero native builds, no postinstall.
Always use the scoped package name: `npx remember` resolves to an unrelated
package.

## Commands

```sh
remember                         # stores, counts, versions, revisions, snapshot sizes
remember ls                      # facts and notes
remember show <id|path>          # one memo: eight-char ID or notes/… path
remember search "proxy docker"   # lexical search, note bodies included
remember snapshot --stats        # exactly what an agent would inject
remember recovery                # recoverable deletions and updates
remember browse                  # interactive explorer
```

The summary and `ls` count superseded facts; `show <id>` on a fact prints its
`Supersedes` and `Superseded by` links. `summary`, `ls` and `show` also report
each bank's monotonic revision (`revision N`), including nested banks in the
summary, paired with nested counts from the same consistent snapshot read. A
store without `.revision` shows `revision 0`; the CLI is read-only and never
creates the revision sidecar, marker or lock. A malformed sidecar is an error
(`revision: null` with the error in summary, or a rejected nested summary /
scoped command), never silently treated as 0 or an empty bank; `snapshot` adds a
warning and omits a bank whose revision is malformed.

`ls`, `search`, `recovery`, `snapshot` exit `1` when nothing was found, `2` on a
usage or store error, `0` otherwise.

Common options:

| Option | Meaning |
|--------|---------|
| `--scope global\|local\|both` | Which store to read (default `both`) |
| `--root <dir>` | Explicit workspace target instead of the current directory |
| `--project-root-policy <p>` | `repo-shared` (default), `worktree-isolated`, or `directory` |
| `--dir-name <name>` | Per-workspace store directory (default `.agents`) |
| `--no-nested` | Leave child workspaces with a bank out of `snapshot` and `summary` |
| `--nested-depth <n>` | Directory levels below the root to look at (1–8, default 2) |
| `--global-dir <dir>` | Explicit global store, e.g. `~/.pi/agent/memory` |
| `--limit <n>` | Search hits (default `20`) |
| `--json` | Machine-readable output |
| `--no-color` | Plain output (`NO_COLOR` works too) |
| `--no-wrap` | Omit the `<remember>` wrapper in `snapshot` |
| `--stats` | Print snapshot sizes to stderr |

## Where it reads

| Scope | Path |
|-------|------|
| local | `<project-root>/<dir-name>/memory` — `.agents/memory` by default |
| global | discovered, or `--global-dir` |

The local path uses the shared project-root policy (`repo-shared` by default):
repository subdirectories and linked worktrees map to the main repository's bank,
while separate nested repositories and non-Git directories stay separate. Set
`--project-root-policy worktree-isolated` or `directory` to change it; unknown
values are rejected with a clear error. An explicit `--root` that is a Git
working-tree root, outside Git, or already has a bank stays that directory, and
its nested scan covers that exact root rather than an enclosing repository.
Existing stores are read only and never moved or merged. If `repo-shared`
ignores an older bank with content, `summary`, `ls` and `snapshot` warnings
report both paths and distinguish the cases: a linked-worktree bank needs
`worktree-isolated` or its explicit root, while a subdirectory bank is not kept
by `worktree-isolated` and needs `directory` or its explicit root. Manual merge
means backing up both stores, copying or rewriting missing facts and notes,
verifying them, then archiving or removing the old directory yourself;
`memory_migrate` cannot merge two `.agents/memory` stores. Nested-bank snapshot
lines include the advertised absolute canonical root next to the relative label
so they can be passed back to an adapter's `root` parameter.

Global discovery probes the harness-owned stores and never merges them:

- `~/.pi/agent/memory` (Pi)
- `~/.agents/memory` (shared convention)
- `$XDG_DATA_HOME/opencode/memory` (OpenCode)
- `$DSH_HOME/memory` (DSH)

One match is used automatically. Several matches are reported and scoped
commands then need `--global-dir`; `summary` still shows all of them with their
own snapshot sizes. Existing but unmarked stores are reported as *needs
migration* instead of being silently rendered.

`snapshot` and `summary` use core's structured whole-entry renderer: facts and
note titles have independent character and entry-count budgets per scope, whole
facts with metadata comments and note catalogue lines are never cut, pinned
facts come first and then newest-first, note titles sort by modified date, and
each truncated section adds one accurate omission line with omitted pinned
counts where applicable. `REMEMBER_INJECT_CHARS_GLOBAL` and
`REMEMBER_INJECT_CHARS_LOCAL` each cap that scope's facts and notes sections by
default (3,000 characters each; 8 facts and 8 notes by default), and
`REMEMBER_INJECT_CHARS_NESTED` caps the nested section (600, header included;
6 banks by default). Optional per-section overrides:
`REMEMBER_INJECT_FACTS_CHARS_GLOBAL` / `_LOCAL`,
`REMEMBER_INJECT_NOTES_CHARS_GLOBAL` / `_LOCAL`,
`REMEMBER_INJECT_FACTS_ENTRIES_GLOBAL` / `_LOCAL`,
`REMEMBER_INJECT_NOTES_ENTRIES_GLOBAL` / `_LOCAL`,
`REMEMBER_INJECT_ENTRIES_NESTED`. Budgets must be positive integers: fractions
are floored, and invalid, nonpositive or sub-one values fall back to the scope
or core default. Newly rendered snapshots have different bytes than the older
20/80 middle-truncated block. When memory exists but no entry fits the
configured budget, `snapshot` prints the bounded overflow cue naming
`memory_read` and `memory_status` and exits `0`; an actually empty snapshot
still exits `1`. The CLI remains read-only: it never writes the notice, snapshot
or sidecar files.

Environment: `REMEMBER_DIR_NAME`, `REMEMBER_GLOBAL_DIR`,
`REMEMBER_PROJECT_ROOT_POLICY`, `REMEMBER_NESTED`, `REMEMBER_NESTED_DEPTH`,
`REMEMBER_INJECT_CHARS_GLOBAL`, `REMEMBER_INJECT_CHARS_LOCAL`,
`REMEMBER_INJECT_CHARS_NESTED`, and the per-section overrides listed above.

## Browse

`remember browse` opens an alternate-screen explorer. The left column lists
facts (`▸ id title`) and notes; the right column renders the selected note as
Markdown, including frontmatter-derived metadata.

| Key | Action |
|-----|--------|
| `↑` `↓`, `ctrl+p` `ctrl+n` | Move selection |
| `pageUp` `pageDown`, `home` `end` | Move by page / to the ends |
| type | Filter on title, ID, path and note body (all words must match) |
| `tab` | Cycle scope (`both` → `local` → `global`) |
| `enter` | Open the source file in `$PAGER` (`less -R` fallback) |
| `ctrl+g` | Open the source file in `$VISUAL`/`$EDITOR`, then reload |
| `esc` | Clear the filter; a second `esc` quits |
| `ctrl+c` | Quit |

The terminal is restored on quit, on `ctrl+c`, on `SIGTERM`/`SIGHUP`, and — as a
last resort — from a process-exit handler. `browse` refuses to start when
stdin/stdout is not a TTY; use `ls --json` in scripts.

## JSON

`--json` is stable and grep-friendly:

```sh
remember ls --json | jq -r '.notes[] | "\(.id)  \(.description)"'
remember show 7f3a9c21 --json | jq -r .body
remember search "proxy" --json | jq -r '.hits[] | "\(.score) \(.file)"'
```

`summary` reports `local`, `globals`, per-store `facts`/`notes`/`recovery`,
`version`, `needsMigration`, `revision` (also per nested bank), and one snapshot
entry per discovered global store with `chars`, `globalChars`, `localChars`,
`nestedChars`, the configured scope budgets, `budgets` (the mapped per-section
core budgets) and `usage` (per-section `chars`, `shown`, `total`, `omitted`,
`omittedPinned`, `truncated`, `totalChars`, plus totals). `globalChars` and
`localChars` are the sums of that scope's facts and notes section characters,
so compare them with the matching per-section caps in `budgets` and the
per-section `usage` records rather than the legacy `globalBudget`/`localBudget`
scope caps. Human summary output shows per-section caps directly. Summary and
snapshot usage mark `truncated` whenever entries were omitted or a nested scan
was incomplete, even when the omitted count is zero, and the summary line shows
that truncation. `snapshot --json` keeps its existing keys and adds `budgets`
and `usage`. `ls --json` includes
each store's `revision`; `show --json` includes the shown store's `revision`.

## Relationship to `/memory`

Inside Pi, `/memory status|migrate|update` stays the agent-side command. The CLI
complements it: `snapshot` shows the injected block byte-for-byte,
`recovery` explains what an agent could restore, and `browse` is the reading
surface neither harness has.

## Development

```sh
pnpm install
node ../../scripts/build.mjs        # or npm run build in this package
node --test test/*.test.ts          # unit tests, no TTY required
node dist/main.js browse            # from a workspace with a store
```

The interactive layer lives in `src/browse/` (`model.ts` is pure and testable,
`view.ts` mounts `@earendil-works/pi-tui` on a `ProcessTerminal`). The same view
can later be mounted inside Pi via `ctx.ui.custom()` without a second
implementation.
