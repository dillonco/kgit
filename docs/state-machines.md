# State machines in kGit

This is the catalog of every lifecycle in the app that has a small set of named states, and
the convention for writing a new one. Read it before adding state; add a row when you do.

## Why this exists

An *implicit* state machine is a lifecycle encoded indirectly: several booleans, nullable
fields, timers or status strings that have to be kept in sync by hand (`loading` + `error` +
`data`, four independent "operation in progress" flags, a `busy` boolean shared by nested
operations). The combinations nobody intended are still representable, and they are where
the bugs were: a dialog that could never be closed, a diff shown under another file's
header, an action running in a different repository from the one on screen.

Making the machine *explicit* means one variable, one named state at a time, and one pure
function that says how it moves. That pays off three ways:

- **For users** — impossible states stop being reachable, so the screen and the repository
  agree.
- **For developers** — the states are listed in a type, the transitions are in one function
  with a test beside it, and the compiler points at every place a new state must be handled.
- **For agents** — a reader with no memory of the codebase can find the lifecycle by name,
  read its legal states in one place, and check a change against a node-only test.

## The convention

1. **One variable, one union.** A lifecycle with more than two states is a single variable
   holding a discriminated union — `kind` for flows, `status` for `Resource<T>` — never
   several booleans.
2. **Pure transitions.** Events go through `transition(state, event)` (or `…Reduce`) in
   `src/lib/<name>.ts`, with `src/lib/<name>.test.ts` beside it. Components dispatch events
   and render the state; they do not decide transitions inline.
3. **Exhaustive switches.** A `switch` over a union ends with
   `default: return assertNever(x)` (`src/lib/exhaustive.ts`), so adding a state is a
   compile error until every switch handles it.
4. **Async results are applied only if still wanted.**
   - Load / error / data → `latestLoader` over `Resource<T>` (`src/lib/resource.ts`). It owns
     the request token, the optional debounce and `cancel()`.
   - Hand-written loaders → `latestGuard()`.
   - Anything scoped to the open repository in `App.svelte` → `beginLoad(guard)`, which also
     checks `repoEpoch`.
5. **Operations return their outcome.** Nothing reads the global `error` / `notice` strings
   back as a result. In `App.svelte`, user operations are bracketed by `beginOp()` /
   `endOp()` (a depth counter — only the outermost clears the error), and git mutations are
   mutually exclusive through `mutating`.
6. **Wire types are never reshaped.** The JSON between Rust and the UI only gains optional
   fields. When a wire type is a bag of flags, add a derived view on the TypeScript side
   (`repoOp`, `classifyTarget`, `ghAvailability`, `planIssue`) instead of changing it.
7. **Rust.** A `String` that only ever holds a fixed set of values is a serde enum that
   serialises to the same strings. State spread over several bools is one enum behind one
   function (`operation::detect`).

Components are Svelte 5 in legacy mode (`export let`, `$:`), so state modules export plain
functions and values, not runes. Tests run under node with no DOM and no Tauri mocks, which
is why the logic lives outside the components.

### Adding a machine

- [ ] Name the states and events; write the union and a pure `transition` in
      `src/lib/<name>.ts`.
- [ ] End every `switch` with `assertNever`.
- [ ] Write `src/lib/<name>.test.ts`: each transition, each ignored event, and the bug that
      prompted the machine.
- [ ] The component holds one variable of that type and derives everything else with `$:`.
- [ ] Async work goes through `latestLoader` / `latestGuard`.
- [ ] If it is repository-scoped state in `App.svelte`, reset it in `resetRepoScopedState()`.
- [ ] Add a row to the catalog below.

### Adding a git action kind

1. `src-tauri/src/lib.rs`: add it to `ACTION_KINDS` (between the `action-kinds` markers) and
   add its argv arm in `action_args` or `manage::extended_args`.
2. `src/lib/actions.ts`: add it to `GIT_ACTION_KINDS`, same position.
3. `src/lib/demo.ts`: `runAction` stops compiling until the new kind has a case.
4. `src/lib/actions.git.test.ts` fails if the Rust and TypeScript lists differ.

## Catalog

Status:

- **explicit** — a named union with a pure transition and a test.
- **guarded** — still plain variables, but a token, epoch or guard removes the confirmed
  bugs.
- **implicit** — unchanged; the last column says why and what shape to move to.

### App shell — `src/App.svelte`

