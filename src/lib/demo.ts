import type {
  BranchAudit,
  BranchCleanupReport,
  CloneProgress,
  CloneRequest,
  CloneTarget,
  CommitDetail,
  CommitFileChange,
  CommitNode,
  ConflictFile,
  FileDiff,
  FileStatus,
  GhRepo,
  GhStatus,
  GitAction,
  GitActionKind,
  GitResult,
  RebasePlan,
  RebaseStep,
  RemoteBranches,
  RefCompare,
  RepoOperation,
  RepositoryState,
  StashEntry,
  Worktree,
} from "./types";

// In-memory demo repository used when the UI runs without a Tauri backend.
// Mutating actions update this state so the whole workflow stays interactive.

interface DemoCommit extends CommitNode {
  email: string;
  date: string;
  body: string;
  files: CommitFileChange[];
}

const authors = [
  { name: "Christine Ware", email: "christine@wareness.com" },
  { name: "Dillon Cordova", email: "dillon@wareness.com" },
  { name: "Priya Natarajan", email: "priya@wareness.com" },
];

function commit(
  hash: string,
  parents: string[],
  refs: string[],
  authorIndex: number,
  relativeDate: string,
  date: string,
  subject: string,
  body: string,
  files: CommitFileChange[],
): DemoCommit {
  const author = authors[authorIndex % authors.length];
  return {
    hash,
    shortHash: hash.slice(0, 8),
    parents,
    refs,
    author: author.name,
    email: author.email,
    timestamp: Math.floor(Date.parse(date.replace(" ", "T")) / 1000),
    relativeDate,
    date,
    subject,
    body,
    bodySummary: body.split("\n")[0] ?? "",
    files,
  };
}

const h = (n: number) => n.toString(16).padStart(2, "0").repeat(20);

const demoCommits: DemoCommit[] = [
  commit(h(0x11), [h(0x12)], ["HEAD -> feature/commit-details", "origin/feature/commit-details"], 0, "2 hours ago", "2026-07-12 09:41", "feat: commit detail panel with file diffs", "Show metadata, changed files, and per-file diffs when a commit is selected in the graph.", [
    { status: "M", path: "src/App.svelte" },
    { status: "A", path: "src/lib/CommitDetail.svelte" },
    { status: "M", path: "src/styles.css" },
  ]),
  commit(h(0x12), [h(0x14)], [], 0, "5 hours ago", "2026-07-12 06:18", "feat: stash management in left panel", "Apply, pop, and drop stashes without leaving the graph.", [
    { status: "M", path: "src/App.svelte" },
    { status: "M", path: "src-tauri/src/lib.rs" },
  ]),
  commit(h(0x13), [h(0x14)], ["main", "origin/main"], 1, "yesterday", "2026-07-11 17:02", "fix: keep graph lanes stable across merges", "Lane assignment now reuses freed columns so long histories stay compact.", [
    { status: "M", path: "src/App.svelte" },
  ]),
  commit(h(0x14), [h(0x15), h(0x16)], [], 1, "2 days ago", "2026-07-10 11:24", "Merge branch 'feature/hunk-staging'", "", [
    { status: "M", path: "src/App.svelte" },
    { status: "M", path: "src-tauri/src/lib.rs" },
  ]),
  commit(h(0x15), [h(0x17)], [], 1, "2 days ago", "2026-07-10 09:12", "chore: tighten porcelain v2 parsing", "Handles partially staged files by splitting them into both sections.", [
    { status: "M", path: "src-tauri/src/lib.rs" },
  ]),
  commit(h(0x16), [h(0x17)], ["feature/hunk-staging"], 2, "3 days ago", "2026-07-09 15:45", "feat: stage, unstage, and discard hunks", "Selected hunk is extracted into a minimal patch and applied with git apply.", [
    { status: "M", path: "src/App.svelte" },
    { status: "M", path: "src/lib/git.ts" },
    { status: "M", path: "src-tauri/src/lib.rs" },
  ]),
  commit(h(0x17), [h(0x18)], ["tag:v0.2.0"], 0, "4 days ago", "2026-07-08 10:31", "feat: merge editor with explicit save", "Base, ours, theirs, and an editable resolution pane.", [
    { status: "A", path: "src/lib/ReadonlyPane.svelte" },
    { status: "M", path: "src/App.svelte" },
  ]),
  commit(h(0x18), [h(0x19), h(0x1a)], [], 2, "5 days ago", "2026-07-07 13:58", "Merge branch 'feature/graph'", "", [
    { status: "M", path: "src/App.svelte" },
  ]),
  commit(h(0x19), [h(0x1b)], [], 0, "6 days ago", "2026-07-06 16:20", "feat: conflict detection and resolution flow", "Conflicted files open a four-pane merge editor.", [
    { status: "M", path: "src-tauri/src/lib.rs" },
    { status: "M", path: "src/lib/types.ts" },
  ]),
  commit(h(0x1a), [h(0x1b)], ["feature/graph"], 1, "6 days ago", "2026-07-06 09:03", "feat: visual commit graph with lanes and merges", "Topological order with colored rails, merge edges, and author initials.", [
    { status: "M", path: "src/App.svelte" },
    { status: "M", path: "src/styles.css" },
  ]),
  commit(h(0x1b), [h(0x1c)], [], 2, "last week", "2026-07-04 14:11", "feat: branch checkout, create, and upstream display", "", [
    { status: "M", path: "src/App.svelte" },
    { status: "M", path: "src-tauri/src/lib.rs" },
  ]),
  commit(h(0x1c), [h(0x1d)], ["tag:v0.1.0"], 0, "2 weeks ago", "2026-06-28 10:44", "feat: status groups with stage and discard actions", "", [
    { status: "A", path: "src/lib/FileGroup.svelte" },
    { status: "M", path: "src/App.svelte" },
  ]),
  commit(h(0x1d), [h(0x1e)], [], 1, "2 weeks ago", "2026-06-27 09:30", "Basic Version", "", [
    { status: "A", path: "src/App.svelte" },
    { status: "A", path: "src-tauri/src/lib.rs" },
    { status: "A", path: "package.json" },
  ]),
  commit(h(0x1e), [], [], 1, "3 weeks ago", "2026-06-21 08:15", "Initial commit", "", [
    { status: "A", path: "README.md" },
    { status: "A", path: ".gitignore" },
  ]),
];

const file = (path: string, index: string, worktree: string, group: FileStatus["group"]): FileStatus => ({
  path,
  index,
  worktree,
  group,
});

const newDemoBranch = (name: string, current: boolean, upstream: string | null) => ({
  name,
  current,
  upstream,
  upstreamGone: false,
  ahead: 0,
  behind: 0,
  lastCommitUnix: Math.floor(Date.now() / 1000),
  lastCommitRelative: "just now",
});

