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
canonical target instead of guessing. `workspaceRootOf()` returns the canonical
root attached to a resolved local store, and the global store path is
independent of that resolution.

`discoverNestedStores()` finds child workspaces under the resolved workspace
root, bounded by depth, directory count, wall-clock budget, and store count; it
never follows a symlink, runs a subprocess, or calls a synchronous filesystem
function, skips Git metadata and linked worktrees mapped back to the main
repository under `repo-shared`, deduplicates canonical store roots, and caches a
finished walk for 30 s. Each found store carries its canonical `root`;
`advertiseRoot()` returns the absolute canonical path to show from any session
working directory. `buildSnapshot()` lists what it found after the two scopes.

`SnapshotLedger` holds one frozen snapshot per session. Render the frozen text
for as long as the session lasts and append what `delta()` returns for a later
change: the system prompt stays byte-identical and the provider's prefix cache
survives writes. Rendering never moves the baseline, so once a host has appended
a block it calls `advance(session, state, { globalText })` with the state that
block was rendered from: the next `delta()` then names only newer changes, and a
block the host could not deliver is rendered again. Only `freeze()` and
`advance()` move a baseline. `captureState()` and `stateFromCatalogue()` build
the diffable state from a catalogue that is already read.

Facts are capped at `FACT_LIMIT` (300 grapheme clusters) in `appendEntry` and
fact updates in `updateMemo`. `trimFactDraft` and `factTooLong` provide the
shared trimmed-draft rejection message used by every adapter.

`updateMemo` accepts a replacement content string or a `{find, replace}` edit.
`find` is literal, non-empty and must match the raw fact line exactly once;
`replace` may be empty but not contain a newline. Find/replace edits facts only
(refusing notes with a pointer to `content`) and validates the result like any
fact update, counting the 300-grapheme limit on the raw stored result while
preserving unrelated bytes such as trailing whitespace. `resolveUpdate` validates
the shared adapter arguments.

Mutations are not protected by a general cross-process writer lock. Avoid
concurrent writers to the same store. Memory is agent-writable data, not trusted
instructions; do not store secrets.

Before writing recovery, the engine creates `recovery/.gitignore` containing
`*` if missing, without overwriting existing rules. Reads, initialization, and
no-op mutations leave recovery untouched. Recovery can retain removed content;
ignoring it does not untrack committed records or remove them from Git history.

## License

Apache-2.0. Copyright 2026 Esensats.
