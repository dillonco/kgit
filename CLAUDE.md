# kGit

A desktop git client: Tauri 2 + Svelte 5 + TypeScript on the front, Rust on the back. Rust
runs every git operation through the installed `git` (and `gh`) CLI.

## Commands

```sh
npm run dev        # the desktop app (builds Rust)
npm run dev:ui     # the UI in a browser against an in-memory demo repository; no Rust build
npm run check      # everything: tsc, svelte-check, vitest, cargo test
npx tsc --noEmit
npx svelte-check --tsconfig ./tsconfig.json
npx vitest run
cargo test --manifest-path src-tauri/Cargo.toml
```

Run `npm run check` before calling a change done.

## Where things are

- `src/App.svelte` — the app shell: tabs, graph, staging, commit composer, banners.
- `src/lib/*.svelte` — panels and dialogs, lazily mounted by the shell.
- `src/lib/*.ts` — pure logic with a `*.test.ts` beside each module.
- `src/lib/demo.ts` — the demo backend behind `npm run dev:ui`; the UI tests run against it.
- `src-tauri/src/*.rs` — Tauri commands; tests are in-file and use `test_support::TempRepo`.

## Conventions

- **State.** A lifecycle with more than two states is one variable holding a discriminated
  union, moved by a pure `transition(state, event)` in `src/lib/<name>.ts` with a test beside
  it. `switch` over a union ends with `assertNever`. Read
  [docs/state-machines.md](docs/state-machines.md) before adding state, and add a row to its
  catalog when you do.
- **Async.** Apply a result only if it is still wanted: `latestLoader` / `Resource<T>` for
  load-error-data, `latestGuard` for hand-written loaders, `beginLoad` in `App.svelte` for
  anything tied to the open repository.
- **Outcomes.** Functions return whether they succeeded; nothing reads the global `error` or
  `notice` back as a result.
- **Wire types.** The JSON between Rust and the UI only gains optional fields. Mirror every
  change in `src/lib/types.ts` and `src/lib/demo.ts`.
- **Git action kinds** are listed twice, in `src-tauri/src/lib.rs` (`ACTION_KINDS`) and
  `src/lib/actions.ts` (`GIT_ACTION_KINDS`); a test fails if the lists differ.
- **Svelte.** Components are Svelte 5 in legacy mode (`export let`, `$:`, `on:click`). No
  runes, no stores; children take callback props.
- **Rust.** Commands return `Result<T, String>`. A git failure is `Ok(GitResult { ok: false })`;
  `Err` is for validation and preconditions.
- **Tests.** Vitest runs under node: no DOM, no Tauri mocks. Test pure modules directly and
  backend-shaped behaviour through the demo (`vi.resetModules()` + dynamic import).
- **Naming.** Never name another git client in code, comments, commits or docs; say
  "the reference".