interface DemoState {
  root: string;
  currentBranch: string;
  /** The operation the demo repository is paused in, if any. */
  op: RepoOperation | null;
  files: FileStatus[];
  stashes: StashEntry[];
  tags: string[];
  branches: {
    name: string;
    current: boolean;
    upstream?: string | null;
    upstreamGone: boolean;
    ahead: number;
    behind: number;
    lastCommitUnix: number;
    lastCommitRelative: string;
  }[];
  worktrees: Worktree[];
}

const demo: DemoState = {
  root: "/Users/christine/dev/kgit",
  currentBranch: "feature/commit-details",
  op: null,
  files: [
    file("src/App.svelte", ".", "M", "unstaged"),
    file("src/styles.css", "M", ".", "staged"),
    file("src/lib/CommitDetail.svelte", "A", ".", "staged"),
    file("src/lib/demo-notes.md", "?", "?", "untracked"),
    file("docs/roadmap.md", ".", "M", "unstaged"),
  ],
  stashes: [
    { name: "stash@{0}", message: "WIP on feature/commit-details: experiment with lane colors" },
    { name: "stash@{1}", message: "On main: half-finished settings modal" },
  ],
  tags: ["v0.2.0", "v0.1.0"],
  branches: [
    {
      name: "feature/commit-details",
      current: true,
      upstream: "origin/feature/commit-details",
      upstreamGone: false,
      ahead: 1,
      behind: 0,
      lastCommitUnix: 1783863660,
      lastCommitRelative: "2 hours ago",
    },
    {
      name: "feature/hunk-staging",
      current: false,
      upstream: null,
      upstreamGone: false,
      ahead: 0,
      behind: 0,
      lastCommitUnix: 1783626300,
      lastCommitRelative: "3 days ago",
    },
    {
      name: "feature/graph",
      current: false,
      upstream: null,
      upstreamGone: false,
      ahead: 0,
      behind: 0,
      lastCommitUnix: 1783342980,
      lastCommitRelative: "6 days ago",
    },
    {
      name: "release/0.2",
      current: false,
      upstream: "origin/release/0.2",
      upstreamGone: false,
      ahead: 2,
      behind: 0,
      lastCommitUnix: 1783803720,
      lastCommitRelative: "yesterday",
    },
    {
      name: "hotfix/old-login",
      current: false,
      upstream: "origin/hotfix/old-login",
      upstreamGone: true,
      ahead: 0,
      behind: 0,
      lastCommitUnix: 1781964000,
      lastCommitRelative: "3 weeks ago",
    },
    {
      name: "experiment/lanes",
      current: false,
      upstream: null,
      upstreamGone: false,
      ahead: 0,
      behind: 0,
      lastCommitUnix: 1777636800,
      lastCommitRelative: "2 months ago",
    },
    {
      name: "main",
      current: false,
      upstream: "origin/main",
      upstreamGone: false,
      ahead: 0,
      behind: 0,
      lastCommitUnix: 1783803720,
      lastCommitRelative: "yesterday",
    },
  ],
  worktrees: [
    {
      path: "/Users/christine/dev/kgit",
      head: "d41f22a1",
      branch: "feature/commit-details",
      detached: false,
      bare: false,
      current: true,
      main: true,
      locked: false,
      lockReason: null,
      prunable: false,
    },
    {
      path: "/Users/christine/dev/kgit-release",
      head: "9c31e07b",
      branch: "release/0.2",
      detached: false,
      bare: false,
      current: false,
      main: false,
      locked: false,
      lockReason: null,
      prunable: false,
    },
    {
      path: "/Volumes/scratch/kgit-bisect",
      head: "77aa41c0",
      branch: null,
      detached: true,
      bare: false,
      current: false,
      main: false,
      locked: false,
      lockReason: null,
      prunable: true,
    },
  ],
};

const demoDiffs: Record<string, string> = {
  "src/App.svelte": `diff --git a/src/App.svelte b/src/App.svelte
index 72fec28..a1b2c3d 100644
--- a/src/App.svelte
+++ b/src/App.svelte
@@ -50,9 +50,12 @@
   let state: RepositoryState | null = null;
   let commits: CommitNode[] = [];
-  let selectedCommit: CommitNode | null = null;
+  let selectedCommit: CommitNode | null = null;
+  let commitDetail: CommitDetail | null = null;
+  let commitFileDiff: FileDiff | null = null;
   let selectedFile: FileStatus | null = null;
   let selectedDiff: FileDiff | null = null;
@@ -128,6 +131,18 @@
   async function refresh() {
     busy = true;
     error = "";
+    try {
+      const detail = await getCommitDetail(hash);
+      commitDetail = detail;
+    } catch (err) {
+      error = String(err);
+    }
     try {
       const [nextState, graph] = await Promise.all([
         getRepositoryState(),
`,
  "docs/roadmap.md": `diff --git a/docs/roadmap.md b/docs/roadmap.md
index 9e8ec13..2f1a4b7 100644
--- a/docs/roadmap.md
+++ b/docs/roadmap.md
@@ -1,7 +1,9 @@
 # Roadmap

-- [ ] commit detail panel
+- [x] commit detail panel
+- [x] stash management
 - [ ] interactive rebase
-- [ ] submodule support
+- [ ] submodule support (blocked on design)
+- [ ] partial clone support
`,
  "src/styles.css": `diff --git a/src/styles.css b/src/styles.css
index 43da9ef..b7fa724 100644
--- a/src/styles.css
+++ b/src/styles.css
@@ -1160,6 +1160,22 @@
 .commit-button {
   width: 100%;
   min-height: 48px;
+}
+
+.commit-detail {
+  display: grid;
+  grid-template-rows: max-content max-content minmax(0, 1fr);
+  min-height: 0;
+  overflow: hidden;
 }
`,
  "src/lib/CommitDetail.svelte": `diff --git a/src/lib/CommitDetail.svelte b/src/lib/CommitDetail.svelte
new file mode 100644
--- /dev/null
+++ b/src/lib/CommitDetail.svelte
@@ -0,0 +1,12 @@
+<script lang="ts">
+  import type { CommitDetail } from "./types";
+
+  export let detail: CommitDetail;
+</script>
+
+<div class="commit-detail">
+  <h2>{detail.subject}</h2>
+  <p>{detail.author} · {detail.date}</p>
+</div>
`,
};

const untrackedContent = `# Demo notes

Scratch notes for the demo repository.
- The browser build uses an in-memory backend.
- Every mutation updates this fake state.
`;

// The demo backend always looks like a signed-in `gh` with a small seeded
// account so the CloneDialog's GitHub tab is exercisable in `npm run dev:ui`.
const demoGhLogin = "christine";

