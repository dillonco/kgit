<script lang="ts">
  // Clone dialog: pick where to clone to, then a repository from every repo
  // the `gh` account can reach (grouped by owner, searchable), or any URL.
  // The clone streams progress and can be stopped; the destination is
  // checked before the Clone button is offered.
  import { tick } from "svelte";
  import {
    cancelClone,
    cloneRepository,
    existingCheckouts,
    ghRepoList,
    ghRepoParent,
    ghStatus,
    inspectCloneTarget,
    listRemoteBranches,
    openTerminal,
    pickRepositoryFolder,
  } from "./git";
  import { trapFocus } from "./modal";
  import { cloneReduce, settlePendingClone, type CloneEvent, type CloneRun } from "./cloneFlow";
  import {
    cacheRepoList,
    cachedRepoList,
    destinationBlocksClone,
    destinationFor,
    ghAvailability,
    githubCloneUrl,
    joinPath,
    lastCloneParent,
    rememberCloneParent,
    resolveCloneUrl,
    sourceKey,
    splitPath,
    suggestClonePath,
    type GhAvailability,
  } from "./cloneUtils";
  import { dataOf, errorOf, idle, isLoading, latestGuard, latestLoader, type Resource } from "./resource";
  import RepoPicker from "./RepoPicker.svelte";
  import type { CloneTarget, GhRepo, RemoteBranches, RepositoryState } from "./types";

  export let clonePath: string;
  export let onClose: () => void;
  export let onCloned: (state: RepositoryState) => void | Promise<void>;
  export let onOpenExisting: (path: string) => void | Promise<void>;
  export let showAvatars = true;

  // `gh_status` and `gh_repo_list` are fired together so the repo list fetch
  // does not delay the quick status check. The tab defaults to GitHub
  // optimistically; it flips to URL once, when status first resolves to
  // anything but ready, and never auto-switches after that.
  let activeTab: "github" | "url" = "github";
  let gh: GhAvailability = { kind: "checking" };
  let autoSwitched = false;
  const statusGuard = latestGuard();

  // Stale-while-revalidate: the cached list shows at once while a fresh one loads.
  const cachedRepos = cachedRepoList();
  let repoList: Resource<GhRepo[]> = cachedRepos ? { status: "ready", data: cachedRepos } : idle;
  let onDisk = new Set<string>();

  let selectedRepo: GhRepo | null = null;
  let urlValue = "";

  let parentDir = lastCloneParent() || clonePath;
  let folderName = "";
  let lastSourceKey = "";

  let optionsOpen = false;
  let branch = "";
  let shallow = false;
  let submodules = false;
  let addUpstream = true;
  // Keyed by the fork it was asked for, so a late answer can never apply to another source.
  let forkParent: { for: string; parent: Resource<string | null> } | null = null;
  let branchList: Resource<RemoteBranches> = idle;
  let branchesFor = "";

  let targetCheck: { path: string; result: Resource<CloneTarget> } = { path: "", result: idle };

  let run: CloneRun = { kind: "idle" };
  let lastFormKey = "";
  // A Clone asked for while the destination check was running: the form (tab, source,
  // path) it was asked for. It runs once the check answers, if the answer allows a clone.
  let pendingCloneFor: string | null = null;

  const repoLoader = latestLoader(
    () => ghRepoList(),
    (next) => {
      // The seeded cache is not this loader's own result, so carry it as `stale` here.
      const shown = dataOf(repoList);
      if ((next.status === "loading" || next.status === "error") && next.stale === undefined && shown) {
        repoList = { ...next, stale: shown };
      } else {
        repoList = next;
      }
      if (next.status !== "ready") return;
      cacheRepoList(next.data);
      // Point the selection at the fresh object; same repository, so not a new selection.
      const key = selectedRepo?.nameWithOwner;
      if (key) selectedRepo = next.data.find((repo) => repo.nameWithOwner === key) ?? selectedRepo;
    },
    { keepStale: true },
  );

  const forkLoader = latestLoader(ghRepoParent, (parent, key: string) => (forkParent = { for: key, parent }));

  // Typed URLs wait for typing to pause; a picked repository loads at once.
  function setBranches(next: Resource<RemoteBranches>, url: string) {
    branchList = next;
    branchesFor = url;
  }
  const typedBranchLoader = latestLoader(listRemoteBranches, setBranches, { debounceMs: 450 });
  const pickedBranchLoader = latestLoader(listRemoteBranches, setBranches);

  const targetLoader = latestLoader(
    inspectCloneTarget,
    (result, path: string) => {
      targetCheck = { path, result };
      void settlePending();
    },
    { debounceMs: 150 },
  );

  const onDiskLoader = latestLoader(
    async ({ list, parent }: { list: GhRepo[]; parent: string }) => {
      const paths = list.map((repo) => joinPath(parent, repo.name));
      const existing = new Set(await existingCheckouts(paths));
      return new Set(list.filter((_, i) => existing.has(paths[i])).map((repo) => repo.nameWithOwner));
    },
    (next) => {
      if (next.status === "ready") onDisk = next.data;
    },
    { debounceMs: 200 },
  );

  // Attached to the root element: nothing may land after the dialog is gone.
  function cancelLoadsOnDestroy(_node: HTMLElement) {
    return {
      destroy() {
        pendingCloneFor = null;
        statusGuard.invalidate();
        repoLoader.cancel();
        forkLoader.cancel();
        typedBranchLoader.cancel();
        pickedBranchLoader.cancel();
        targetLoader.cancel();
        onDiskLoader.cancel();
      },
    };
  }

  loadStatus(false);
  loadRepos();

  function loadStatus(thenRepos: boolean) {
    const current = statusGuard.begin();
    gh = { kind: "checking" };
    ghStatus()
      .then((result) => ghAvailability(result))
      .catch((err): GhAvailability => ({ kind: "failed", error: String(err).replace(/^Error: /, "") }))
      .then((next) => {
        if (!current()) return;
        gh = next;
        if (gh.kind === "ready") {
          if (thenRepos) loadRepos();
        } else if (!autoSwitched) {
          autoSwitched = true;
          switchToUrlTab();
        }
      });
  }

  // The picker had focus; move it somewhere that still exists.
  async function switchToUrlTab() {
    activeTab = "url";
    await tick();
    const active = document.activeElement;
    if (!active || active === document.body || !document.querySelector(".clone-dialog")?.contains(active)) {
      document.getElementById("clone-url")?.focus();
    }
  }

  function loadRepos() {
    // Listing needs a working, signed-in gh; while the first status check runs it is fired optimistically.
    if (gh.kind !== "ready" && gh.kind !== "checking") return;
    void repoLoader.load(undefined);
  }

  function retry() {
    loadStatus(true);
  }

  async function handleOpenTerminal() {
    try {
      await openTerminal();
    } catch {
      // Best-effort convenience affordance; nothing meaningful to show if
      // the platform has no terminal to open (e.g. the browser demo).
    }
  }

  $: status = gh.kind === "ready" ? gh.status : null;
  $: repos = dataOf(repoList) ?? [];
  $: reposLoading = isLoading(repoList) && !repos.length;
  $: reposRefreshing = isLoading(repoList) && repos.length > 0;
  $: reposError = errorOf(repoList);

  // Mark repos that already have a checkout under the chosen folder.
  $: void onDiskLoader.load({ list: repos, parent: parentDir });

  $: resolvedUrl = resolveCloneUrl(urlValue, status?.protocol);
  $: sourceUrl =
    activeTab === "github"
      ? selectedRepo
        ? status?.protocol === "ssh"
          ? selectedRepo.sshUrl
          : selectedRepo.url
        : ""
      : resolvedUrl;
  $: sourceLabel = activeTab === "github" ? (selectedRepo?.nameWithOwner ?? "") : resolvedUrl;

  // The folder name follows the chosen repository; choosing a different
  // repository resets it (and the per-repo branch). Edits stick until then,
  // including across a re-spelling of the same repository (https ⇄ ssh).
  $: onSourceChange(sourceKey(activeTab, selectedRepo, resolvedUrl), sourceUrl);

  function onSourceChange(key: string, url: string) {
    if (key === lastSourceKey) return;
    lastSourceKey = key;
    folderName = url ? splitPath(suggestClonePath(url, "/")).name : "";
    branch = "";
  }

  $: currentPath = joinPath(parentDir, folderName);

  // Forks: ask GitHub which repository this one came from.
  $: watchForkParent(selectedRepo);

  function watchForkParent(repo: GhRepo | null) {
    if (!repo?.isFork) {
      forkLoader.cancel();
      forkParent = null;
      return;
    }
    if (forkParent?.for === repo.nameWithOwner) return;
    void forkLoader.load(repo.nameWithOwner);
  }

  // Only a GitHub-tab clone of the very fork that was looked up gets its parent as `upstream`.
  $: upstreamParent =
    activeTab === "github" &&
    selectedRepo &&
    forkParent?.for === selectedRepo.nameWithOwner &&
    forkParent.parent.status === "ready"
      ? forkParent.parent.data
      : null;

  // Branches load only once Options is open, so browsing costs nothing.
  $: scheduleBranches(optionsOpen, sourceUrl);

  function scheduleBranches(open: boolean, url: string) {
    if (!url || (!open && branchList.status !== "ready")) {
      // Nothing to show (or an unfinished load nobody is looking at): drop it.
      typedBranchLoader.cancel();
      pickedBranchLoader.cancel();
      branchList = idle;
      branchesFor = "";
      return;
    }
    if (!open || url === branchesFor) return;
    const [use, other] =
      activeTab === "url" ? [typedBranchLoader, pickedBranchLoader] : [pickedBranchLoader, typedBranchLoader];
    other.cancel();
    void use.load(url);
  }

  $: remoteBranches = branchList.status === "ready" && branchesFor === sourceUrl ? branchList.data : null;
  $: branchesLoading = isLoading(branchList) && branchesFor === sourceUrl;
  $: branchesError = branchesFor === sourceUrl ? errorOf(branchList).replace(/^Error: /, "") : "";

  // Check the destination shortly after it stops changing.
  $: checkTarget(currentPath);

  function checkTarget(path: string) {
    if (!path) {
      targetLoader.cancel();
      targetCheck = { path: "", result: idle };
      return;
    }
    void targetLoader.load(path);
  }

  $: destination = destinationFor(currentPath, targetCheck, sourceUrl);

  $: busy = run.kind === "cloning";
  $: stopping = run.kind === "cloning" && run.stopRequested;
  $: progress = run.kind === "cloning" ? run.progress : null;
  $: cloneNotice = run.kind === "stopped" ? "Clone stopped. Nothing was left behind." : "";

  // A failure or stop notice belongs to the source and folder it was about.
  $: dismissOnEdit(`${sourceUrl}\n${currentPath}`);

  function dismissOnEdit(formKey: string) {
    if (formKey === lastFormKey) return;
    lastFormKey = formKey;
    dispatch({ type: "dismissed" });
  }

  function dispatch(event: CloneEvent) {
    run = cloneReduce(run, event);
  }

  // Everything a clone needs apart from the destination check's answer.
  $: cloneFormReady =
    !busy && Boolean(currentPath) && Boolean(sourceUrl) && (activeTab === "url" || Boolean(status?.authenticated));
  $: canClone = cloneFormReady && !destinationBlocksClone(destination);
  // The form a pending Clone must still match: any edit of the source, folder or tab drops it.
  $: pendingKey = `${activeTab}\n${sourceUrl}\n${currentPath}`;
  $: dropPendingOnEdit(pendingKey);
  // Keyed, so a stale `pendingCloneFor` (edited away this very flush) never reads as pending.
  $: clonePending = pendingCloneFor !== null && pendingCloneFor === pendingKey && destination.kind === "checking";
  // While the check runs, Clone stays clickable so the request registers; it then waits.
  $: primaryEnabled =
    destination.kind === "sameRepo"
      ? !busy
      : canClone || (cloneFormReady && destination.kind === "checking" && !clonePending);
  $: primaryLabel = busy
    ? "Cloning…"
    : clonePending
      ? "Checking…"
      : destination.kind === "sameRepo"
        ? "Open Repository"
        : "Clone";

  function dropPendingOnEdit(key: string) {
    if (pendingCloneFor !== null && pendingCloneFor !== key) pendingCloneFor = null;
  }

  // The destination check answered: run a waiting Clone if the answer allows one.
  // Waits a tick so `destination` and the form state reflect the answer.
  async function settlePending() {
    if (pendingCloneFor === null) return;
    await tick();
    if (pendingCloneFor === null) return;
    if (pendingCloneFor !== pendingKey) {
      pendingCloneFor = null;
      return;
    }
    const next = settlePendingClone(destination);
    if (next === "wait") return;
    pendingCloneFor = null;
    // An existing checkout or a blocked folder is only shown, never acted on unseen.
    if (next === "clone" && canClone) startClone();
  }

  function selectRepo(repo: GhRepo) {
    selectedRepo = repo;
  }

  async function useInUrlTab(ref: string) {
    urlValue = ref;
    activeTab = "url";
    await tick();
    document.getElementById("clone-url")?.focus();
  }

  async function chooseFolder() {
    if (busy) return;
    const picked = await pickRepositoryFolder("Choose where to clone to").catch(() => null);
    if (!picked) return;
    parentDir = picked.replace(/\/+$/, "") || "/";
  }

  function primaryAction() {
    if (!primaryEnabled) return;
    if (destination.kind === "sameRepo") {
      // The typed path may start with `~`; the backend's expanded path is the one that opens.
      void onOpenExisting(destination.resolvedPath);
      return;
    }
    if (destination.kind === "checking") {
      // Never clone before the check answers; remember the request instead of dropping it.
      pendingCloneFor = pendingKey;
      return;
    }
    startClone();
  }

  function startClone() {
    const upstreamUrl = upstreamParent && addUpstream ? githubCloneUrl(upstreamParent, status?.protocol) : null;
    performClone(sourceUrl, currentPath, sourceLabel, parentDir, upstreamUrl);
  }

  // Everything about the run is captured at the start; later form edits cannot change it.
  async function performClone(url: string, path: string, label: string, parent: string, upstreamUrl: string | null) {
    dispatch({ type: "started", label, path, parent });
    try {
      const nextState = await cloneRepository(
        {
          url,
          path,
          branch: branch.trim() || null,
          depth: shallow ? 1 : null,
          recurseSubmodules: submodules,
          upstreamUrl,
        },
        (update) => dispatch({ type: "progress", progress: update }),
      );
      rememberCloneParent(parent);
      await onCloned(nextState);
      dispatch({ type: "resolved" });
    } catch (err) {
      dispatch({ type: "rejected", error: String(err).replace(/^Error: /, "") });
      // The folder may have been created and removed; re-check it.
      checkTarget(currentPath);
    }
  }

  async function stopClone() {
    if (run.kind !== "cloning" || run.stopRequested) return;
    dispatch({ type: "stopRequested" });
    const accepted = await cancelClone().catch(() => false);
    if (!accepted) dispatch({ type: "stopIgnored" });
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    const primaryChord = (event.metaKey || event.ctrlKey) && event.key === "Enter";
    if (primaryChord) {
      event.preventDefault();
      // A held chord auto-repeats; only the first press confirms.
      if (!event.repeat) primaryAction();
      return;
    }
    if (event.key === "Enter") {
      const el = event.target as HTMLElement | null;
      if (el && el.tagName === "INPUT" && (el as HTMLInputElement).type === "text") {
        event.preventDefault();
        if (!event.repeat) primaryAction();
      }
      return;
    }
    if (event.key === "Escape") {
      if (busy) return;
      event.preventDefault();
      onClose();
    }
  }

  $: githubReady = gh.kind === "ready";
  $: branchPlaceholder = remoteBranches?.defaultBranch ?? selectedRepo?.defaultBranch ?? null;
  $: optionsSummary = [branch.trim() && `branch ${branch.trim()}`, shallow && "shallow", submodules && "submodules"]
    .filter(Boolean)
    .join(" · ");
