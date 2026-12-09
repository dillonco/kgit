<script lang="ts">
  // Rebase UX: "plain" mode is the existing single-shot `git rebase <base>`
  // (still shown as a commit list first, per REVIEW-UX F4-4, so every
  // rebase entry point shows what will be replayed before doing it).
  // "interactive" mode is the narrow first cut: pick / reword / squash /
  // fixup / drop, plus reorder. No edit, no break, no user exec, no
  // autosquash, no --onto with a different upstream. See PLAN.md section 5
  // and REVIEW-UX.md section 6 for the full spec this implements.
  import { onDestroy, onMount, tick } from "svelte";
  import { getRebasePlan, runGitAction, runInteractiveRebase } from "./git";
  import { trapFocus } from "./modal";
  import {
    canClose,
    canStart,
    errorOf,
    firstLiveIndex as firstLive,
    primaryAction as primaryActionFor,
    rowsIssue,
    rowsOf,
    stepsPayload,
    transition,
  } from "./rebaseFlow";
  import type { RebaseEvent, RebaseState } from "./rebaseFlow";
  import { latestLoader } from "./resource";
  import type { Branch, GitResult, RebaseAction, RebasePlan } from "./types";

  export let currentBranch: string;
  export let branches: Branch[] = [];
  export let mode: "interactive" | "plain" = "interactive";
  export let initialBase: string | null = null;
  export let confirmRisky: boolean;
  export let onClose: () => void;
  export let onDone: (result: GitResult, label: string) => Promise<void> | void;

  let flow: RebaseState = { kind: "loading", base: initialBase ?? "" };
  // What the select shows: the base last asked for, then the one the backend resolved.
  let base = initialBase ?? "";
  // onDone hands the panel back to App; never twice.
  let handedOff = false;
  let dialogEl: HTMLDivElement | null = null;
  let firstLoadSettled = false;

  function dispatch(event: RebaseEvent): boolean {
    const next = transition(flow, event);
    if (next === flow) return false;
    flow = next;
    return true;
  }

  // Keyed by base, latest wins: a slow answer for an earlier base cannot land after a later one.
  const loader = latestLoader(
    (key: string) => getRebasePlan(key.trim() ? key : null),
    (next) => {
      if (next.status === "ready") {
        if (dispatch({ type: "loadSucceeded", plan: next.data })) base = next.data.base;
        void focusBaseAfterFirstLoad();
      } else if (next.status === "error") {
        dispatch({ type: "loadFailed", error: next.error });
        void focusBaseAfterFirstLoad();
      }
    },
  );

  // `#rebase-base` is disabled while the first plan loads, so the dialog opens with
  // focus on itself (see trapFocus). Once the plan is in, hand focus to the base
  // select — unless the user has already moved it.
  async function focusBaseAfterFirstLoad() {
    if (firstLoadSettled) return;
    firstLoadSettled = true;
    await tick();
    if (!dialogEl || document.activeElement !== dialogEl) return;
    dialogEl.querySelector<HTMLSelectElement>("#rebase-base:not([disabled])")?.focus();
  }

  $: branchNames = branches.map((branch) => branch.name);
  // `base` can be a full commit hash (opened via "Rebase onto this"), not
  // just a branch name -- never show the raw value in copy, only in the
  // <select>'s value and the actual API calls.
  $: baseLabel = labelFor(base, branchNames);
  $: title = mode === "interactive" ? "Interactive Rebase" : "Rebase";
  $: rows = rowsOf(flow);
  $: editable = flow.kind === "editing";
  $: activeRowIndex = flow.kind === "editing" || flow.kind === "confirming" || flow.kind === "running" ? flow.cursor : 0;
  $: firstLiveIndex = firstLive(rows);
  $: planIssue = rowsIssue(rows);
  $: error = errorOf(flow);
  $: running = flow.kind === "running" || (flow.kind === "succeeded" && flow.undo === "running");
  $: busy = running || (flow.kind === "blocked" && flow.stashing);
  $: closable = canClose(flow);
  $: listPlan = flow.kind === "editing" || flow.kind === "confirming" || flow.kind === "running" ? flow.plan : flow.kind === "loading" ? flow.previous?.plan ?? null : null;
  $: primaryLabel =
    mode === "interactive"
      ? `Rewrite ${rows.length} Commit${rows.length === 1 ? "" : "s"}`
      : `Rebase onto ${baseLabel || "…"}`;
  $: busyLabel = mode === "interactive" ? "Rewriting…" : "Rebasing…";
  $: startable = canStart(flow, mode);

  onMount(() => {
    void loader.load(base);
  });

  onDestroy(() => {
    loader.cancel();
  });

  function labelFor(value: string, names: string[]): string {
    return value && !names.includes(value) ? value.slice(0, 8) : value;
  }

  function loadPlan(nextBase: string) {
    if (!dispatch({ type: "loadStarted", base: nextBase })) return;
    base = nextBase;
    void loader.load(nextBase);
  }

  function retryLoad() {
    if (flow.kind === "loadFailed") loadPlan(flow.base);
  }

  async function stashChanges() {
    if (flow.kind !== "blocked") return;
    const planBase = flow.plan.base;
    if (!dispatch({ type: "stashStarted" })) return;
    try {
      const result = await runGitAction({ kind: "stashCreate", message: "kGit: before rebase" });
      if (!result.ok) {
        dispatch({ type: "stashFailed", error: result.stderr || result.stdout || "Could not stash changes" });
      } else {
        loadPlan(planBase);
      }
    } catch (err) {
      dispatch({ type: "stashFailed", error: String(err) });
    }
  }

  function setAction(index: number, action: RebaseAction) {
    dispatch({ type: "setAction", index, action });
  }

  function moveRow(index: number, direction: -1 | 1) {
    if (!dispatch({ type: "moveRow", index, direction })) return;
    const target = index + direction;
    queueMicrotask(() => focusRow(target));
  }

  function focusRow(index: number) {
    const el = document.querySelectorAll<HTMLElement>(".rebase-row")[index];
    el?.focus();
  }

  function focusRowSelect(index: number) {
    const el = document.querySelectorAll<HTMLElement>(".rebase-row")[index];
    el?.querySelector("select")?.focus();
  }

  function onRowFocus(index: number) {
    dispatch({ type: "setCursor", index });
  }

  function onRowKeydown(event: KeyboardEvent, index: number) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "ArrowUp" && index > 0) {
      event.preventDefault();
      focusRow(index - 1);
    } else if (event.key === "ArrowDown" && index < rows.length - 1) {
      event.preventDefault();
      focusRow(index + 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      focusRowSelect(index);
    }
  }

  function requestStart() {
    if (!dispatch({ type: "startRequested", mode, needsConfirm: mode === "interactive" || confirmRisky })) return;
    if (flow.kind === "running") void run();
  }

  function start() {
    if (dispatch({ type: "startConfirmed", mode })) void run();
  }

  /** Runs the frozen plan of the `running` state; the reducer guarantees there is only one. */
  async function run() {
    if (flow.kind !== "running") return;
    const { plan, rows: steps } = flow;
    const label = primaryLabel;
    try {
      const result =
        mode === "interactive"
          ? await runInteractiveRebase(plan.base, stepsPayload(steps))
          : await runGitAction({ kind: "rebase", target: plan.base });

      if (result.ok) {
        dispatch({
          type: "runSucceeded",
          result,
          label: `Rebased ${plan.commits.length} commit${plan.commits.length === 1 ? "" : "s"} onto ${labelFor(plan.base, branchNames)}`,
        });
      } else {
        // A real conflict leaves `state.rebasing` true; the existing
        // merge/rebase banner + continue/abort own that path, and this
        // panel must not linger over a conflicted tree. Anything else
        // (a hard failure that didn't actually start a rebase) stays
        // in-panel as an inline error, on the freshly read plan, so the
        // user can fix and retry.
        const check: RebasePlan | null = await getRebasePlan(plan.base).catch(() => null);
        if (check?.inProgress) {
          await handOff(result, label);
          return;
        }
        dispatch({ type: "runFailed", error: result.stderr || result.stdout || `${label} failed`, plan: check });
      }
    } catch (err) {
      dispatch({ type: "runFailed", error: String(err), plan: null });
    }
  }

  async function handOff(result: GitResult, label: string) {
    if (handedOff) return;
    handedOff = true;
    await onDone(result, label);
  }

  async function undo() {
    if (!dispatch({ type: "undoStarted" })) return;
    try {
      const result = await runGitAction({ kind: "reset", target: "ORIG_HEAD", mode: "hard" });
      if (result.ok) {
        await handOff(result, `Restored ${currentBranch}`);
      } else {
        dispatch({ type: "undoFailed", error: result.stderr || result.stdout || "Undo failed" });
      }
    } catch (err) {
      dispatch({ type: "undoFailed", error: String(err) });
    }
  }

  function done() {
    if (flow.kind !== "succeeded" || flow.undo === "running") return;
    void handOff(flow.result, flow.label);
  }

  /** ×, Escape and the backdrop. After a successful rebase this refreshes the main window via onDone. */
  function requestClose() {
    if (!canClose(flow)) return;
    if (flow.kind === "succeeded") done();
    else onClose();
  }

  function primaryAction() {
    const action = primaryActionFor(flow);
    switch (action) {
      case "requestStart":
        requestStart();
        return;
      case "start":
        start();
        return;
      case "undo":
        void undo();
        return;
      case "done":
        done();
        return;
      case null:
        return;
    }
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (!canClose(flow)) return;
      if (flow.kind === "confirming") {
        dispatch({ type: "confirmCancelled" });
        return;
      }
      if (flow.kind === "succeeded" && flow.undo === "confirming") {
        dispatch({ type: "undoCancelled" });
        return;
      }
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement) {
        active.blur();
        return;
      }
      requestClose();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      // A held ⌘↩ would otherwise fire start() twice.
      if (event.repeat) return;
      primaryAction();
      return;
    }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      if (event.repeat) return;
      primaryAction();
      return;
    }

    if (mode === "interactive" && flow.kind === "editing" && rows.length) {
      const active = document.activeElement;
      const typing =
        active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement || active instanceof HTMLSelectElement;
      if (!typing) {
        if (event.altKey && event.key === "ArrowUp") {
          event.preventDefault();
          moveRow(activeRowIndex, -1);
          return;
        }
        if (event.altKey && event.key === "ArrowDown") {
          event.preventDefault();
          moveRow(activeRowIndex, 1);
          return;
        }
        const letterActions: Record<string, RebaseAction> = { p: "pick", r: "reword", s: "squash", f: "fixup", d: "drop" };
        const letter = letterActions[event.key.toLowerCase()];
        if (letter && !event.metaKey && !event.ctrlKey) {
          event.preventDefault();
          setAction(activeRowIndex, letter);
        }
      }
    }
  }