const demoGhRepos: GhRepo[] = [
  {
    name: "kgit",
    nameWithOwner: "christine/kgit",
    owner: "christine",
    description: "A desktop git client built for the agent era",
    isPrivate: false,
    isFork: false,
    isArchived: false,
    pushedAt: "2026-09-05T19:24:10Z",
    url: "https://github.com/christine/kgit",
    sshUrl: "git@github.com:christine/kgit.git",
    language: "Rust",
    defaultBranch: "main",
  },
  {
    name: "data-layer",
    nameWithOwner: "christine/data-layer",
    owner: "christine",
    description: "Internal data platform services",
    isPrivate: true,
    isFork: false,
    isArchived: false,
    pushedAt: "2026-09-04T08:12:00Z",
    url: "https://github.com/christine/data-layer",
    sshUrl: "git@github.com:christine/data-layer.git",
    language: "TypeScript",
    defaultBranch: "main",
  },
  {
    name: "waas",
    nameWithOwner: "christine/waas",
    owner: "christine",
    description: null,
    isPrivate: true,
    isFork: false,
    isArchived: false,
    pushedAt: "2026-08-20T14:05:00Z",
    url: "https://github.com/christine/waas",
    sshUrl: "git@github.com:christine/waas.git",
    language: "Go",
    defaultBranch: "main",
  },
  {
    name: "dotfiles",
    nameWithOwner: "christine/dotfiles",
    owner: "christine",
    description: "Personal shell and editor configuration",
    isPrivate: false,
    isFork: true,
    isArchived: false,
    pushedAt: "2026-06-11T10:41:00Z",
    url: "https://github.com/christine/dotfiles",
    sshUrl: "git@github.com:christine/dotfiles.git",
    language: "Shell",
    defaultBranch: "main",
  },
  {
    name: "old-render-engine",
    nameWithOwner: "christine/old-render-engine",
    owner: "christine",
    description: "Archived prototype renderer",
    isPrivate: false,
    isFork: false,
    isArchived: true,
    pushedAt: "2025-01-04T09:00:00Z",
    url: "https://github.com/christine/old-render-engine",
    sshUrl: "git@github.com:christine/old-render-engine.git",
    language: "C++",
    defaultBranch: "master",
  },
  {
    name: "kgit-plugins",
    nameWithOwner: "octo-org/kgit-plugins",
    owner: "octo-org",
    ownerIsOrg: true,
    description: "Community plugins for kgit",
    isPrivate: false,
    isFork: false,
    isArchived: false,
    pushedAt: "2026-09-01T17:30:00Z",
    url: "https://github.com/octo-org/kgit-plugins",
    sshUrl: "git@github.com:octo-org/kgit-plugins.git",
    language: "TypeScript",
    defaultBranch: "main",
  },
  {
    name: "design-tokens",
    nameWithOwner: "octo-org/design-tokens",
    owner: "octo-org",
    ownerIsOrg: true,
    description: "Shared colour, type and spacing tokens",
    isPrivate: true,
    isFork: false,
    isArchived: false,
    pushedAt: "2026-08-27T11:00:00Z",
    url: "https://github.com/octo-org/design-tokens",
    sshUrl: "git@github.com:octo-org/design-tokens.git",
    language: "CSS",
    defaultBranch: "main",
  },
  {
    name: "infra",
    nameWithOwner: "northwind/infra",
    owner: "northwind",
    ownerIsOrg: true,
    description: "Terraform for the shared environments",
    isPrivate: true,
    isFork: false,
    isArchived: false,
    pushedAt: "2026-09-02T16:20:00Z",
    url: "https://github.com/northwind/infra",
    sshUrl: "git@github.com:northwind/infra.git",
    language: "HCL",
    defaultBranch: "trunk",
  },
];

const demoGhParents: Record<string, string> = { "christine/dotfiles": "shell-guild/dotfiles" };


// Folders that already exist under any clone directory in the demo, keyed by
// their last path segment: `kgit` is already cloned (so the dialog offers to
// open it) and `old-render-engine` is an unrelated non-empty folder.
const demoExistingFolders: Record<string, { isRepo: boolean; originUrl: string | null }> = {
  kgit: { isRepo: true, originUrl: "git@github.com:christine/kgit.git" },
  "old-render-engine": { isRepo: false, originUrl: null },
};

function demoFolder(path: string) {
  return demoExistingFolders[path.replace(/\/+$/, "").split("/").at(-1) ?? ""] ?? null;
}

function demoCloneTarget(path: string): CloneTarget {
  const folder = demoFolder(path);
  return {
    path,
    exists: Boolean(folder),
    isDir: Boolean(folder),
    isEmpty: false,
    isRepo: folder?.isRepo ?? false,
    originUrl: folder?.originUrl ?? null,
  };
}

// The running clone's cancel handle; each clone clears it only while it still holds its own.
let demoCloneCancelled: (() => void) | null = null;

const demoClonePhases: [string, number][] = [
  ["Enumerating objects", 1],
  ["Counting objects", 4],
  ["Compressing objects", 4],
  ["Receiving objects", 10],
  ["Resolving deltas", 5],
  ["Updating files", 3],
];

/** Simulated `clone_repository`: streams fake progress and honours cancel. */
export function demoClone(
  request: CloneRequest,
  onProgress?: (progress: CloneProgress) => void,
): Promise<RepositoryState> {
  const path = request.path.trim();
  if (!request.url.trim()) return Promise.reject(new Error("repository url must not be empty"));
  if (demoFolder(path)) return Promise.reject(new Error(`${path} already exists and is not an empty folder.`));
  if (demoCloneCancelled) return Promise.reject(new Error("A clone is already running."));
  const steps: CloneProgress[] = [{ phase: "Connecting", percent: null, line: `Cloning into '${path}'...` }];
  for (const [phase, count] of demoClonePhases) {
    for (let i = 1; i <= count; i += 1) {
      const percent = Math.round((i / count) * 100);
      const size = phase === "Receiving objects" ? `, ${(percent * 0.042).toFixed(2)} MiB | 3.10 MiB/s` : "";
      steps.push({ phase, percent, line: `${phase}: ${percent}% (${percent * 12}/1200)${size}` });
    }
  }
  return new Promise((resolve, reject) => {
    let index = 0;
    const release = () => {
      if (demoCloneCancelled === cancel) demoCloneCancelled = null;
    };
    const timer = setInterval(() => {
      if (index < steps.length) {
        onProgress?.(steps[index]);
        index += 1;
        return;
      }
      clearInterval(timer);
      release();
      demo.root = path;
      resolve(repositoryState());
    }, 90);
    const cancel = () => {
      clearInterval(timer);
      release();
      reject(new Error("Clone cancelled."));
    };
    demoCloneCancelled = cancel;
  });
}

function ok(stdout = ""): GitResult {
  return { ok: true, stdout, stderr: "", code: 0, refresh: true };
}

function fail(stderr: string): GitResult {
  // The real backend refreshes after failed git commands too (state may have changed).
  return { ok: false, stdout: "", stderr, code: 1, refresh: true };
}

