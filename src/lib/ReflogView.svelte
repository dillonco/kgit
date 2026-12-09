<script lang="ts">
  // HEAD's reflog: every commit, checkout, reset and rebase, including
  // commits no branch points at any more, so lost work can be recovered.
  import { onDestroy, onMount } from "svelte";
  import { getReflog } from "./git";
  import { dataOf, idle, latestLoader, type Resource } from "./resource";
  import type { ReflogEntry } from "./types";

  export let onSelect: (hash: string) => void;
  export let onBranch: (hash: string) => void;
  export let onCheckout: (hash: string) => void;
  export let onClose: () => void;

  let entries: Resource<ReflogEntry[]> = idle;
  let filter = "";

  const loader = latestLoader(
    () => getReflog(500),
    (next) => (entries = next),
  );

  function load() {
    void loader.load(undefined);
  }

  $: shown = (dataOf(entries) ?? []).filter((entry) =>
    !filter.trim() || `${entry.action} ${entry.message} ${entry.hash}`.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  onMount(load);
  onDestroy(() => loader.cancel());
</script>

<div class="reflog-view">
  <header class="file-diff-header">
    <div class="file-diff-name"><span>↺</span><strong>Reflog</strong><em class="at-commit">where HEAD has been</em></div>
    <div class="file-diff-actions">
      <input class="reflog-filter" placeholder="Filter" bind:value={filter} aria-label="Filter reflog" />
      <button title="Close reflog" on:click={onClose}>×</button>
    </div>
  </header>
  {#if entries.status === "idle" || entries.status === "loading"}
    <p class="empty centered">Loading reflog…</p>
  {:else if entries.status === "error"}
    <p class="empty centered">{entries.error} <button on:click={load}>Try again</button></p>
  {:else}
    <div class="reflog-list">
      {#each shown as entry (entry.selector)}
        <div class="reflog-row">
          <button class="reflog-main" on:click={() => onSelect(entry.hash)}>
            <span class="reflog-selector">{entry.selector}</span>
            <span class="reflog-action">{entry.action}</span>
            <span class="reflog-message">{entry.message}</span>
            <span class="reflog-date">{entry.relativeDate}</span>
          </button>
          <button class="row-action" title="Create a branch here (recovers lost commits)" on:click={() => onBranch(entry.hash)}>⑂</button>
          <button class="row-action" title="Check out this commit (detached)" on:click={() => onCheckout(entry.hash)}>⇥</button>
        </div>
      {:else}
        <p class="empty centered">No reflog entries.</p>
      {/each}
    </div>
  {/if}
</div>
