<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { getRefCompare, getRefFileDiff } from "./git";
  import { parseDiffRows } from "./diffRows";
  import DiffTable from "./DiffTable.svelte";
  import {
    fileAfterCompare,
    isEmptyCompare as compareIsEmpty,
    sameQuery,
    type CompareQuery,
  } from "./compareQuery";
  import { dataOf, idle, latestLoader, type Resource } from "./resource";
  import type { Branch, FileDiff, RefCompare } from "./types";

  export let base: string | null;
  export let head: string;
  export let branches: Branch[] = [];
  export let remoteBranches: string[] = [];
  export let tags: string[] = [];
  export let onClose: () => void;
  /** False while a dialog sits on top, so Escape belongs to it. */
  export let escapeEnabled = true;

  // Compare is opened either from the top-bar button (base = null, meaning
  // "use the default base") or by shift-clicking two commits in the graph
  // (base already resolved). Only the former should steal focus into the
  // base input; the latter should land on the file list once it loads.
  const openedViaButton = base === null;
  let initialFocusDone = false;

  // Drafts: what the inputs say. Nothing below reads them except to start a compare.
  let baseInput = base ?? "";
  let headInput = head;
  let threeDot = true;
  let splitDiff = false;
  let leftCollapsed = false;

  // A result remembers the query it answers, so a stale list kept on screen while
  // a newer compare loads (or after it fails) still diffs against its own refs.
  type ShownCompare = { query: CompareQuery; result: RefCompare };
  type FileKey = { query: CompareQuery; path: string };

  /** The query most recently started. */
  let query: CompareQuery | null = null;
  let compare: Resource<ShownCompare> = idle;
  let file: { query: CompareQuery; path: string; diff: Resource<FileDiff> } | null = null;

  const compareLoader = latestLoader(
    async (q: CompareQuery): Promise<ShownCompare> => ({
      query: q,
      result: await getRefCompare(q.base || null, q.head, q.threeDot),
    }),
    (next) => applyCompare(next),
    { keepStale: true },
  );

  const fileLoader = latestLoader(
    (key: FileKey) => getRefFileDiff(key.query.base || null, key.query.head, key.path, key.query.threeDot),
    (next, key) => {
      if (file && file.path === key.path && sameQuery(file.query, key.query)) file = { ...file, diff: next };
    },
  );

  onDestroy(() => {
    compareLoader.cancel();
    fileLoader.cancel();
  });

  let baseInputEl: HTMLInputElement | null = null;
  let fileListEl: HTMLDivElement | null = null;

  let lastKey = "";
  $: {
    const key = `${base ?? ""}::${head}`;
    if (key !== lastKey) {
      lastKey = key;
      baseInput = base ?? "";
      headInput = head;
      clearFile();
      void runCompare();
    }
  }

  $: shown = dataOf(compare);
  $: busy = compare.status === "loading";
  $: error = compare.status === "error" ? compare.error : "";
  $: fileDiff = file?.diff.status === "ready" ? file.diff.data : null;
  $: diffRows = fileDiff?.diff ? parseDiffRows(fileDiff.diff) : [];
  $: addCount = diffRows.filter((row) => row.kind === "add").length;
  $: delCount = diffRows.filter((row) => row.kind === "del").length;
  $: isEmptyCompare = shown != null && compareIsEmpty(shown.result);
  $: summaryText = shown
    ? `${shown.result.ahead || shown.result.behind ? `↑${shown.result.ahead} ↓${shown.result.behind}` : "—"} · ${shown.result.commits.length} ${shown.result.commits.length === 1 ? "commit" : "commits"} · ${shown.result.files.length} ${shown.result.files.length === 1 ? "file" : "files"}`
    : "";

  onMount(() => {
    if (openedViaButton) baseInputEl?.focus();
  });

  function clearFile() {
    fileLoader.cancel();
    file = null;
  }

  function applyCompare(next: Resource<ShownCompare>) {
    compare = next;
    if (next.status !== "ready") return;
    // The open file follows the new result: its diff is reloaded against the new
    // result's query whenever it is still listed (a re-run of the same compare too,
    // since the refs may have moved), otherwise it is closed.
    const path = file?.path ?? null;
    switch (fileAfterCompare(path, next.data.result.files)) {
      case "reload":
        if (path !== null) selectFile(path, next.data.query);
        break;
      case "clear":
        clearFile();
        break;
      case "none":
        break;
    }
  }

  async function runCompare() {
    const q: CompareQuery = { base: baseInput.trim(), head: headInput.trim(), threeDot };
    query = q;
    await compareLoader.load(q);
    if (!initialFocusDone && sameQuery(query, q)) {
      initialFocusDone = true;
      await tick();
      if (!openedViaButton) fileListEl?.querySelector<HTMLButtonElement>("button")?.focus();
    }
  }

  function setThreeDot(value: boolean) {
    if (threeDot === value) return;
    threeDot = value;
    void runCompare();
  }

  function swapRefs() {
    const effectiveBase = baseInput.trim() || shown?.result.base || "";
    if (!effectiveBase || !headInput.trim()) return;
    const nextHead = effectiveBase;
    const nextBase = headInput.trim();
    baseInput = nextBase;
    headInput = nextHead;
    void runCompare();
  }

  function onRefKeydown(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      void runCompare();
    }
  }

  // `shown` is reactive and only catches up at the next flush, so a caller that
  // just applied a result passes its query explicitly.
  function selectFile(path: string, resultQuery: CompareQuery | undefined = dataOf(compare)?.query) {
    if (!resultQuery) return;
    const key: FileKey = { query: resultQuery, path };
    file = { query: key.query, path, diff: { status: "loading" } };
    void fileLoader.load(key);
  }

  function statusLabel(status: string) {
    const map: Record<string, string> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied" };
    return map[status] ?? status;
  }

  function onFileRowKeydown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!fileListEl) return;
    const items = Array.from(fileListEl.querySelectorAll<HTMLButtonElement>("button.commit-file-row"));
    const currentIndex = items.findIndex((el) => el === event.currentTarget);
    if (currentIndex === -1) return;
    event.preventDefault();
    const nextIndex = event.key === "ArrowDown" ? Math.min(items.length - 1, currentIndex + 1) : Math.max(0, currentIndex - 1);
    items[nextIndex]?.focus();
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (!escapeEnabled || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  }

  // Header text reads the started query (or the result on screen), never the drafts.
  $: refBase = query?.base || shown?.result.base || "base";
  $: refHead = query?.head || "head";