function repositoryState(): RepositoryState {
  return {
    root: demo.root,
    gitDir: `${demo.root}/.git`,
    currentBranch: demo.currentBranch,
    head: demoCommits[0].shortHash,
    merging: demo.op === "merge",
    rebasing: demo.op === "rebase",
    cherryPicking: demo.op === "cherryPick",
    reverting: demo.op === "revert",
    operation: demo.op,
    files: demo.files.map((entry) => ({ ...entry })),
    branches: demo.branches.map((entry) => ({ ...entry })),
    remotes: ["origin"],
    remoteUrls: { origin: "git@github.com:wareness/kgit.git" },
    remoteBranches: ["origin/main", "origin/feature/commit-details", "origin/release/0.2"],
    tags: [...demo.tags],
    worktrees: demo.worktrees.map((entry) => ({ ...entry, current: entry.path === demo.root })),
    stashes: demo.stashes.map((entry) => ({ ...entry })),
    userName: "Christine Ware",
    userEmail: "christine@wareness.dev",
  };
}

function demoBranchHead(name: string): string {
  const onGraph = demoCommits.find((entry) => entry.refs.some((ref) => ref === name || ref === `HEAD -> ${name}`));
  if (onGraph) return onGraph.hash;
  const fallback: Record<string, string> = {
    "release/0.2": h(0x30),
    "hotfix/old-login": h(0x31),
    "experiment/lanes": h(0x32),
  };
  return fallback[name] ?? h(0x2f);
}

type CleanupOverride = Pick<BranchAudit, "classification"> &
  Partial<Pick<BranchAudit, "merged" | "squashMerged" | "stale" | "aheadOfBase" | "behindBase">>;

// Hard-coded per PLAN.md: feature/graph is merged, feature/hunk-staging is
// squash-merged, release/0.2 is active, hotfix/old-login's upstream is gone,
// and experiment/lanes is stale. Real classification math lives in the Rust
// backend (src-tauri/src/cleanup.rs); this just gives the demo UI something
// representative to render.
const cleanupOverrides: Record<string, CleanupOverride> = {
  "feature/commit-details": { classification: "current" },
  main: { classification: "base" },
  "feature/graph": { classification: "merged", merged: true, aheadOfBase: 0, behindBase: 4 },
  "feature/hunk-staging": { classification: "squashMerged", squashMerged: true, aheadOfBase: 2, behindBase: 5 },
  "release/0.2": { classification: "active", aheadOfBase: 3, behindBase: 1 },
  "hotfix/old-login": { classification: "gone", aheadOfBase: 1, behindBase: 6 },
  "experiment/lanes": { classification: "stale", stale: true, aheadOfBase: 2, behindBase: 9 },
};

function branchCleanupReport(base: string | null, staleDays: number | null): BranchCleanupReport {
  const resolvedBase = base?.trim() || "main";
  const rawStaleDays = staleDays == null || Number.isNaN(staleDays) ? 30 : Math.round(staleDays);
  const resolvedStaleDays = Math.min(3650, Math.max(1, rawStaleDays));

  const branches: BranchAudit[] = demo.branches.map((branch) => {
    const override = cleanupOverrides[branch.name] ?? { classification: "active" };
    const worktree = demo.worktrees.find((entry) => !entry.main && entry.branch === branch.name);
    const head = demoBranchHead(branch.name);
    return {
      name: branch.name,
      current: branch.current,
      isBase: branch.name === resolvedBase,
      head,
      shortHead: head.slice(0, 7),
      upstream: branch.upstream ?? null,
      upstreamGone: branch.upstreamGone,
      ahead: branch.ahead,
      behind: branch.behind,
      aheadOfBase: override.aheadOfBase ?? 0,
      behindBase: override.behindBase ?? 0,
      merged: override.merged ?? false,
      squashMerged: override.squashMerged ?? false,
      stale: override.stale ?? false,
      lastCommitUnix: branch.lastCommitUnix,
      lastCommitRelative: branch.lastCommitRelative,
      worktreePath: worktree?.path ?? null,
      classification: override.classification,
    };
  });

  return { base: resolvedBase, staleDays: resolvedStaleDays, branches };
}

function removeFile(path: string, group?: FileStatus["group"]) {
  demo.files = demo.files.filter((entry) => entry.path !== path || (group ? entry.group !== group : false));
}

const opNames: Record<RepoOperation, string> = {
  merge: "merge",
  rebase: "rebase",
  am: "am",
  cherryPick: "cherry-pick",
  revert: "revert",
};

function hasConflicts() {
  return demo.files.some((entry) => entry.group === "conflicted");
}

// Continue, abort or skip for a paused operation. Skip ends it like abort: the
// demo has no queue of further commits to move on to.
function resumeOperation(op: RepoOperation, step: "continue" | "abort" | "skip"): GitResult {
  if (demo.op !== op) return fail(`no ${opNames[op]} in progress`);
  if (step === "continue") {
    if (hasConflicts()) return fail("cannot continue: unresolved conflicts remain");
    demo.op = null;
    return ok();
  }
  demo.op = null;
  demo.files = demo.files.filter((entry) => entry.group !== "conflicted");
  return ok();
}

