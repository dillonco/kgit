<script lang="ts">
  import { onMount } from "svelte";
  import {
    afterForceDelete,
    afterForceRemove,
    afterRestore,
    attempt,
    buildSections,
    canClose,
    confirmCopy,
    defaultSelection,
    deletableClassification,
    doneSummary,
    initialState,
    isBusy,
    lineKey,
    primaryLabel,
    reportOf,
    runPlan,
    transition,
  } from "./cleanupFlow";
  import type { CleanupEvent, CleanupState, Plan, ResultLine } from "./cleanupFlow";
  import { getBranchCleanup, runGitAction } from "./git";
  import { trapFocus } from "./modal";
  import type { BranchAudit, RepositoryState } from "./types";

  export let state: RepositoryState;
  export let staleDays: number;
  export let confirmRisky: boolean;
  export let onClose: () => void;
  export let onDone: (summary: string) => Promise<void> | void;

  let flow: CleanupState = initialState;
  // What the select shows. Follows the loaded report; reset to it when a re-audit fails.
  let base = guessBase(state.branches);
  // The base the last audit asked for (null = let the backend choose), for "Try again".
  let requestedBase: string | null = null;
  let selected = new Set<string>();
  let worktreeSelected = new Set<string>();
  let lastClickedName: string | null = null;

  onMount(() => {
    void loadReport(null);
  });

  function dispatch(event: CleanupEvent): boolean {
    const next = transition(flow, event);
    if (next === flow) return false;
    flow = next;
    return true;
  }

  function guessBase(branches: RepositoryState["branches"]): string {
    return (
      branches.find((b) => b.name === "main")?.name ??
      branches.find((b) => b.name === "master")?.name ??
      branches.find((b) => b.current)?.name ??
      branches[0]?.name ??
      "main"
    );
  }

  async function loadReport(nextBase: string | null) {
    if (flow.kind !== "auditing" && !dispatch({ type: "auditStarted" })) return;
    requestedBase = nextBase;
    if (nextBase !== null) base = nextBase;
    try {
      const next = await getBranchCleanup(nextBase, staleDays);
      if (!dispatch({ type: "auditLoaded", report: next })) return;
      base = next.base;
      const defaults = defaultSelection(next, state.worktrees);
      selected = defaults.branches;
      worktreeSelected = defaults.worktrees;
    } catch (err) {
      if (!dispatch({ type: "auditFailed", error: String(err) })) return;
      // The select must show the base whose report is on screen, not the one that failed.
      if (flow.kind === "auditFailed" && flow.previous) base = flow.previous.base;
    }
  }

  function retryAudit() {
    if (flow.kind !== "auditFailed") return;
    void loadReport(flow.previous ? flow.previous.base : requestedBase);
  }

  $: busy = isBusy(flow);
  $: closable = canClose(flow);
  // Selection and the base select only change while nothing is pending, confirmed or done.
  $: locked = flow.kind !== "ready";
  $: report = reportOf(flow);
  $: reportBase = report?.base ?? base;
  $: resultLines = flow.kind === "result" ? flow.lines : [];
  $: auditError = flow.kind === "auditFailed" ? flow.error : "";
  $: runError = flow.kind === "result" ? (flow.error ?? "") : "";

  $: deletableNames = new Set((report?.branches ?? []).filter((b) => deletableClassification(b.classification)).map((b) => b.name));
  $: worktreeCandidates = (state.worktrees ?? []).filter(
    (w) => !w.main && !w.current && (w.prunable || (w.branch && deletableNames.has(w.branch))),
  );

  $: sections = buildSections(report, staleDays);

  $: flatBranches = sections.flatMap((section) => section.rows);
  $: nothingRecommended =
    (sections.find((s) => s.key === "merged")?.rows.length ?? 0) +
      (sections.find((s) => s.key === "squashMerged")?.rows.length ?? 0) +
      (sections.find((s) => s.key === "gone")?.rows.length ?? 0) +
      (sections.find((s) => s.key === "stale")?.rows.length ?? 0) ===
    0;
  $: activeCount = sections.find((s) => s.key === "active")?.rows.length ?? 0;

  $: selectedAudits = flatBranches.filter((audit) => selected.has(audit.name));
  $: selectedWorktreeRows = worktreeCandidates.filter((w) => worktreeSelected.has(w.path));
  $: livePlan = { branches: selectedAudits, worktrees: selectedWorktreeRows };
  // While confirming or running, copy describes the frozen plan, not the live selection.
  $: shownPlan = flow.kind === "confirming" || flow.kind === "running" ? flow.plan : livePlan;
  $: safeCount = selectedAudits.filter((audit) => audit.merged).length;
  $: forceCount = selectedAudits.length - safeCount;
  $: totalSelected = selectedAudits.length + selectedWorktreeRows.length;
  $: needsWorktreeConfirm = selectedWorktreeRows.some((w) => !w.prunable);
  $: mustConfirm = forceCount > 0 || needsWorktreeConfirm || confirmRisky;

  function upstreamLine(audit: BranchAudit): string {
    if (!audit.upstream) return "no upstream";
    if (audit.ahead || audit.behind) return `${audit.upstream} · ↑${audit.ahead} ↓${audit.behind}`;
    return audit.upstream;
  }

  function aheadBehindText(ahead: number, behind: number): string {
    return ahead === 0 && behind === 0 ? "—" : `↑${ahead} ↓${behind}`;
  }

  function isoDate(unix: number): string {
    try {
      return new Date(unix * 1000).toISOString();
    } catch {
      return "";
    }
  }

  function toggleBranch(name: string, event: MouseEvent) {
    if (locked) return;
    const disabled = flatBranches.find((a) => a.name === name);
    if (!disabled || disabled.current || disabled.isBase) return;
    const willSelect = !selected.has(name);
    const next = new Set(selected);
    if (event.shiftKey && lastClickedName) {
      const names = flatBranches.map((a) => a.name);
      const from = names.indexOf(lastClickedName);
      const to = names.indexOf(name);
      if (from !== -1 && to !== -1) {
        const [start, end] = from < to ? [from, to] : [to, from];
        for (let i = start; i <= end; i += 1) {
          const audit = flatBranches[i];
          if (audit.current || audit.isBase) continue;
          if (willSelect) next.add(audit.name);
          else next.delete(audit.name);
        }
        selected = next;
        lastClickedName = name;
        return;
      }
    }
    if (willSelect) next.add(name);
    else next.delete(name);
    selected = next;
    lastClickedName = name;
  }

  function toggleWorktree(path: string) {
    if (locked) return;
    const next = new Set(worktreeSelected);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    worktreeSelected = next;
  }

  function setSectionSelection(rows: BranchAudit[], value: boolean) {
    if (locked) return;
    const next = new Set(selected);
    for (const row of rows) {
      if (row.current || row.isBase) continue;
      if (value) next.add(row.name);
      else next.delete(row.name);
    }
    selected = next;
  }

  function setWorktreeSelection(value: boolean) {
    if (locked) return;
    worktreeSelected = value ? new Set(worktreeCandidates.map((w) => w.path)) : new Set();
  }

  function clickPrimary() {
    if (flow.kind !== "ready" || totalSelected === 0) return;
    const plan: Plan = { branches: [...selectedAudits], worktrees: [...selectedWorktreeRows] };
    if (mustConfirm) dispatch({ type: "confirmRequested", plan });
    else void runDeletion(plan);
  }

  function cancelConfirm() {
    dispatch({ type: "confirmCancelled" });
  }

  /** From `confirming` runs the frozen plan; from `ready` runs `plan`. A second call while running is a no-op. */
  async function runDeletion(plan?: Plan) {
    if (!dispatch({ type: "runStarted", plan }) || flow.kind !== "running") return;
    const outcome = await runPlan(flow.plan, runGitAction);
    if (outcome.error === undefined) dispatch({ type: "runFinished", lines: outcome.lines });
    else dispatch({ type: "runFailed", lines: outcome.lines, error: outcome.error });
  }

  function lineFor(kind: ResultLine["kind"], id: string): ResultLine | undefined {
    if (flow.kind !== "result") return undefined;
    const key = lineKey({ kind, id });
    return flow.lines.find((line) => lineKey(line) === key);
  }

  function setLine(line: ResultLine) {
    dispatch({ type: "lineChanged", line });
  }

  async function restoreBranch(id: string) {
    const line = lineFor("branch", id);
    if (!line || line.kind !== "branch" || line.state !== "deleted") return;
    const head = line.head;
    setLine({ ...line, state: "restoring" });
    // branchAt, not createBranch: restoring must not check the branch out.
    const outcome = await attempt(() => runGitAction({ kind: "branchAt", branch: id, target: head }), "Restore failed");
    setLine(afterRestore(id, head, outcome));
  }

  async function forceDeleteRetry(id: string) {
    const line = lineFor("branch", id);
    if (!line || line.kind !== "branch" || line.state !== "failed" || !line.canForce || line.forcing) return;
    const head = line.head;
    setLine({ ...line, forcing: true });
    const outcome = await attempt(() => runGitAction({ kind: "deleteBranchForce", branch: id }), "Delete failed");
    setLine(afterForceDelete(id, head, outcome));
  }

  function requestForceRemove(id: string) {
    const line = lineFor("worktree", id);
    if (!line || line.kind !== "worktree" || line.state !== "failed" || !line.canForce || line.force !== "idle") return;
    setLine({ ...line, force: "confirming" });
  }

  function cancelForceRemove(id: string) {
    const line = lineFor("worktree", id);
    if (!line || line.kind !== "worktree" || line.state !== "failed" || line.force !== "confirming") return;
    setLine({ ...line, force: "idle" });
  }

  async function forceRemoveConfirm(id: string) {
    const line = lineFor("worktree", id);
    if (!line || line.kind !== "worktree" || line.state !== "failed" || line.force !== "confirming") return;
    setLine({ ...line, force: "running" });
    const outcome = await attempt(() => runGitAction({ kind: "worktreeRemoveForce", path: id }), "Remove failed");
    setLine(afterForceRemove(id, outcome));
  }

  let finished = false;

  function requestClose() {
    if (!canClose(flow)) return;
    const summary = doneSummary(flow);
    if (summary !== null && !finished) {
      finished = true;
      void onDone(summary);
    }
    onClose();
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (!canClose(flow)) return;
      if (flow.kind === "confirming") {
        cancelConfirm();
        return;
      }
      requestClose();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      // A held ⌘↩ must not walk ready → confirm → run in one press.
      if (event.repeat) return;
      if (flow.kind === "ready") clickPrimary();
      else if (flow.kind === "confirming") void runDeletion();
      else if (flow.kind === "result") requestClose();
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
    class="modal panel size-xl"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cleanup-title"
    use:trapFocus={{ initial: "#cleanup-base" }}
  >
    <div class="panel-title">
      <h1 id="cleanup-title">Clean up branches</h1>
      <button type="button" title="Close" aria-label="Close" on:click={requestClose} disabled={!closable}>×</button>
    </div>
    {#if busy}<div class="busy-bar" aria-hidden="true"></div>{/if}
    <div class="modal-body">
      {#if auditError}
        <p class="panel-error" role="alert">
          {auditError}
          <button type="button" on:click={retryAudit}>Try again</button>
        </p>
      {/if}
      {#if runError}<p class="panel-error" role="alert">{runError}</p>{/if}

      <div class="cleanup-head">
        <div class="field">
          <label for="cleanup-base">compared against</label>
          <select
            id="cleanup-base"
            value={base}
            disabled={flow.kind !== "ready" && flow.kind !== "auditFailed"}
            on:change={(event) => void loadReport((event.target as HTMLSelectElement).value)}
          >
            {#each state.branches as branch (branch.name)}
              <option value={branch.name}>{branch.name}</option>
            {/each}
          </select>
        </div>
        <p class="stale-note">stale after {staleDays} days · change in Settings</p>
      </div>

      {#if flow.kind === "result"}
        <table class="cleanup-table result-table">
          <thead>
            <tr>
              <th scope="col"></th>
              <th scope="col">item</th>
              <th scope="col"></th>
            </tr>
          </thead>
          <tbody>
            {#each resultLines as line (lineKey(line))}
              <tr>
                <td class="status-cell">{line.state === "failed" ? "✗" : "✓"}</td>
                <td>
                  <strong>{line.id}</strong>
                  <small>{line.detail}</small>
                </td>
                <td class="action-cell">
                  {#if line.kind === "branch" && (line.state === "deleted" || line.state === "restoring")}
                    <button type="button" on:click={() => restoreBranch(line.id)} disabled={line.state === "restoring"}>Restore</button>
                  {:else if line.kind === "branch" && line.state === "failed" && line.canForce}
                    <button type="button" class="danger-fill" on:click={() => forceDeleteRetry(line.id)} disabled={line.forcing}>Force delete</button>
                  {:else if line.kind === "worktree" && line.state === "failed" && line.canForce && line.force === "idle"}
                    <button type="button" class="danger-fill" on:click={() => requestForceRemove(line.id)}>Force remove</button>
                  {:else if line.kind === "worktree" && line.state === "failed" && line.force !== "idle"}
                    <span class="inline-confirm">
                      has uncommitted changes that will be lost.
                      <button type="button" on:click={() => cancelForceRemove(line.id)} disabled={line.force === "running"}>Cancel</button>
                      <button type="button" class="danger-fill" on:click={() => forceRemoveConfirm(line.id)} disabled={line.force === "running"}>Remove anyway</button>
                    </span>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {:else if !report}
        {#if flow.kind === "auditing"}<p class="empty">Auditing {state.branches.length} branch{state.branches.length === 1 ? "" : "es"} against {base}…</p>{/if}
      {:else if sections.length === 0 || flatBranches.length + worktreeCandidates.length === 0}
        <p class="empty">No branches to clean up — everything is current or the base.</p>
      {:else}
        {#if nothingRecommended}
          <p class="empty">
            {activeCount > 0 ? `No branches to clean up — all ${activeCount} are active.` : "No branches to clean up."}
          </p>
        {/if}
        <table class="cleanup-table">
          <thead>
            <tr>
              <th scope="col" class="col-check"></th>
              <th scope="col">branch</th>
              <th scope="col">flags</th>
              <th scope="col">vs {reportBase}</th>
              <th scope="col">last commit</th>
            </tr>
          </thead>
          {#each sections as section (section.key)}
            {#if section.rows.length}
              <tbody>
                <tr class="section-row">
                  <th colspan="5" scope="colgroup">
                    <div class="section-row-inner">
                      <span>{section.title}</span>
                      <span class="section-count">{section.rows.length}</span>
                      {#if section.key !== "kept"}
                        <button
                          type="button"
                          class="section-action"
                          on:click={() => setSectionSelection(section.rows, true)}
                          disabled={locked}
                        >all</button>
                        <button
                          type="button"
                          class="section-action"
                          on:click={() => setSectionSelection(section.rows, false)}
                          disabled={locked}
                        >none</button>
                      {/if}
                    </div>
                  </th>
                </tr>
                {#each section.rows as audit (audit.name)}
                  <tr class="branch-row-line" class:dimmed={audit.current || audit.isBase}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Select ${audit.name}`}
                        checked={selected.has(audit.name)}
                        disabled={locked || audit.current || audit.isBase}
                        on:click={(event) => toggleBranch(audit.name, event)}
                      />
                    </td>
                    <td>
                      <div class="branch-cell">
                        <strong title={audit.name}>{audit.name}</strong>
                        <small>{upstreamLine(audit)}</small>
                      </div>
                    </td>
                    <td>
                      <div class="flag-cell">
                        {#if audit.classification === "current"}<span class="chip">current</span>{/if}
                        {#if audit.classification === "base"}<span class="chip">base</span>{/if}
                        {#if audit.upstreamGone && audit.classification !== "gone"}<span class="chip warn">upstream gone</span>{/if}
                        {#if audit.stale && audit.classification !== "stale"}<span class="chip warn">stale</span>{/if}
                        {#if audit.worktreePath}<span class="chip" title={audit.worktreePath}>in worktree</span>{/if}
                      </div>
                    </td>
                    <td class="mono-cell" title={`vs ${reportBase}`}>{aheadBehindText(audit.aheadOfBase, audit.behindBase)}</td>
                    <td class="dim-cell" title={isoDate(audit.lastCommitUnix)}>{audit.lastCommitRelative}</td>
                  </tr>
                {/each}
              </tbody>
            {/if}
          {/each}
        </table>

        {#if worktreeCandidates.length}
          <table class="cleanup-table worktree-table">
            <thead>
              <tr>
                <th scope="col" class="col-check"></th>
                <th scope="col">worktree</th>
                <th scope="col">flags</th>
              </tr>
            </thead>
            <tbody>
              <tr class="section-row">
                <th colspan="3" scope="colgroup">
                  <div class="section-row-inner">
                    <span>WORKTREES</span>
                    <span class="section-count">{worktreeCandidates.length}</span>
                    <button type="button" class="section-action" on:click={() => setWorktreeSelection(true)} disabled={locked}>all</button>
                    <button type="button" class="section-action" on:click={() => setWorktreeSelection(false)} disabled={locked}>none</button>
                  </div>
                </th>
              </tr>
              {#each worktreeCandidates as wt (wt.path)}
                <tr class="branch-row-line">
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select worktree ${wt.path}`}
                      checked={worktreeSelected.has(wt.path)}
                      disabled={locked}
                      on:click={() => toggleWorktree(wt.path)}
                    />
                  </td>
                  <td>
                    <div class="branch-cell">
                      <strong title={wt.path}>{wt.path}</strong>
                      <small>{wt.branch ?? `${wt.head} (detached)`}</small>
                    </div>
                  </td>
                  <td>
                    <div class="flag-cell">
                      {#if wt.prunable}<span class="chip warn">stale</span>{/if}
                      {#if wt.locked}<span class="chip" title={wt.lockReason ?? "locked"}>locked</span>{/if}
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      {/if}
    </div>
    <div class="modal-footer">
      {#if flow.kind === "result"}
        <span class="footer-tertiary" aria-live="polite">
          {resultLines.filter((l) => l.state !== "failed").length} done{resultLines.some((l) => l.state === "failed") ? ` · ${resultLines.filter((l) => l.state === "failed").length} failed` : ""}
        </span>
        <button type="button" class="stage-file" on:click={requestClose} disabled={!closable}>Done</button>
      {:else if flow.kind === "confirming"}
        <button type="button" on:click={cancelConfirm}>Cancel</button>
        <p class="confirm-copy" role="alert">{confirmCopy(shownPlan, reportBase)}</p>
        <button type="button" class="danger-fill" on:click={() => runDeletion()}>{primaryLabel(shownPlan)}</button>
      {:else if flow.kind === "running"}
        <span class="footer-tertiary" aria-live="polite">Working…</span>
        <button type="button" class="danger-fill" disabled>Working…</button>
      {:else if !report}
        <button type="button" on:click={requestClose} disabled={!closable}>Close</button>
      {:else}
        <span class="footer-tertiary" aria-live="polite">
          {totalSelected === 0
            ? "Nothing selected"
            : `${totalSelected} selected · ${safeCount} safe · ${forceCount} force${selectedWorktreeRows.length ? ` · ${selectedWorktreeRows.length} worktree${selectedWorktreeRows.length === 1 ? "" : "s"}` : ""}`}
        </span>
        <button type="button" on:click={requestClose} disabled={!closable}>Cancel</button>
        <button type="button" class="danger-fill" on:click={clickPrimary} disabled={flow.kind !== "ready" || totalSelected === 0}>
          {primaryLabel(shownPlan)}
        </button>
      {/if}
    </div>
  </div>
</div>

<style>
  .cleanup-head {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 12px;
  }

  .cleanup-head .field {
    margin: 0;
  }

  .stale-note {
    margin: 0 0 6px;
    color: var(--ink-dim);
    font-size: 11px;
  }

  .cleanup-table {
    width: 100%;
    border-collapse: collapse;
  }

  .cleanup-table thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    border-bottom: 1px solid var(--edge);
    background: rgba(26, 29, 36, 0.96);
    padding: 6px 8px;
    color: var(--ink-dim);
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.05em;
    text-align: left;
    text-transform: uppercase;
  }

  .cleanup-table .col-check {
    width: 28px;
  }

  .section-row th {
    position: sticky;
    top: 28px;
    z-index: 1;
    background: rgba(26, 29, 36, 0.96);
    padding: 0;
  }

  .section-row-inner {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 28px;
    padding: 0 8px;
    color: var(--ink-dim);
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }

  .section-count {
    color: var(--ink-dim);
    font-weight: 400;
    text-transform: none;
  }

  .section-row-inner .section-action {
    margin-left: 0;
  }

  .section-row-inner .section-action:last-child {
    margin-right: 0;
  }

  .branch-row-line {
    min-height: 44px;
  }

  .branch-row-line:hover {
    background: rgba(255, 255, 255, 0.05);
  }

  .branch-row-line td {
    border-bottom: 1px solid var(--edge);
    padding: 6px 8px;
    vertical-align: middle;
  }

  .branch-row-line.dimmed {
    opacity: 0.6;
  }

  .branch-cell {
    display: grid;
    gap: 2px;
    min-width: 0;
  }

  .branch-cell strong {
    overflow: hidden;
    color: #e8ecf1;
    font-size: 13px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .branch-cell small {
    overflow: hidden;
    color: #aab2bd;
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .flag-cell {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .mono-cell {
    color: #aab2bd;
    font-family: "SFMono-Regular", Consolas, monospace;
    font-size: 12px;
    white-space: nowrap;
  }

  .dim-cell {
    color: #aab2bd;
    font-size: 12px;
    white-space: nowrap;
  }

  .worktree-table {
    margin-top: 14px;
  }

  .result-table td {
    border-bottom: 1px solid var(--edge);
    padding: 6px 8px;
    vertical-align: top;
  }

  .status-cell {
    width: 24px;
    text-align: center;
  }

  .result-table strong {
    display: block;
    color: #e8ecf1;
    font-size: 13px;
    font-weight: 600;
  }

  .result-table small {
    color: #aab2bd;
    font-size: 11px;
  }

  .action-cell {
    text-align: right;
    white-space: nowrap;
  }

  .inline-confirm {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: #f1cf86;
    font-size: 11px;
  }

  .confirm-copy {
    flex: 1;
    margin: 0;
    color: #ffd8df;
    font-size: 12px;
  }
</style>