| ID | Machine | Status | Module / test | Still implicit: why, and the shape to move to |
|---|---|---|---|---|
| APP-M1 | Commit selection and detail loader | guarded (`detailGuard`, `detailFor`) | — | A `detailPane` union `wip / loading / loaded / failed` with `target: commit \| stash`. A stash is still identified by position, and commits outside the loaded graph get a fabricated node. |
| APP-M2 | Settings draft vs live settings | explicit (`settingsDraft: Settings \| null`) | `settings.ts` / `settings.test.ts` | — |
| APP-M3 | Operation status (`busy` / `error` / `notice`) | guarded (`beginOp`/`endOp` depth, `mutating`, returned outcomes) | `opStatus.ts` / `opStatus.test.ts` | One `runOp(label, fn)` wrapper replacing the begin/end pairs. The notice timer does not re-arm on identical text. |
| APP-M4 | Merge editor lifecycle | guarded (load token, closed on repository switch and when the conflict or its operation ends) | — | `mergeEditor: null / loading / editing{root, file, choices, text, textSource}`. Region choices and manual edits are still two sources of truth: choosing a region rebuilds the text. Needs a product decision. |
| APP-M5 | Center view and file viewer | guarded (`fileGuard`, `auxGuard`, auxiliary data cleared on file change) | — | A `view` union (`launchpad / graph / compare / reflog / prs / commitFile / worktreeFile{aux}`); about 30 read sites and no component tests. Left over: launchpad lives in two variables, `fileViewMode` is sticky, `selectedFile` is a copied snapshot, an open diff is not reloaded by a full refresh. |
| APP-M6 | Amend / commit composer | explicit | `composer.ts` / `composer.test.ts` | — |
| APP-M7 | Early conflict detection | explicit | `conflictWatch.ts` / `conflictWatch.test.ts` | — |
| APP-M8 | Overlays, dropdowns, shortcut gating | guarded (`overlayOpen`, `selfKeyedOverlay`, `openDropdown`, single-layer Escape) | — | A `modal` union and a `dropdown` union replacing 13 flags (about 75 assignment sites). |
| APP-M9 | Repository session: tabs, state, backend root | guarded (serialised opens via `queueOpen`, `repoEpoch`, `resetRepoScopedState`) | — | `session: none / opening / open / failed`; closing a tab does not close the repository; backend commands resolve the root when they run instead of taking it as an argument. |
| APP-M10 | Live refresh queue and auto-fetch | explicit | `live.ts` / `live.test.ts` | — |
| APP-M11 | Graph paging and virtual scroll | guarded (`paging: idle / loading / failed`, `pagingGuard`) | — | Scroll position is not restored after leaving the graph; a refresh past 20,000 loaded commits truncates. |
| APP-M12 | In-progress git operation | explicit | `repoOp.ts` / `repoOp.test.ts`; Rust `operation.rs` | — |
| APP-M13 | Diff hunk and line selection | guarded (hunk clamped, toolbar only in the diff view) | — | `diffSelection{diffKey, hunk, lines, anchor}` reset in one place. |
| APP-M14 | AI operation slot | explicit (typed `aiWorking` with its target) | — | `aiInfo` as `Resource<AiStatus>`: "not loaded", "failed" and "no key" are still one `null`. |
| APP-M15 | Confirmation protocol | implicit (only the double prompt on rebase-onto was fixed) | — | Policy decision: a pure `confirmationFor(action, settings)` in one place. Today delete-branch bypasses the prompt and several destructive kinds are unprompted. |
| APP-M16 | Pull-request cache | explicit (`prCache: {root, prs} \| null`) | — | — |
| APP-M17 | Search / filter mode | implicit | — | Behaviour decision: one query string drives four filters. Split `refFilter` from `graphSearch`. |
| APP-M18 | Ref drag and drop | implicit | — | `drag: null / {source, over}`. Low value. |
| APP-M19 | Undo / redo stack | explicit | `undo.ts` / `undo.test.ts` | Inverse actions target the 7-character HEAD. |
| APP-M20 | Context menu, create-PR target, repo-settings tab | fine as is (nullable payloads) | — | — |
| APP-M21 | Startup | implicit | — | There is no booting state; the empty shell renders until the first open resolves. |

### Components — `src/lib/*.svelte`