function runAction(action: GitAction): GitResult {
  const kind: GitActionKind = action.kind;
  switch (kind) {
    case "stage": {
      if (action.path === ".") {
        demo.files = demo.files
          .filter((entry) => entry.group === "staged" || entry.group === "unstaged" || entry.group === "untracked")
          .map((entry) => (entry.group === "staged" ? entry : file(entry.path, "M", ".", "staged")));
        return ok();
      }
      const target = demo.files.find((entry) => entry.path === action.path && entry.group !== "staged");
      if (!target) return fail(`pathspec '${action.path}' did not match any files`);
      removeFile(target.path);
      demo.files = [...demo.files, file(target.path, target.group === "untracked" ? "A" : "M", ".", "staged")];
      return ok();
    }
    case "unstage": {
      if (action.path === ".") {
        demo.files = demo.files.map((entry) =>
          entry.group === "staged" ? file(entry.path, ".", "M", "unstaged") : entry,
        );
        return ok();
      }
      const target = demo.files.find((entry) => entry.path === action.path && entry.group === "staged");
      if (!target) return fail(`'${action.path}' is not staged`);
      removeFile(target.path, "staged");
      demo.files = [...demo.files, file(target.path, ".", "M", "unstaged")];
      return ok();
    }
    case "discard":
    case "cleanUntracked":
      removeFile(action.path ?? "");
      return ok();
    case "markResolved": {
      const target = demo.files.find((entry) => entry.path === action.path && entry.group === "conflicted");
      if (target) {
        removeFile(target.path);
        demo.files = [...demo.files, file(target.path, "M", ".", "staged")];
      }
      // Like git, resolving the last conflict leaves the merge paused until continue or commit.
      return ok();
    }
    case "commit":
    case "commitAmend":
      demo.files = demo.files.filter((entry) => entry.group !== "staged");
      if (kind === "commit" && demo.op === "merge" && !hasConflicts()) demo.op = null;
      return ok();
    case "checkoutBranch": {
      const branch = demo.branches.find((entry) => entry.name === action.branch);
      if (!branch) return fail(`branch '${action.branch}' not found`);
      demo.branches = demo.branches.map((entry) => ({ ...entry, current: entry.name === action.branch }));
      demo.currentBranch = branch.name;
      return ok();
    }
    case "createBranch": {
      if (demo.branches.some((entry) => entry.name === action.branch)) {
        return fail(`a branch named '${action.branch}' already exists`);
      }
      demo.branches = [
        ...demo.branches.map((entry) => ({ ...entry, current: false })),
        newDemoBranch(action.branch ?? "new-branch", true, null),
      ];
      demo.currentBranch = action.branch ?? "new-branch";
      return ok();
    }
    case "deleteBranch":
    case "deleteBranchForce": {
      const branch = demo.branches.find((entry) => entry.name === action.branch);
      if (!branch) return fail(`branch '${action.branch}' not found`);
      if (branch.current) return fail(`cannot delete the checked out branch '${action.branch}'`);
      // Mirror real git: a plain `-d` refuses on anything that isn't an
      // ancestor of main; `-D` (deleteBranchForce) always succeeds.
      const merged = cleanupOverrides[branch.name]?.merged ?? false;
      if (action.kind === "deleteBranch" && !merged) {
        return fail(
          `error: The branch '${branch.name}' is not fully merged.\nIf you are sure you want to delete it, run 'git branch -D ${branch.name}'.`,
        );
      }
      demo.branches = demo.branches.filter((entry) => entry.name !== action.branch);
      return ok(`Deleted branch ${branch.name} (was ${demoBranchHead(branch.name).slice(0, 7)}).`);
    }
    case "checkoutRemote": {
      const local = (action.target ?? "").split("/").slice(1).join("/") || "tracked";
      demo.branches = [
        ...demo.branches.map((entry) => ({ ...entry, current: false })),
        newDemoBranch(local, true, action.target ?? null),
      ];
      demo.currentBranch = local;
      return ok();
    }
    case "checkoutCommit":
      demo.currentBranch = "";
      demo.branches = demo.branches.map((entry) => ({ ...entry, current: false }));
      return ok(`HEAD is now at ${(action.target ?? "").slice(0, 8)}`);
    case "createTag":
      if (demo.tags.includes(action.branch ?? "")) return fail(`tag '${action.branch}' already exists`);
      demo.tags = [action.branch ?? "tag", ...demo.tags];
      return ok();
    case "deleteTag":
    {
      if (!demo.tags.includes(action.branch ?? "")) return fail(`error: tag '${action.branch}' not found.`);
      demo.tags = demo.tags.filter((tag) => tag !== action.branch);
      const tagged = demoCommits.find((entry) => entry.refs.includes(`tag:${action.branch}`));
      return ok(`Deleted tag '${action.branch}' (was ${(tagged?.hash ?? h(0x2f)).slice(0, 7)})`);
    }
    case "stashCreate":
      demo.stashes = [
        { name: "stash@{0}", message: `On ${demo.currentBranch || "HEAD"}: ${action.message ?? "kGit stash"}` },
        ...demo.stashes.map((entry, index) => ({ ...entry, name: `stash@{${index + 1}}` })),
      ];
      demo.files = demo.files.filter((entry) => entry.group === "conflicted");
      return ok();
    case "stashApply":
      demo.files = [...demo.files, file("src/lib/settings.ts", ".", "M", "unstaged")];
      return ok();
    case "stashPop":
      demo.files = [...demo.files, file("src/lib/settings.ts", ".", "M", "unstaged")];
      demo.stashes = demo.stashes
        .filter((entry) => entry.name !== action.target)
        .map((entry, index) => ({ ...entry, name: `stash@{${index}}` }));
      return ok();
    case "stashDrop":
      demo.stashes = demo.stashes
        .filter((entry) => entry.name !== action.target)
        .map((entry, index) => ({ ...entry, name: `stash@{${index}}` }));
      return ok();
    case "merge": {
      if (demo.op !== null) return fail("a merge or other operation is already in progress");
      demo.op = "merge";
      const path = "src/lib/git.ts";
      if (!demo.files.some((entry) => entry.path === path && entry.group === "conflicted")) {
        demo.files = [...demo.files, file(path, "U", "U", "conflicted")];
      }
      return fail(`CONFLICT (content): merge conflict in ${path}\nAutomatic merge failed; fix conflicts and then commit the result.`);
    }
    case "mergeContinue":
      return resumeOperation("merge", "continue");
    case "mergeAbort":
      return resumeOperation("merge", "abort");
    case "rebaseContinue":
      return resumeOperation("rebase", "continue");
    case "rebaseAbort":
      return resumeOperation("rebase", "abort");
    case "rebaseSkip":
      return resumeOperation("rebase", "skip");
    case "amContinue":
      return resumeOperation("am", "continue");
    case "amAbort":
      return resumeOperation("am", "abort");
    case "amSkip":
      return resumeOperation("am", "skip");
    case "cherryPickContinue":
      return resumeOperation("cherryPick", "continue");
    case "cherryPickAbort":
      return resumeOperation("cherryPick", "abort");
    case "cherryPickSkip":
      return resumeOperation("cherryPick", "skip");
    case "revertContinue":
      return resumeOperation("revert", "continue");
    case "revertAbort":
      return resumeOperation("revert", "abort");
    case "revertSkip":
      return resumeOperation("revert", "skip");
    case "worktreeAdd": {
      const path = action.path?.trim();
      if (!path) return fail("worktree path is required");
      if (demo.worktrees.some((entry) => entry.path === path)) {
        return fail(`fatal: '${path}' already exists`);
      }
      const mode = action.mode ?? "checkout";
      const branch = action.branch?.trim() ?? "";
      if (mode !== "detach" && !branch) return fail("branch is required");
      if (mode === "new") {
        if (demo.branches.some((entry) => entry.name === branch)) {
          return fail(`fatal: a branch named '${branch}' already exists`);
        }
        demo.branches = [...demo.branches, newDemoBranch(branch, false, null)];
      } else if (mode === "checkout") {
        if (!demo.branches.some((entry) => entry.name === branch)) {
          return fail(`fatal: invalid reference: ${branch}`);
        }
        if (demo.worktrees.some((entry) => entry.branch === branch)) {
          return fail(`fatal: '${branch}' is already used by worktree`);
        }
      }
      demo.worktrees = [
        ...demo.worktrees,
        {
          path,
          head: demoCommits[0].shortHash,
          branch: mode === "detach" ? null : branch,
          detached: mode === "detach",
          bare: false,
          current: false,
          main: false,
          locked: false,
          lockReason: null,
          prunable: false,
        },
      ];
      return ok(`Preparing worktree (${mode === "new" ? `new branch '${branch}'` : branch || action.target})`);
    }
    case "worktreeRemove":
    case "worktreeRemoveForce": {
      const path = action.path?.trim();
      const entry = demo.worktrees.find((item) => item.path === path);
      if (!entry) return fail(`fatal: '${path}' is not a working tree`);
      if (entry.main) return fail(`fatal: '${path}' is a main working tree`);
      if (entry.path === demo.root) return fail("cannot remove the worktree that is currently open");
      if (entry.locked && action.kind === "worktreeRemove") {
        return fail(`fatal: cannot remove a locked working tree, lock reason: ${entry.lockReason ?? "unknown"}`);
      }
      demo.worktrees = demo.worktrees.filter((item) => item.path !== path);
      return ok();
    }
    case "worktreePrune": {
      const pruned = demo.worktrees.filter((entry) => entry.prunable);
      demo.worktrees = demo.worktrees.filter((entry) => !entry.prunable);
      return ok(pruned.map((entry) => `Removing worktrees/${entry.path.split("/").at(-1)}: gitdir file points to non-existent location`).join("\n"));
    }
    case "branchAt":
      if (demo.branches.some((entry) => entry.name === action.branch)) {
        return fail(`fatal: a branch named '${action.branch}' already exists`);
      }
      demo.branches = [...demo.branches, newDemoBranch(action.branch ?? "branch", false, null)];
      return ok();
    case "fetch":
    case "fetchAll":
    case "pull":
    case "pullMerge":
    case "pullRebase":
    case "push":
    case "forcePush":
    case "rebase":
    case "cherryPick":
    case "revert":
    case "reset":
      return ok();
    // Accepted without changing the demo state: the UI around them still
    // works, and nothing it shows depends on their effect.
    case "renameBranch":
    case "setUpstream":
    case "unsetUpstream":
    case "pushBranch":
    case "deleteRemoteBranch":
    case "pushTo":
    case "stashBranch":
    case "mergeNoFf":
    case "mergeFfOnly":
    case "mergeSquash":
    case "stashPush":
    case "createAnnotatedTag":
    case "pushTag":
    case "pushAllTags":
    case "deleteRemoteTag":
    case "addRemote":
    case "removeRemote":
    case "renameRemote":
    case "setRemoteUrl":
    case "fetchRemote":
    case "worktreeLock":
    case "worktreeUnlock":
    case "lfsInstall":
    case "lfsTrack":
    case "lfsUntrack":
    case "lfsPull":
    case "lfsFetch":
    case "lfsPushAll":
    case "lfsPrune":
    case "sparseSet":
    case "sparseDisable":
    case "sparseReapply":
    case "submoduleUpdate":
    case "submoduleSync":
    case "submoduleAdd":
    case "submoduleDeinit":
    case "submoduleRemove":
    case "ignorePath":
    case "discardAll":
      return ok();
    default: {
      // A kind added to GIT_ACTION_KINDS fails to compile here until the demo decides on it.
      const unreachable: never = kind;
      return fail(`unknown git action: ${String(unreachable)}`);
    }
  }
}