</script>

<svelte:window on:keydown={onKey} />

<div
  class="modal-backdrop"
  role="presentation"
  use:cancelLoadsOnDestroy
  on:click={(event) => event.target === event.currentTarget && !busy && onClose()}
>
  <div
    class="modal panel size-m clone-dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="clone-title"
    use:trapFocus={{ initial: "#repo-picker" }}
  >
    <div class="panel-title">
      <h1 id="clone-title">Clone Repository</h1>
      <button type="button" title="Close" aria-label="Close" on:click={onClose} disabled={busy}>×</button>
    </div>
    <div class="modal-body">
      <div class="segmented clone-tabs" role="tablist" aria-label="Clone source">
        <button
          type="button"
          role="tab"
          id="tab-github"
          aria-selected={activeTab === "github"}
          aria-controls="clone-form"
          class:active={activeTab === "github"}
          disabled={busy}
          on:click={() => {
            if (activeTab !== "github") pendingCloneFor = null;
            activeTab = "github";
          }}
        >
          GitHub
        </button>
        <button
          type="button"
          role="tab"
          id="tab-url"
          aria-selected={activeTab === "url"}
          aria-controls="clone-form"
          class:active={activeTab === "url"}
          disabled={busy}
          on:click={() => {
            if (activeTab !== "url") pendingCloneFor = null;
            activeTab = "url";
          }}
        >
          URL
        </button>
      </div>

      <div id="clone-form" class="clone-form" role="tabpanel" class:busy-lock={busy}>
        <label for="clone-parent">Where to clone to</label>
        <div class="row">
          <input
            id="clone-parent"
            type="text"
            bind:value={parentDir}
            placeholder="~/dev"
            spellcheck="false"
            disabled={busy}
          />
          <button type="button" class="btn" on:click={chooseFolder} disabled={busy}>Browse…</button>
        </div>

        {#if activeTab === "github"}
          <span class="label">Repository to clone</span>
          {#if gh.kind === "checking" && autoSwitched}
            <div class="note" role="status">Checking the GitHub CLI…</div>
          {:else if gh.kind === "failed"}
            <div class="note" role="alert">
              Couldn't check the GitHub CLI: {gh.error}
              <button type="button" class="link" on:click={retry}>Retry</button>, or use the URL tab.
            </div>
          {:else if gh.kind === "notInstalled"}
            <div class="note">
              GitHub CLI not found. Install it with <code>brew install gh</code>, then
              <button type="button" class="link" on:click={retry}>retry</button>, or use the URL tab.
            </div>
          {:else if gh.kind === "notSignedIn"}
            <div class="note">
              GitHub CLI isn't signed in. Run <code>gh auth login</code>
              (<button type="button" class="link" on:click={handleOpenTerminal}>open Terminal</button>), then
              <button type="button" class="link" on:click={retry}>retry</button>.
            </div>
          {:else}
            <RepoPicker
              {repos}
              self={status?.login ?? null}
              loading={reposLoading || (gh.kind === "checking" && !repos.length)}
              refreshing={reposRefreshing}
              error={reposError}
              selected={selectedRepo}
              {onDisk}
              {showAvatars}
              disabled={busy}
              onSelect={selectRepo}
              onRefresh={loadRepos}
              onPasteRef={useInUrlTab}
            />
          {/if}
        {:else}
          <label for="clone-url">Repository URL</label>
          <input
            id="clone-url"
            type="text"
            placeholder="owner/repo, https://…, or git@host:owner/repo.git"
            autocomplete="off"
            spellcheck="false"
            bind:value={urlValue}
            disabled={busy}
          />
        {/if}

        <label for="clone-name">Folder name</label>
        <input
          id="clone-name"
          type="text"
          bind:value={folderName}
          placeholder={activeTab === "github" ? "set by the repository" : "set by the URL"}
          spellcheck="false"
          autocomplete="off"
          disabled={busy}
        />

        <span class="label" aria-hidden="true"></span>
        <p
          class="hint"
          class:ok={destination.kind === "sameRepo"}
          class:warn={destination.kind === "otherRepo" || destination.kind === "occupied"}
          role="status"
        >
          {#if !currentPath || !sourceUrl}
            Full path: <code>{currentPath || joinPath(parentDir, "…")}</code>
          {:else if destination.kind === "sameRepo"}
            Already cloned at <code>{destination.path}</code>, so this opens it instead.
          {:else if destination.kind === "otherRepo"}
            <code>{destination.path}</code> holds a different repository. Pick another folder name.
          {:else if destination.kind === "occupied"}
            <code>{destination.path}</code> already exists and isn't empty. Pick another folder name.
          {:else}
            Full path: <code>{currentPath}</code>
            {#if activeTab === "url" && resolvedUrl !== urlValue.trim()}
              · from <code>{resolvedUrl}</code>
            {/if}
          {/if}
        </p>
      </div>

      <details class="clone-options" bind:open={optionsOpen} class:busy-lock={busy}>
        <summary>
          Options
          {#if optionsSummary}<span class="summary-note">{optionsSummary}</span>{/if}
          {#if upstreamParent && addUpstream && !optionsOpen}<span class="summary-note">+ upstream remote</span>{/if}
        </summary>
        <div class="options-grid">
          <label for="clone-branch">Branch</label>
          {#if remoteBranches && remoteBranches.branches.length}
            <select id="clone-branch" bind:value={branch} disabled={busy}>
              <option value="">Default{remoteBranches.defaultBranch ? ` (${remoteBranches.defaultBranch})` : ""}</option>
              {#each remoteBranches.branches.filter((name) => name !== remoteBranches?.defaultBranch) as name (name)}
                <option value={name}>{name}</option>
              {/each}
            </select>
          {:else}
            <input
              id="clone-branch"
              type="text"
              bind:value={branch}
              placeholder={branchesLoading
                ? "Loading branches…"
                : branchPlaceholder
                  ? `${branchPlaceholder} (default)`
                  : "default branch"}
              title={branchesError || undefined}
              autocomplete="off"
              spellcheck="false"
              disabled={busy}
            />
          {/if}
          <span class="label" aria-hidden="true"></span>
          <div class="checks">
            <label class="checkbox"><input type="checkbox" bind:checked={shallow} disabled={busy} /> Shallow (latest commit only)</label>
            <label class="checkbox"><input type="checkbox" bind:checked={submodules} disabled={busy} /> Include submodules</label>
            {#if upstreamParent}
              <label class="checkbox">
                <input type="checkbox" bind:checked={addUpstream} disabled={busy} /> Add <code>upstream</code> remote for
                {upstreamParent}
              </label>
            {/if}
          </div>
        </div>
      </details>

      {#if progress}
        <div class="clone-progress" role="status" aria-live="polite">
          <div class="clone-progress-head">
            <span>{stopping ? "Stopping…" : progress.phase}</span>
            {#if progress.percent != null && !stopping}<span>{progress.percent}%</span>{/if}
          </div>
          <div
            class="clone-meter"
            class:indeterminate={progress.percent == null || stopping}
            role="progressbar"
            aria-label="Clone progress"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={progress.percent ?? undefined}
          >
            {#key progress.phase}
              <div style={`width: ${progress.percent ?? 0}%`}></div>
            {/key}
          </div>
          <p class="clone-progress-line">{progress.line}</p>
        </div>
      {/if}

      {#if cloneNotice}
        <p class="hint" role="status">{cloneNotice}</p>
      {/if}
      {#if run.kind === "failed"}
        <p class="panel-error" role="alert">Could not clone {run.label}&#10;{run.error}</p>
      {/if}
    </div>
    <div class="modal-footer">
      {#if activeTab === "github" && githubReady}
        <span class="footer-tertiary footer-note">
          {status?.login ? `${status.login} · ` : ""}via {status?.protocol === "ssh" ? "SSH" : "HTTPS"}
        </span>
      {/if}
      {#if busy}
        <button type="button" class="btn danger" on:click={stopClone} disabled={stopping}>
          {stopping ? "Stopping…" : "Stop"}
        </button>
      {:else}
        <button type="button" class="btn" on:click={onClose}>Cancel</button>
      {/if}
      <button type="button" class="btn btn-primary" on:click={primaryAction} disabled={!primaryEnabled}>
        {#if busy || clonePending}
          <span class="btn-spinner" aria-hidden="true"></span>
        {:else if destination.kind !== "sameRepo"}
          <svg viewBox="0 0 15 15" aria-hidden="true"><path d="M7.5 2v8M4 7l3.5 3.5L11 7M2.5 13h10" /></svg>
        {/if}
        {primaryLabel}
      </button>
    </div>
  </div>
</div>

<style>
  .clone-dialog .modal-body {
    gap: 12px;
  }

  .clone-tabs {
    /* `.modal-body` is `display: grid` with implicit `auto` rows and
       `.segmented` sets `overflow: hidden`, which zeroes a grid item's
       automatic minimum size and collapses this row. Pin a real height. */
    flex-shrink: 0;
    justify-self: start;
    min-height: 30px;
  }

  .clone-form,
  .options-grid {
    display: grid;
    grid-template-columns: 132px minmax(0, 1fr);
    align-items: center;
    gap: 10px 12px;
  }

  .clone-form > label,
  .clone-form > .label,
  .options-grid > label,
  .options-grid > .label {
    color: #aab2bd;
    font-size: 12px;
  }

  .row {
    display: flex;
    gap: 8px;
  }

  .row input {
    flex: 1;
    min-width: 0;
  }

  /* ---- fields: inputs and selects match the buttons' height and corners ---- */

  .clone-dialog :global(input[type="text"]),
  .clone-dialog :global(select) {
    height: 32px;
    border-color: #3d4048;
    border-radius: 6px;
    transition:
      border-color 120ms ease,
      box-shadow 120ms ease;
  }

  .clone-dialog :global(input[type="text"]:hover),
  .clone-dialog :global(select:hover) {
    border-color: #555a63;
  }

  .clone-dialog :global(input[type="text"]:focus),
  .clone-dialog :global(select:focus) {
    border-color: var(--teal);
    box-shadow: 0 0 0 3px rgb(20 160 191 / 0.18);
  }

  /* ---- buttons: the look comes from the app-wide button system in
     styles.css; only the dialog's sizing lives here ---- */

  .clone-dialog button {
    font-family: inherit;
    font-weight: 600;
    letter-spacing: 0.01em;
  }

  .btn {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-width: 88px;
    height: 32px;
    padding: 0 14px;
    font-size: 12.5px;
  }

  .btn-primary {
    min-width: 112px;
  }

  .btn-primary svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-linecap: round;
    stroke-linejoin: round;
    stroke-width: 1.7;
  }

  .btn-spinner {
    width: 12px;
    height: 12px;
    border: 2px solid rgb(255 255 255 / 0.35);
    border-top-color: #fff;
    border-radius: 50%;
    animation: btn-spin 0.8s linear infinite;
  }

  @keyframes btn-spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* Plain toggles; the look comes from `.segmented` in styles.css. */
  .clone-tabs button {
    height: 28px;
    width: auto;
    padding: 0 12px;
    font-size: 12.5px;
  }

  .note {
    margin: 0;
    color: #aab2bd;
    font-size: 12px;
    line-height: 1.5;
  }

  .link {
    min-height: 0;
    padding: 0;
    border: 0;
    color: var(--teal);
    text-decoration: underline;
  }

  .link:hover:not(:disabled) {
    border: 0;
    background: none;
    color: #5fd0e8;
  }

  .hint {
    margin: -4px 0 0;
    overflow: hidden;
    color: #8b93a0;
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .hint.ok {
    color: #bfeee2;
  }

  .hint.warn {
    color: #f1cf86;
  }

  .hint code,
  .note code {
    font-size: 10.5px;
  }

  .clone-options {
    font-size: 12px;
  }

  .clone-options summary {
    width: fit-content;
    height: 24px;
    color: #aab2bd;
  }

  .clone-options summary::before {
    content: "";
    width: 5px;
    height: 5px;
    margin: 0 9px 0 3px;
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg);
    transition: transform 0.12s ease;
  }

  .clone-options[open] summary::before {
    transform: rotate(45deg);
  }

  .summary-note {
    margin-left: 8px;
    color: #8b93a0;
    font-size: 11px;
  }

  .options-grid {
    padding-top: 8px;
  }

  .checks {
    display: grid;
  }

  .checks .checkbox {
    height: 24px;
    font-size: 12px;
  }

  .clone-progress {
    display: grid;
    gap: 5px;
    padding: 10px;
    border: 1px solid var(--edge);
    border-radius: 8px;
  }

  .clone-progress-head {
    display: flex;
    justify-content: space-between;
    color: #e8ecf1;
    font-size: 12px;
    font-weight: 600;
  }

  .clone-meter {
    position: relative;
    height: 4px;
    overflow: hidden;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.08);
  }

  .clone-meter > div {
    height: 100%;
    border-radius: 2px;
    background: var(--teal);
    transition: width 0.15s linear;
  }

  .clone-meter.indeterminate > div {
    position: absolute;
    width: 35% !important;
    animation: clone-slide 1.1s ease-in-out infinite;
  }

  @keyframes clone-slide {
    from {
      left: -35%;
    }
    to {
      left: 100%;
    }
  }

  .clone-progress-line {
    margin: 0;
    overflow: hidden;
    color: #8b93a0;
    font-family: var(--mono, ui-monospace, monospace);
    font-size: 10.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .footer-note {
    align-self: center;
    color: #8b93a0;
    font-size: 11px;
  }

  .clone-dialog :global(.panel-title button) {
    border-radius: 6px;
    color: #aab2bd;
    font-size: 16px;
  }

  .clone-dialog :global(.panel-title button:hover:not(:disabled)) {
    color: #fff;
  }

  .busy-lock {
    opacity: 0.55;
    pointer-events: none;
  }

  @media (max-width: 560px) {
    .clone-form,
    .options-grid {
      grid-template-columns: minmax(0, 1fr);
      gap: 4px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .btn-spinner,
    .clone-meter.indeterminate > div {
      animation-duration: 2.4s;
    }
  }
</style>