| ID | Machine | Status | Module / test | Still implicit |
|---|---|---|---|---|
| CMP-A1 | Cleanup session flow | explicit | `cleanupFlow.ts` / `cleanupFlow.test.ts` | — |
| CMP-A2 | Cleanup result rows (restore, force delete, force remove) | explicit (`ResultLine` union) | same | — |
| CMP-A3 | Cleanup selection | implicit, by design | — | A shift-range anchor; not worth a machine. |
| CMP-B1 | Rebase panel flow | explicit | `rebaseFlow.ts` / `rebaseFlow.test.ts` | — |
| CMP-B2 | Rebase row cursor and shortcuts | explicit (part of `editing`) | same | — |
| CMP-C1 | Compare query loader | explicit | `compareQuery.ts` / `compareQuery.test.ts`, `resource.ts` | — |
| CMP-C2 | Compare file-diff loader | explicit | same | — |
| CMP-D1 | Clone: gh status and tab auto-switch | explicit (`GhAvailability`) | `cloneUtils.ts` / `gh.test.ts` | — |
| CMP-D2 | Clone: repository list | explicit (`Resource`, stale-while-revalidate) | `resource.ts` | The cache is not keyed by gh account. |
| CMP-D3 | Clone: source-change latch | explicit (`sourceKey`) | `cloneUtils.ts` / `gh.test.ts` | — |
| CMP-D4 | Clone: fork parent / upstream | explicit | `resource.ts` | — |
| CMP-D5 | Clone: remote-branches loader | explicit | `resource.ts` | — |
| CMP-D6 | Clone: destination check | explicit (`Destination`, `classifyTarget`) | `cloneUtils.ts` / `gh.test.ts` | — |
| CMP-D7 | Clone: run and cancel | explicit | `cloneFlow.ts` / `cloneFlow.test.ts` | — |
| CMP-D8 | Clone: on-disk markers | explicit | `resource.ts` | — |
| CMP-E1 | Repo picker popover and cursor | explicit (`Picker`, key-based cursor) | `cloneUtils.ts` / `gh.test.ts` | The popover is not re-placed on layout shift. |
| CMP-E2 | Repo picker avatar fallback | fine as is | — | — |
| CMP-F1 | Repo settings: config, working, drafts | explicit for the load, guarded for drafts | `resource.ts` | Per-form draft and dirty state is still hand-kept. |
| CMP-G1 | Pull requests view tabs | explicit (one `Resource` per tab) | `resource.ts` | — |
| CMP-H1 | Launchpad PR load | explicit | `resource.ts` | — |
| CMP-H2 | Launchpad bulk run | explicit (`idle / running / done`) | — | — |
| CMP-H3 | Launchpad editor draft | fine as is (nullable payload) | — | — |
| CMP-H4 | Launchpad summaries | guarded | — | — |
| CMP-I1 | Create PR prefill | guarded (`touched`) | — | — |
| CMP-I2 | Create PR submit | explicit (`idle / working / failed`) | — | — |
| CMP-J1 | Command palette and context-menu cursors | implicit | — | An index cursor over a list that can change; use a key-based cursor as the repo picker does. |
| CMP-K1 | Reflog load | explicit | `resource.ts` | — |
| CMP-L | Modal keyboard ownership | guarded (each dialog owns its keys, `event.repeat` ignored, `escapeEnabled`) | — | A `modalStack` with a shared key action. Needs a DOM test environment. |
| CMP-M1 | `hoverExpand` timer and float | implicit | `hoverExpand.ts` | `idle / pending / shown` with one `set(next)`. No confirmed bug. |
| CMP-M2 | `trapFocus` focus restore | guarded (falls back when the initial target is disabled) | `modal.ts` | No modal stack: nested modals closed out of order lose focus. |

### TypeScript modules — `src/lib/*.ts`