</script>

<svelte:window on:keydown={onWindowKeydown} />

<div class="compare-view" style={`--left-w:${leftCollapsed ? "28px" : "280px"}`}>
  <header class="compare-header">
    <div class="compare-refs">
      <input
        id="compare-base"
        list="compare-refs-list"
        aria-label="Base ref"
        placeholder={shown?.result.base ?? "default base"}
        bind:this={baseInputEl}
        bind:value={baseInput}
        on:keydown={onRefKeydown}
      />
      <button class="swap-btn" title="Swap base and head" aria-label="Swap base and head" on:click={swapRefs}>⇄</button>
      <input id="compare-head" list="compare-refs-list" aria-label="Head ref" bind:value={headInput} on:keydown={onRefKeydown} />
    </div>
    <datalist id="compare-refs-list">
      {#each branches as branch (branch.name)}<option value={branch.name}></option>{/each}
      {#each remoteBranches as branch (branch)}<option value={branch}></option>{/each}
      {#each tags as tag (tag)}<option value={tag}></option>{/each}
    </datalist>
    <div class="segmented" role="group" aria-label="Diff mode">
      <button
        class:active={threeDot}
        aria-pressed={threeDot}
        title={`${refBase}...${refHead}`}
        on:click={() => setThreeDot(true)}
      >
        since merge base
      </button>
      <button
        class:active={!threeDot}
        aria-pressed={!threeDot}
        title={`${refBase}..${refHead}`}
        on:click={() => setThreeDot(false)}
      >
        direct
      </button>
    </div>
    <button title="Close compare" aria-label="Close compare" on:click={onClose}>×</button>
  </header>

  <div class="compare-subbar">
    {#if error}
      <span class="compare-summary" aria-live="polite">{shown ? summaryText : "—"}</span>
    {:else if busy && !shown}
      <span class="compare-summary" aria-live="polite">Comparing {query?.base || "default base"}…{query?.head ?? ""}</span>
    {:else}
      <span class="compare-summary" aria-live="polite">
        {summaryText}
        {#if shown?.result.commitsTruncated}<em title="Only the most recent 1000 commits are shown">· truncated</em>{/if}
      </span>
    {/if}
    <div class="file-diff-actions">
      <button title="Unified" class:active={!splitDiff} aria-pressed={!splitDiff} on:click={() => (splitDiff = false)}>▣</button>
      <button title="Split" class:active={splitDiff} aria-pressed={splitDiff} on:click={() => (splitDiff = true)}>▥</button>
    </div>
  </div>

  {#if error}
    <p class="panel-error compare-error" role="alert">{error}</p>
  {/if}

  <div class="compare-left">
    {#if leftCollapsed}
      <button class="collapse-btn" title="Expand list" aria-label="Expand list" on:click={() => (leftCollapsed = false)}>›</button>
    {:else}
      <button class="collapse-btn" title="Collapse list" aria-label="Collapse list" on:click={() => (leftCollapsed = true)}>‹</button>
      {#if isEmptyCompare}
        <p class="empty compare-empty">No differences — {shown?.query.head || shown?.result.head} is up to date with {shown?.result.base}.</p>
      {:else}
        <div class="compare-group">
          <div class="compare-group-head">COMMITS ({shown?.result.commits.length ?? 0})</div>
          {#each shown?.result.commits ?? [] as commit (commit.hash)}
            <div class="compare-commit-row" title={`${commit.subject} — ${commit.shortHash}`}>
              <strong>{commit.subject}</strong>
              <small>{commit.shortHash} · {commit.author} · {commit.relativeDate}</small>
            </div>
          {:else}
            <p class="empty">{busy ? "Loading commits…" : "No commits"}</p>
          {/each}
        </div>
        <div class="compare-group">
          <div class="compare-group-head" id="compare-files-head">FILES ({shown?.result.files.length ?? 0})</div>
          <div class="compare-file-list" role="listbox" aria-labelledby="compare-files-head" bind:this={fileListEl}>
            {#each shown?.result.files ?? [] as change (change.path)}
              <button
                class="commit-file-row"
                role="option"
                class:active={file?.path === change.path}
                title={`${statusLabel(change.status)}: ${change.path}`}
                aria-selected={file?.path === change.path}
                on:click={() => selectFile(change.path)}
                on:keydown={onFileRowKeydown}
              >
                <span class={`status-${change.status.toLowerCase()}`}>{change.status}</span>
                <strong>{change.path}</strong>
              </button>
            {:else}
              <p class="empty">{busy ? "Loading files…" : "No differences"}</p>
            {/each}
          </div>
        </div>
      {/if}
    {/if}
  </div>

  <div class="compare-right">
    {#if isEmptyCompare}
      <!-- Blank on purpose: nothing to review when head is up to date with base. -->
    {:else if !file}
      <p class="empty centered">Select a file to see its diff</p>
    {:else}
      <div class="compare-file-header">
        <span title={file.path}>{file.path}</span>
        {#if fileDiff && !fileDiff.binary && (addCount || delCount)}<em>+{addCount} −{delCount}</em>{/if}
      </div>
      {#if file.diff.status === "error"}
        <p class="panel-error compare-error">{file.diff.error}</p>
      {:else if file.diff.status === "loading"}
        <p class="empty centered">Loading diff…</p>
      {:else if fileDiff?.binary}
        <p class="diff-empty main-empty">No text diff available.</p>
      {:else if fileDiff?.diff}
        <DiffTable rows={diffRows} split={splitDiff} />
      {:else}
        <p class="diff-empty main-empty">No text diff available.</p>
      {/if}
    {/if}
  </div>
</div>

<style>
  .compare-view {
    position: relative;
    display: grid;
    grid-template-rows: 52px 34px minmax(0, 1fr);
    grid-template-columns: var(--left-w, 280px) minmax(0, 1fr);
    height: 100%;
    min-height: 0;
  }

  .compare-header {
    grid-column: 1 / -1;
    grid-row: 1;
    display: flex;
    align-items: center;
    gap: 10px;
    border-bottom: 1px solid var(--edge);
    background: rgba(255, 255, 255, 0.07);
    padding: 0 12px 0 28px;
  }

  .compare-refs {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }

  .compare-refs input {
    width: 200px;
    min-width: 0;
  }

  .swap-btn {
    flex: none;
    min-width: 28px;
    padding: 0;
  }

  .compare-subbar {
    grid-column: 1 / -1;
    grid-row: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    border-bottom: 1px solid var(--edge);
    background: rgba(255, 255, 255, 0.045);
    padding: 0 12px 0 28px;
    color: #aab2bd;
    font-size: 12px;
  }

  .compare-summary em {
    margin-left: 6px;
    color: #f1cf86;
    font-style: normal;
  }

  .compare-error {
    grid-column: 1 / -1;
    margin: 8px 12px 0;
  }

  .compare-left {
    grid-column: 1;
    grid-row: 3;
    position: relative;
    min-height: 0;
    overflow: auto;
    border-right: 1px solid var(--edge);
    padding-top: 28px;
  }

  .collapse-btn,
  .expand-btn {
    position: absolute;
    top: 2px;
    left: 2px;
    min-width: 24px;
    min-height: 24px;
    padding: 0;
    border-color: transparent;
  }

  .compare-empty {
    padding: 12px;
  }

  .compare-group {
    border-bottom: 1px solid var(--edge);
    padding-bottom: 6px;
  }

  .compare-group-head {
    position: sticky;
    top: 0;
    z-index: 1;
    height: 28px;
    display: flex;
    align-items: center;
    padding: 0 10px;
    background: rgba(26, 29, 36, 0.96);
    color: var(--ink-dim);
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }

  .compare-commit-row {
    display: grid;
    gap: 2px;
    min-height: 44px;
    padding: 6px 10px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  }

  .compare-commit-row strong {
    overflow: hidden;
    color: #e8ecf1;
    font-size: 13px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .compare-commit-row small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11px;
  }

  .compare-file-list {
    display: flex;
    flex-direction: column;
  }

  .compare-right {
    grid-column: 2;
    grid-row: 3;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  .compare-file-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    height: 28px;
    flex: none;
    border-bottom: 1px solid var(--edge);
    padding: 0 12px;
    color: #aab2bd;
    font-size: 12px;
  }

  .compare-file-header span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .compare-file-header em {
    flex: none;
    color: var(--ink-dim);
    font-style: normal;
    font-family: "SFMono-Regular", Consolas, monospace;
  }

  .compare-right > :global(.diff-table) {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
  }

  .compare-right > .empty.centered,
  .compare-right > .diff-empty {
    flex: 1 1 auto;
  }
</style>