// `demoCommits` is a small, hand-built DAG (not a strict single-parent chain —
// several commits are merges), so ref-to-ref compare walks it with real
// ancestor sets rather than assuming a linear history.

function resolveDemoRef(ref: string): DemoCommit {
  const trimmed = ref.trim();
  const byHash = demoCommits.find((entry) => entry.hash === trimmed || entry.shortHash === trimmed);
  if (byHash) return byHash;
  const byLabel = demoCommits.find((entry) =>
    entry.refs.some(
      (label) =>
        label === trimmed ||
        label === `HEAD -> ${trimmed}` ||
        label === `tag:${trimmed}` ||
        (trimmed === "HEAD" && (label === "HEAD" || label.startsWith("HEAD -> "))),
    ),
  );
  if (byLabel) return byLabel;
  throw new Error(`unknown ref '${ref}'`);
}

function demoAncestors(hash: string): Set<string> {
  const seen = new Set<string>();
  const stack = [hash];
  while (stack.length) {
    const current = stack.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    const commit = demoCommits.find((entry) => entry.hash === current);
    if (commit) stack.push(...commit.parents);
  }
  return seen;
}

function demoMergeBase(aHash: string, bHash: string): string | null {
  const ancestorsA = demoAncestors(aHash);
  const ancestorsB = demoAncestors(bHash);
  // `demoCommits` is already newest-first, so the first hash common to both
  // ancestor sets is the most recent common ancestor.
  const common = demoCommits.find((entry) => ancestorsA.has(entry.hash) && ancestorsB.has(entry.hash));
  return common?.hash ?? null;
}

function asCommitNode({ date, body, files, ...node }: DemoCommit): CommitNode {
  return { ...node };
}

function buildRefCompare(baseInput: string | null, headInput: string, threeDot: boolean): RefCompare {
  const baseRef = baseInput?.trim() || "main";
  const base = resolveDemoRef(baseRef);
  const head = resolveDemoRef(headInput);

  const baseAncestors = demoAncestors(base.hash);
  const headAncestors = demoAncestors(head.hash);
  const aheadCommits = demoCommits.filter((entry) => headAncestors.has(entry.hash) && !baseAncestors.has(entry.hash));
  const behindCommits = demoCommits.filter((entry) => baseAncestors.has(entry.hash) && !headAncestors.has(entry.hash));

  // Three-dot (since merge base) only shows what head itself contributed;
  // two-dot (direct) also surfaces base's own unique changes, since a direct
  // diff includes whatever base did that head never picked up.
  const fileSource = threeDot ? aheadCommits : [...aheadCommits, ...behindCommits];
  const files = new Map<string, CommitFileChange>();
  for (const commit of fileSource) {
    for (const change of commit.files) {
      if (!files.has(change.path)) files.set(change.path, change);
    }
  }

  return {
    base: baseRef,
    head: headInput,
    mergeBase: demoMergeBase(base.hash, head.hash),
    threeDot,
    ahead: aheadCommits.length,
    behind: behindCommits.length,
    files: [...files.values()],
    commits: aheadCommits.map(asCommitNode),
    commitsTruncated: false,
  };
}

// `demoCommits` is ordered newest-first and, for this demo's fixed history,
// `demoCommits[0]` is always HEAD of the current branch. Resolving a ref to
// an index therefore also gives us "everything before this index" as the
// commits since that ref, without needing a real per-branch DAG.
function resolveDemoRefIndex(ref: string): number {
  const byHash = demoCommits.findIndex((entry) => entry.hash === ref || entry.hash.startsWith(ref));
  if (byHash !== -1) return byHash;
  return demoCommits.findIndex((entry) => entry.refs.some((label) => label === ref || label.endsWith(`-> ${ref}`)));
}

function toRebaseCommitNode(entry: DemoCommit): CommitNode {
  const { date, body, files, ...node } = entry;
  return { ...node };
}