| ID | Machine | Status | Module / test | Still implicit |
|---|---|---|---|---|
| TS-1 | Repository operation in progress | explicit | `repoOp.ts`; `types.ts` `operation` | — |
| TS-2 | `GitAction` envelope | kind explicit, payload implicit | `actions.ts` / `actions.test.ts`, `actions.git.test.ts` | A per-kind payload union. `path`, `branch`, `target`, `message` and `mode` mean different things per kind (about 165 literal sites). |
| TS-3 | Undo / redo stack | explicit (`historyReduce`, `canApply`) | `undo.ts` / `undo.test.ts` | — |
| TS-4 | Live refresh subscription and queue | explicit (`liveReduce`) | `live.ts` / `live.test.ts` | — |
| TS-5 | Clone lifecycle | explicit | `cloneFlow.ts`; Rust `CloneGuard` / `CloneOutcome` | `CloneProgress.phase` is open-ended by nature. |
| TS-6 | Demo backend repository state | operation explicit, rest implicit | `demo.ts` / `demo.test.ts` | The checked-out branch has three encodings, HEAD is not modelled, stash-pop duplicates rows, and the demo can never pause a rebase. |
| TS-7 | Update-check lifecycle | implicit | `updates.ts` | `disabled / checking / upToDate / checkFailed / available / downloading / relaunchFailed`. Needs the Tauri plugins; cannot run in the demo. |
| TS-8 | Conflict-marker parser and `ConflictChoice` | implicit (already a union; scanner flags) | `conflicts.ts` / `patch.test.ts` | The round-trip is not exact for custom base labels or CRLF; a `=======` line inside "ours" ends the section early. Keep the structure and store the raw marker lines. |
| TS-9 | Runtime mode (`hasTauri` / `isDemo` / dev) | implicit | `git.ts`, `main.ts`, `updates.ts` | One exported `runtime: "native-release" \| "native-dev" \| "browser-demo"`. |
| TS-10 | Repo-list cache | implicit | `cloneUtils.ts` | No "known absent" state; not keyed by account. |
| TS-11 | Wire types that are bags of flags | partly (classification, rebase action, protocol and operation narrowed) | `types.ts` | Candidates for derived views with the wire unchanged: `Branch` tracking, `Worktree`, `FileDiff`, `ConflictFile`, `ConflictCheck`, `RepoConfig` LFS and sparse, `Submodule.status`, `Signature.status`, `PullRequest.review` / `checks`, `CommitFileChange.status`, `RepoSummary`, `MenuItem`, `DiffRow.kind`. |

### Backend — `src-tauri/src`

| ID | Machine | Status | Module / test | Still implicit |
|---|---|---|---|---|
| RS-1 | Operation in progress | explicit (`Operation`, `detect`, continue / abort / skip kinds) | `operation.rs` | Bisect is not modelled (it cannot be started in the app); a squash-merge conflict leaves no marker. |
| RS-2 | Open-repository session: root, watcher, maintenance | guarded (`open_root` validates before storing; the watcher is installed only for the root that is still open) | `lib.rs` `state_tests`, `watch.rs` | `enum Session { Closed, Open { root, watcher } }` behind one mutex; commands taking a root. |
| RS-3 | Clone lifecycle | explicit (`CloneGuard`, `CloneOutcome`, `CancelPhase`) | `clone.rs` | `CloneTarget` is four bools on the wire; the view is `classifyTarget` on the TypeScript side. |
| RS-4 | Interactive rebase flow | step actions explicit, outcome implicit | `rebase.rs` | `RebaseOutcome { Completed, StoppedOnConflict, StoppedOnExecFailure, FailedToStart }`. A failed reword `exec` is skipped by continue. |
| RS-5 | `GitAction` command | kind list explicit, dispatch implicit | `lib.rs` `ACTION_KINDS` | `enum ActionKind` and one `Plan { args, stdin, env, path_rule }`; `PullMode`. |
| RS-6 | Branch cleanup classification | explicit (`Classification`) | `cleanup.rs` | `is_base` is a name-equality check. |
| RS-7 | gh availability and auth | explicit internally (`GhAuth`, `Protocol`) | `gh.rs` | Probed again on every call. |
| RS-8 | AI key status and request lifecycle | key source explicit, request implicit | `ai.rs` | No cancel; a request can hold a command thread for its full timeout. |
| RS-9 | Multi-step sagas flattened into `GitResult` | auto-stash guarded, pull implicit | `manage.rs`, `lib.rs` | `AutostashOutcome`, `PullMode`; `launch_tool` does not reap its child; callers branch on raw exit codes. |
| RS-10 | Background maintenance | implicit | `maintenance.rs` | `HashMap<common_dir, Run>`: failed runs are never retried, and each linked worktree is a separate key over one object store. |
| RS-11 | Small bool-sets and string enums on the wire | implicit | — | `ConflictCheck`, `Submodule.status`, `Signature.status`, `RepoConfig.identity_scope`, `PullRequest.*`, the `"unborn"` HEAD sentinel, the `Branch` tracking tuple, `Worktree` flags, `RepoSummary`, and string-mode or bool parameters (`apply_hunk(mode)`, `open_external(reveal)`, …). |