</script>

<svelte:window on:keydown={onKey} />

<div
  class="modal-backdrop"
  role="presentation"
  on:click={(event) => event.target === event.currentTarget && requestClose()}
>
  <div
    class="modal panel size-l"
    role="dialog"
    aria-modal="true"
    aria-labelledby="rebase-title"
    bind:this={dialogEl}
    use:trapFocus={{ initial: "#rebase-base" }}
  >
    <div class="panel-title">
      <h1 id="rebase-title">{title}</h1>
      {#if mode === "interactive"}
        <span
          class="chip warn"
          title="Runs git rebase -i with a generated todo; pick/reword/squash/fixup/drop and reorder only."
        >experimental</span>
      {/if}
      <button type="button" title="Close" aria-label="Close" on:click={requestClose} disabled={!closable}>×</button>
    </div>
    {#if busy}<div class="busy-bar" aria-hidden="true"></div>{/if}

    <div class="modal-body">
      {#if error}
        <p class="panel-error" role="alert">
          {error}
          {#if flow.kind === "loadFailed"}<button type="button" on:click={retryLoad}>Try again</button>{/if}
        </p>
      {/if}

      {#if flow.kind !== "succeeded"}
        <div class="field">
          <label for="rebase-base">rebase onto</label>
          <select
            id="rebase-base"
            value={base}
            on:change={(event) => loadPlan(event.currentTarget.value)}
            disabled={!(flow.kind === "editing" || flow.kind === "loadFailed" || (flow.kind === "blocked" && !flow.stashing))}
          >
            {#each branchNames as name}
              <option value={name}>{name}</option>
            {/each}
            {#if base && !branchNames.includes(base)}
              <option value={base}>{base.slice(0, 8)}</option>
            {/if}
          </select>
        </div>

        <div aria-live="polite">
          {#if flow.kind === "loading"}
            <p class="empty">Loading commits since {baseLabel || "…"}…</p>
          {:else if flow.kind === "blocked" && flow.reason === "inProgress"}
            <div class="preflight-banner" role="status">
              A rebase or merge is already in progress — finish or abort it first.
            </div>
          {:else if flow.kind === "blocked" && flow.reason === "dirty"}
            <div class="preflight-banner" role="status">
              Commit or stash your changes before rebasing.
              <button type="button" on:click={stashChanges} disabled={flow.stashing}>Stash Changes</button>
            </div>
          {:else if flow.kind === "blocked" && flow.reason === "empty"}
            <p class="empty">{currentBranch} has no commits that aren't already on {baseLabel}.</p>
          {/if}
        </div>

        {#if listPlan && rows.length > 0}
          <p class="rebase-hint">Oldest first — applied top to bottom onto {labelFor(listPlan.base, branchNames)}</p>
          <div class="rebase-list" role="list">
            {#each rows as row, index (row.hash)}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -- roving tabindex over a role="list"/"listitem" composite (REVIEW-UX.md 6/2.11) is a standard ARIA pattern the linter doesn't recognize. -->
              <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
              <div
                class="rebase-row"
                class:is-drop={row.action === "drop"}
                class:is-fold={row.action === "squash" || row.action === "fixup"}
                role="listitem"
                tabindex={index === activeRowIndex ? 0 : -1}
                aria-label={`Commit ${index + 1} of ${rows.length}: ${row.action}, ${row.subject}`}
                on:focus={() => onRowFocus(index)}
                on:keydown={(event) => onRowKeydown(event, index)}
              >
                <span class="rebase-index">{index + 1}</span>
                {#if mode === "interactive"}
                  <select
                    aria-label={`Action for ${row.shortHash}`}
                    value={row.action}
                    disabled={!editable}
                    on:change={(event) => setAction(index, (event.currentTarget as HTMLSelectElement).value as RebaseAction)}
                  >
                    <option value="pick">pick</option>
                    <option value="reword">reword</option>
                    <option value="squash" disabled={index === firstLiveIndex} title="squash: fold into the commit above and edit the message">squash</option>
                    <option value="fixup" disabled={index === firstLiveIndex} title="fixup: fold into the commit above, discard this message">fixup</option>
                    <option value="drop">drop</option>
                  </select>
                {/if}
                <span class="rebase-hash">{row.shortHash}</span>
                <span class="rebase-subject" title={row.subject}>{row.subject}</span>
                {#if mode === "interactive"}
                  <button
                    type="button"
                    class="row-move"
                    aria-label="Move up"
                    title="Move up (⌥↑)"
                    disabled={!editable || index === 0}
                    on:click={() => moveRow(index, -1)}
                  >↑</button>
                  <button
                    type="button"
                    class="row-move"
                    aria-label="Move down"
                    title="Move down (⌥↓)"
                    disabled={!editable || index === rows.length - 1}
                    on:click={() => moveRow(index, 1)}
                  >↓</button>
                {/if}
              </div>
              {#if mode === "interactive" && (row.action === "reword" || row.action === "squash")}
                <textarea
                  class="rebase-message"
                  aria-label={`Message for ${row.shortHash}`}
                  placeholder={row.action === "squash" ? "Combined message (optional)" : undefined}
                  value={row.message}
                  disabled={!editable}
                  on:input={(event) => dispatch({ type: "setMessage", index, message: event.currentTarget.value })}
                ></textarea>
              {/if}
            {/each}
          </div>
          {#if planIssue}
            <p class="rebase-warn">{planIssue}</p>
          {/if}
        {/if}
      {:else}
        <div class="rebase-result">
          <p>{flow.label}.</p>
          {#if flow.plan.upstream}
            <p class="hint">
              {flow.plan.currentBranch} now diverges from {flow.plan.upstream} — use Force Push (with lease) to update it.
            </p>
          {/if}
        </div>
      {/if}
    </div>

    <div class="modal-footer">
      {#if flow.kind === "succeeded"}
        {#if flow.undo !== "idle"}
          <span class="footer-tertiary">Restore {currentBranch} to where it was before this rebase?</span>
          <button type="button" on:click={() => dispatch({ type: "undoCancelled" })} disabled={running}>Cancel</button>
          <button type="button" class="danger-fill" on:click={undo} disabled={running}>{running ? "Restoring…" : "Undo"}</button>
        {:else}
          <button
            type="button"
            class="footer-tertiary"
            on:click={() => dispatch({ type: "undoRequested" })}
          >Undo</button>
          <button type="button" class="stage-file" on:click={done}>Done</button>
        {/if}
      {:else if flow.kind === "confirming" || (flow.kind === "running" && flow.confirmed)}
        <span class="footer-tertiary">
          {mode === "interactive"
            ? `Rewrite ${rows.length} commits on ${currentBranch}? History changes; the previous state stays available as ORIG_HEAD until your next rebase, merge or reset.`
            : `Rebase ${currentBranch} onto ${baseLabel}? Commits are replayed on top of ${baseLabel}.`}
        </span>
        <button type="button" on:click={() => dispatch({ type: "confirmCancelled" })} disabled={running}>Cancel</button>
        <button
          type="button"
          class={mode === "interactive" ? "danger-fill" : "stage-file"}
          on:click={start}
          disabled={running || !startable}
        >{running ? busyLabel : primaryLabel}</button>
      {:else}
        <button type="button" on:click={requestClose} disabled={!closable}>Cancel</button>
        <button
          type="button"
          class={mode === "interactive" ? "danger-fill" : "stage-file"}
          on:click={requestStart}
          disabled={!startable || flow.kind !== "editing"}
        >{running ? busyLabel : primaryLabel}</button>
      {/if}
    </div>
  </div>
</div>

<style>
  .preflight-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    border: 1px solid #8a6b31;
    border-radius: 10px;
    background: #2d2517;
    color: #ffe9bd;
    padding: 8px 10px;
    font-size: 13px;
  }

  .rebase-hint {
    margin: 0;
    color: var(--ink-dim);
    font-size: 11px;
  }

  .rebase-list {
    display: grid;
    gap: 2px;
  }

  .rebase-row {
    display: grid;
    grid-template-columns: 22px 96px 64px minmax(0, 1fr) 28px 28px;
    align-items: center;
    gap: 8px;
    min-height: 36px;
    padding: 0 6px;
    border-radius: 6px;
  }

  .rebase-row:hover,
  .rebase-row:focus-visible {
    background: rgba(255, 255, 255, 0.05);
  }

  .rebase-row.is-drop {
    opacity: 0.5;
  }

  .rebase-row.is-drop .rebase-subject {
    text-decoration: line-through;
  }

  .rebase-row.is-fold {
    margin-left: 20px;
    padding-left: 8px;
    border-left: 2px solid var(--edge-hi);
  }

  .rebase-index {
    color: var(--ink-dim);
    font-family: "SFMono-Regular", Consolas, monospace;
    font-size: 12px;
  }

  .rebase-hash {
    overflow: hidden;
    color: #aab2bd;
    font-family: "SFMono-Regular", Consolas, monospace;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rebase-subject {
    overflow: hidden;
    color: #e8ecf1;
    font-size: 13px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-move {
    opacity: 0;
    width: 28px;
    height: 28px;
    padding: 0;
  }

  .rebase-row:hover .row-move,
  .rebase-row:focus-within .row-move,
  .row-move:focus-visible {
    opacity: 1;
  }

  .rebase-message {
    box-sizing: border-box;
    width: 100%;
    min-height: 72px;
    margin: 2px 0 6px;
  }

  .rebase-warn {
    margin: 0;
    color: #f1cf86;
    font-size: 11px;
  }

  .rebase-result p {
    margin: 0 0 6px;
    color: #e8ecf1;
    font-size: 13px;
  }

  .rebase-result .hint {
    color: #aab2bd;
    font-size: 12px;
  }
</style>