function rebasePlan(base: string | null): RebasePlan {
  const baseName = (base && base.trim()) || "main";
  const baseIndex = resolveDemoRefIndex(baseName);
  if (baseIndex === -1) throw new Error(`unknown ref '${baseName}'`);

  const commits = demoCommits
    .slice(0, baseIndex)
    .map(toRebaseCommitNode)
    .reverse(); // oldest first, matching the real backend's contract

  const currentBranchEntry = demo.branches.find((entry) => entry.current);

  return {
    base: baseName,
    mergeBase: demoCommits[baseIndex]?.hash ?? null,
    commits,
    clean: demo.files.length === 0,
    inProgress: demo.op !== null,
    currentBranch: demo.currentBranch,
    upstream: currentBranchEntry?.upstream ?? null,
  };
}

// Git convention: the first line of a message is the subject, a blank line
// then separates it from the (optional) body.
function splitMessage(message: string): { subject: string; body: string } {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const subject = (lines[0] ?? "").trim();
  const body = lines.slice(1).join("\n").replace(/^\n+/, "").trim();
  return { subject, body };
}

function summarizeBody(body: string): string {
  return body.split("\n")[0] ?? "";
}

function dedupeFiles(files: CommitFileChange[]): CommitFileChange[] {
  const byPath = new Map<string, CommitFileChange>();
  for (const entry of files) byPath.set(entry.path, entry);
  return [...byPath.values()];
}

// Mirrors the real backend's interactive_rebase: validate the plan against
// the commits actually between `base` and HEAD, apply
// pick/reword/squash/fixup/drop + reorder, and relink the result onto
// `base`. `steps` is oldest-first, matching the todo-file contract.
function runInteractiveRebase(base: string, steps: RebaseStep[]): GitResult {
  if (demo.op !== null) return fail("a rebase or merge is already in progress");
  if (demo.files.length > 0) return fail("commit or stash your changes before rebasing");

  const baseIndex = resolveDemoRefIndex(base);
  if (baseIndex === -1) return fail(`unknown ref '${base}'`);

  const range = demoCommits.slice(0, baseIndex); // newest first
  if (range.length === 0) return fail(`there are no commits between ${base} and HEAD`);
  if (steps.length !== range.length) {
    return fail(
      "rebase plan must include every commit between the base and HEAD exactly once (drops must be explicit)",
    );
  }

  const byHash = new Map(range.map((entry) => [entry.hash, entry]));
  const seen = new Set<string>();
  for (const item of steps) {
    if (!byHash.has(item.hash)) return fail(`commit ${item.hash} is not part of this rebase`);
    if (seen.has(item.hash)) return fail(`commit ${item.hash} appears more than once in the rebase plan`);
    seen.add(item.hash);
  }
  const firstLive = steps.find((item) => item.action !== "drop");
  if (firstLive && (firstLive.action === "squash" || firstLive.action === "fixup")) {
    return fail("the first commit in a rebase can't be squashed or fixed up");
  }

  const output: DemoCommit[] = [];
  for (const item of steps) {
    const source = byHash.get(item.hash)!;
    switch (item.action) {
      case "drop":
        continue;
      case "pick":
        output.push({ ...source, refs: [] });
        break;
      case "reword": {
        const message = item.message?.trim() ? item.message : source.subject;
        const { subject, body } = splitMessage(message);
        output.push({ ...source, subject, body, bodySummary: summarizeBody(body), refs: [] });
        break;
      }
      case "squash":
      case "fixup": {
        if (output.length === 0) return fail(`cannot ${item.action} without a preceding commit`);
        const prev = output[output.length - 1];
        const files = dedupeFiles([...prev.files, ...source.files]);
        if (item.action === "fixup") {
          output[output.length - 1] = { ...prev, files };
        } else {
          const defaultMessage = `${prev.subject}${prev.body ? `\n\n${prev.body}` : ""}\n\n${source.subject}${source.body ? `\n\n${source.body}` : ""}`;
          const { subject, body } = splitMessage(item.message?.trim() ? item.message : defaultMessage);
          output[output.length - 1] = { ...prev, subject, body, bodySummary: summarizeBody(body), files };
        }
        break;
      }
      default:
        return fail(`unsupported rebase action '${item.action}'`);
    }
  }

  if (output.length === 0) {
    demoCommits.splice(0, baseIndex);
  } else {
    let parentHash = demoCommits[baseIndex].hash;
    for (const entry of output) {
      entry.parents = [parentHash];
      parentHash = entry.hash;
    }
    output[output.length - 1].refs = [`HEAD -> ${demo.currentBranch}`];
    demoCommits.splice(0, baseIndex, ...output.slice().reverse());
  }

  return ok(`Successfully rebased and updated refs/heads/${demo.currentBranch}.`);
}

export async function demoInvoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  switch (command) {
    case "get_repository_state":
      return repositoryState() as T;
    case "get_worktree_status": {
      const { root, gitDir, branches, remotes, remoteUrls, remoteBranches, tags, worktrees, stashes, userName, userEmail, ...status } =
        repositoryState();
      return status as T;
    }
    case "home_dir":
      return "/Users/christine" as T;
    case "get_commit_graph": {
      const skip = Number(args.skip ?? 0);
      const limit = Number(args.limit ?? demoCommits.length);
      const page = demoCommits.slice(skip, skip + limit);
      return { commits: page.map(({ date, body, files, ...node }) => ({ ...node })) } as T;
    }
    case "get_commit_detail": {
      const found = demoCommits.find((entry) => entry.hash === args.hash) ?? resolveDemoRef(String(args.hash));
      if (!found) throw new Error(`unknown commit ${String(args.hash)}`);
      const detail: CommitDetail = {
        hash: found.hash,
        shortHash: found.shortHash,
        parents: found.parents,
        refs: found.refs,
        author: found.author,
        email: found.email,
        // Same shape as the backend's "%d/%m/%Y @ %H:%M".
        date: found.date.replace(/^(\d{4})-(\d{2})-(\d{2}) (\S+)$/, "$3/$2/$1 @ $4"),
        relativeDate: found.relativeDate,
        subject: found.subject,
        body: found.body,
        files: found.files,
      };
      return detail as T;
    }
    case "get_commit_tree":
      return [...new Set(demoCommits.flatMap((entry) => entry.files.map((change) => change.path)))].sort() as T;
    case "get_commit_file_diff": {
      const diff = demoDiffs[String(args.path)] ?? demoDiffs["docs/roadmap.md"];
      return { path: args.path, staged: false, diff, binary: false } as FileDiff as T;
    }
    case "get_file_diff": {
      const path = String(args.path);
      const entry = demo.files.find((item) => item.path === path);
      if (entry?.group === "untracked") {
        const body = untrackedContent
          .split("\n")
          .map((line) => `+${line}`)
          .join("\n");
        return {
          path,
          staged: false,
          diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,6 @@\n${body}`,
          binary: false,
        } as FileDiff as T;
      }
      return { path, staged: Boolean(args.staged), diff: demoDiffs[path] ?? "", binary: false } as FileDiff as T;
    }
    case "get_file_content":
      return `// ${String(args.path)}\n// Demo file content shown in File View mode.\nexport const demo = true;\n` as T;
    case "get_file_blame":
      return demoCommits
        .slice(0, 6)
        .map((entry, index) => `${entry.shortHash} (${entry.author.padEnd(18)} ${entry.date}  ${index + 1}) demo line ${index + 1}`)
        .join("\n") as T;
    case "get_file_history":
      return demoCommits
        .slice(0, 8)
        .map((entry) => `${entry.shortHash}  ${entry.relativeDate.padEnd(12)}  ${entry.author.padEnd(18)}  ${entry.subject}`)
        .join("\n") as T;
    case "get_conflict_file": {
      const path = String(args.path);
      const conflictFile: ConflictFile = {
        path,
        base: `export function call() {\n  return invoke(command);\n}\n`,
        ours: `export function call() {\n  return invoke(command, args);\n}\n`,
        theirs: `export async function call() {\n  return invoke(command, payload);\n}\n`,
        working: `export function call() {\n<<<<<<< HEAD\n  return invoke(command, args);\n=======\n  return invoke(command, payload);\n>>>>>>> feature/hunk-staging\n}\n`,
      };
      return conflictFile as T;
    }
    case "save_conflict_resolution":
      return ok() as T;
    case "apply_hunk":
      return ok() as T;
    case "run_git_action":
      return runAction(args.action as GitAction) as T;
    case "set_repository_path": {
      const path = String(args.path);
      demo.root = path;
      // Switching into another worktree also switches the checked-out branch.
      const worktree = demo.worktrees.find((entry) => entry.path === path);
      if (worktree?.branch) {
        demo.currentBranch = worktree.branch;
        demo.branches = demo.branches.map((entry) => ({ ...entry, current: entry.name === worktree.branch }));
      }
      return repositoryState() as T;
    }
    case "create_repository":
      demo.root = String(args.path);
      return repositoryState() as T;
    case "cancel_clone": {
      const cancel = demoCloneCancelled;
      cancel?.();
      return Boolean(cancel) as T;
    }
    case "inspect_clone_target":
      return demoCloneTarget(String(args.path)) as T;
    case "existing_checkouts":
      return (args.paths as string[]).filter((path) => demoFolder(path)?.isRepo) as T;
    case "open_terminal":
      return fail("terminal is unavailable in browser demo mode") as T;
    case "pick_repository_folder":
      return "/Users/christine/dev/demo-picked" as T;
    case "get_branch_cleanup":
      return branchCleanupReport(
        (args.base as string | null | undefined) ?? null,
        (args.staleDays as number | null | undefined) ?? null,
      ) as T;
    case "get_ref_compare":
      return buildRefCompare((args.base as string | null) ?? null, String(args.head), Boolean(args.threeDot)) as T;
    case "get_ref_file_diff": {
      const baseRef = (args.base as string | null)?.trim() || "main";
      resolveDemoRef(baseRef);
      resolveDemoRef(String(args.head));
      const path = String(args.path);
      const diff = demoDiffs[path] ?? demoDiffs["docs/roadmap.md"];
      return { path, staged: false, diff, binary: false } as FileDiff as T;
    }
    case "gh_status":
      return {
        installed: true,
        authenticated: true,
        login: demoGhLogin,
        host: "github.com",
        protocol: "https",
        message: null,
      } as GhStatus as T;
    case "gh_repo_list":
      return [...demoGhRepos].sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? "")) as T;
    case "gh_repo_parent":
      return (demoGhParents[String(args.nameWithOwner)] ?? null) as T;
    case "list_remote_branches": {
      const repo = demoGhRepos.find((entry) => String(args.url).toLowerCase().includes(entry.nameWithOwner.toLowerCase()));
      const defaultBranch = repo?.defaultBranch ?? "main";
      return { defaultBranch, branches: [defaultBranch, "develop", "release/2026.09", "feature/avatars"] } as RemoteBranches as T;
    }
    case "get_rebase_plan":
      return rebasePlan((args.base as string | null | undefined) ?? null) as T;
    case "run_interactive_rebase":
      return runInteractiveRebase(String(args.base), args.steps as RebaseStep[]) as T;
    case "check_conflicts": {
      const target = String(args.target);
      // The demo's feature branch drifts into conflict with main in one file.
      const conflicts = target.endsWith("main") && demo.currentBranch !== "main";
      return { target, supported: true, upToDate: false, conflicts, files: conflicts ? ["src/App.svelte"] : [] } as T;
    }
    case "get_base_branch":
      return "main" as T;
    case "get_stash_detail": {
      const name = String(args.name);
      const stash = demo.stashes.find((entry) => entry.name === name);
      if (!stash) throw new Error(`unknown stash ${name}`);
      const base = demoCommits[0];
      return {
        hash: h(0x5a),
        shortHash: h(0x5a).slice(0, 8),
        parents: [base.hash],
        refs: [],
        author: base.author,
        email: base.email,
        date: base.date,
        relativeDate: "1 hour ago",
        subject: stash.message,
        body: "",
        files: [{ status: "M", path: "src/App.svelte" }, { status: "A", path: "notes/scratch.md" }],
      } as T;
    }
    case "get_stash_file_diff": {
      const path = String(args.path);
      return { path, staged: false, diff: demoDiffs[path] ?? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,2 @@\n+scratch notes\n+kept in a stash\n`, binary: false } as T;
    }
    case "get_reflog":
      return demoCommits.slice(0, 8).map((entry, index) => ({
        hash: entry.hash,
        shortHash: entry.shortHash,
        selector: `HEAD@{${index}}`,
        action: index === 2 ? "checkout" : index === 4 ? "reset" : "commit",
        message: index === 2 ? "moving from main to feature/commit-details" : entry.subject,
        relativeDate: entry.relativeDate,
      })) as T;
    case "get_file_history_entries":
      return demoCommits
        .filter((entry) => entry.files.some((file) => file.path === String(args.path)))
        .concat(demoCommits.slice(0, 3))
        .slice(0, 6)
        .map((entry, index) => ({
          hash: entry.hash,
          shortHash: entry.shortHash,
          author: entry.author,
          email: entry.email,
          relativeDate: entry.relativeDate,
          subject: entry.subject,
          path: index === 5 ? `old/${String(args.path)}` : String(args.path),
          status: index === 5 ? "A" : "M",
        })) as T;
    case "get_blame_lines": {
      const text = ["<script lang=\"ts\">", "  import { onMount } from \"svelte\";", "", "  let state = null;", "  let commits = [];", "</script>"];
      return text.map((line, index) => {
        const entry = demoCommits[index < 2 ? 6 : index < 4 ? 2 : 0];
        return { hash: entry.hash, shortHash: entry.shortHash, author: entry.author, summary: entry.subject, time: entry.timestamp, line: index + 1, text: line };
      }) as T;
    }
    default: {
      const { demoExtraInvoke, UNHANDLED } = await import("./demoExtras");
      const result = await demoExtraInvoke(command, args);
      if (result === UNHANDLED) throw new Error(`demo backend: unknown command '${command}'`);
      return result as T;
    }
  }
}
