import { describe, expect, it, vi } from "vitest";
import type { CommitDetail, GitAction, GitResult, RepositoryState } from "./types";

// Each test gets a fresh copy of the module so mutations to its in-memory
// state (demo.files, demo.branches, ...) never leak between tests.
async function loadDemo() {
  vi.resetModules();
  const { demoInvoke } = await import("./demo");
  return demoInvoke;
}

type Invoke = Awaited<ReturnType<typeof loadDemo>>;

function state(demoInvoke: Invoke) {
  return demoInvoke<RepositoryState>("get_repository_state", {});
}

function act(demoInvoke: Invoke, action: GitAction) {
  return demoInvoke<GitResult>("run_git_action", { action });
}

describe("demo backend", () => {
  it("seeds a repository state with the expected shape", async () => {
    const demoInvoke = await loadDemo();
    const result = await state(demoInvoke);
    expect(result.root).toBe("/Users/christine/dev/kgit");
    expect(result.currentBranch).toBe("feature/commit-details");
    expect(result.files).toHaveLength(5);
    expect(result.branches.find((b) => b.current)?.name).toBe("feature/commit-details");
  });

  it("stages an unstaged file", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "stage", path: "src/App.svelte" });
    expect(result.ok).toBe(true);
    const files = (await state(demoInvoke)).files;
    expect(files.filter((f) => f.path === "src/App.svelte")).toHaveLength(1);
    expect(files.find((f) => f.path === "src/App.svelte")?.group).toBe("staged");
  });

  it("fails to stage a file that doesn't exist", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "stage", path: "nope.txt" });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("nope.txt");
  });

  it("unstages a staged file back to the working tree", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "unstage", path: "src/styles.css" });
    expect(result.ok).toBe(true);
    const files = (await state(demoInvoke)).files;
    expect(files.find((f) => f.path === "src/styles.css")?.group).toBe("unstaged");
  });

  it("commit clears only staged files", async () => {
    const demoInvoke = await loadDemo();
    const before = await state(demoInvoke);
    const stagedBefore = before.files.filter((f) => f.group === "staged").length;
    expect(stagedBefore).toBeGreaterThan(0);

    const result = await act(demoInvoke, { kind: "commit", message: "test" });
    expect(result.ok).toBe(true);
    const files = (await state(demoInvoke)).files;
    expect(files.some((f) => f.group === "staged")).toBe(false);
    expect(files).toHaveLength(before.files.length - stagedBefore);
  });

  it("rejects checking out an unknown branch", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "checkoutBranch", branch: "does-not-exist" });
    expect(result.ok).toBe(false);
  });

  it("checks out an existing branch and updates current", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "checkoutBranch", branch: "main" });
    expect(result.ok).toBe(true);
    const after = await state(demoInvoke);
    expect(after.currentBranch).toBe("main");
    expect(after.branches.filter((b) => b.current)).toHaveLength(1);
    expect(after.branches.find((b) => b.current)?.name).toBe("main");
  });

  it("rejects creating a branch that already exists", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "createBranch", branch: "main" });
    expect(result.ok).toBe(false);
  });

  it("creates and switches to a new branch", async () => {
    const demoInvoke = await loadDemo();
    const result = await act(demoInvoke, { kind: "createBranch", branch: "feature/new-thing" });
    expect(result.ok).toBe(true);
    const after = await state(demoInvoke);
    expect(after.currentBranch).toBe("feature/new-thing");
    expect(after.branches.some((b) => b.name === "feature/new-thing" && b.current)).toBe(true);
  });

  it("refuses to remove the main worktree", async () => {
    const demoInvoke = await loadDemo();
    const before = await state(demoInvoke);
    const main = before.worktrees.find((w) => w.main)!;
    const result = await act(demoInvoke, { kind: "worktreeRemove", path: main.path });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("main working tree");
  });

  it("refuses to remove the currently open worktree", async () => {
    const demoInvoke = await loadDemo();
    const before = await state(demoInvoke);
    const release = before.worktrees.find((w) => w.branch === "release/0.2")!;
    // Switch into the non-main worktree so it becomes the "currently open" one.
    await demoInvoke<RepositoryState>("set_repository_path", { path: release.path });

    const result = await act(demoInvoke, { kind: "worktreeRemove", path: release.path });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("currently open");
  });

  it("adds then removes a linked worktree", async () => {
    const demoInvoke = await loadDemo();
    const add = await act(demoInvoke, {
      kind: "worktreeAdd",
      mode: "new",
      branch: "feature/scratch",
      path: "/tmp/kgit-scratch",
    });
    expect(add.ok).toBe(true);
    expect((await state(demoInvoke)).worktrees.some((w) => w.path === "/tmp/kgit-scratch")).toBe(true);

    const remove = await act(demoInvoke, { kind: "worktreeRemove", path: "/tmp/kgit-scratch" });
    expect(remove.ok).toBe(true);
    expect((await state(demoInvoke)).worktrees.some((w) => w.path === "/tmp/kgit-scratch")).toBe(false);
  });

  it("prunes only the stale worktree", async () => {
    const demoInvoke = await loadDemo();
    const before = await state(demoInvoke);
    const prunableCount = before.worktrees.filter((w) => w.prunable).length;
    expect(prunableCount).toBeGreaterThan(0);

    const result = await act(demoInvoke, { kind: "worktreePrune" });
    expect(result.ok).toBe(true);
    const after = await state(demoInvoke);
    expect(after.worktrees).toHaveLength(before.worktrees.length - prunableCount);
    expect(after.worktrees.every((w) => !w.prunable)).toBe(true);
  });

  it("switching repository path into a worktree checks out its branch", async () => {
    const demoInvoke = await loadDemo();
    const before = await state(demoInvoke);
    const release = before.worktrees.find((w) => w.branch === "release/0.2")!;

    const after = await demoInvoke<RepositoryState>("set_repository_path", { path: release.path });
    expect(after.currentBranch).toBe("release/0.2");
    expect(after.branches.find((b) => b.current)?.name).toBe("release/0.2");
  });

  it("open_terminal is unavailable in the browser demo", async () => {
    const demoInvoke = await loadDemo();
    const result = await demoInvoke<GitResult>("open_terminal", {});
    expect(result.ok).toBe(false);
  });

  it("rejects an unknown command", async () => {
    const demoInvoke = await loadDemo();
    await expect(demoInvoke("not_a_real_command", {})).rejects.toThrow();
  });

  it("rejects an unknown commit hash", async () => {
    const demoInvoke = await loadDemo();
    await expect(demoInvoke("get_commit_detail", { hash: "deadbeef" })).rejects.toThrow();
  });
});

describe("demo backend: amend support", () => {
  it("resolves HEAD to the checked-out commit's full message", async () => {
    vi.resetModules();
    const { demoInvoke } = await import("./demo");
    const head = await demoInvoke<CommitDetail>("get_commit_detail", { hash: "HEAD" });
    expect(head.subject).toBe("feat: commit detail panel with file diffs");
    expect(head.body).toContain("Show metadata");
  });
});

describe("demo backend: paused operations", () => {
  it("reports the operation alongside the booleans", async () => {
    const demoInvoke = await loadDemo();
    expect((await state(demoInvoke)).operation).toBeNull();
    expect((await act(demoInvoke, { kind: "merge", target: "main" })).ok).toBe(false);
    const merging = await state(demoInvoke);
    expect(merging.operation).toBe("merge");
    expect(merging.merging).toBe(true);
    expect(merging.rebasing).toBe(false);
    const status = await demoInvoke<RepositoryState>("get_worktree_status", {});
    expect(status.operation).toBe("merge");
    expect(status.merging).toBe(true);
  });

  it("mark-resolved keeps the merge in progress until continue", async () => {
    const demoInvoke = await loadDemo();
    await act(demoInvoke, { kind: "merge", target: "main" });
    expect((await act(demoInvoke, { kind: "markResolved", path: "src/lib/git.ts" })).ok).toBe(true);
    const resolved = await state(demoInvoke);
    expect(resolved.files.some((f) => f.group === "conflicted")).toBe(false);
    expect(resolved.operation).toBe("merge");
    expect((await act(demoInvoke, { kind: "mergeContinue" })).ok).toBe(true);
    expect((await state(demoInvoke)).operation).toBeNull();
  });

  it("continue is refused while conflicts remain", async () => {
    const demoInvoke = await loadDemo();
    await act(demoInvoke, { kind: "merge", target: "main" });
    const result = await act(demoInvoke, { kind: "mergeContinue" });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("unresolved conflicts");
    expect((await state(demoInvoke)).operation).toBe("merge");
  });

  it("abort clears the operation and the conflicts", async () => {
    const demoInvoke = await loadDemo();
    await act(demoInvoke, { kind: "merge", target: "main" });
    expect((await act(demoInvoke, { kind: "rebaseAbort" })).stderr).toBe("no rebase in progress");
    expect((await act(demoInvoke, { kind: "mergeAbort" })).ok).toBe(true);
    const after = await state(demoInvoke);
    expect(after.operation).toBeNull();
    expect(after.merging).toBe(false);
    expect(after.files.some((f) => f.group === "conflicted")).toBe(false);
  });

  it("a second merge is refused while one is in progress", async () => {
    const demoInvoke = await loadDemo();
    await act(demoInvoke, { kind: "merge", target: "main" });
    const second = await act(demoInvoke, { kind: "merge", target: "main" });
    expect(second.ok).toBe(false);
    expect(second.stderr).toContain("already in progress");
    const files = (await state(demoInvoke)).files.filter((f) => f.group === "conflicted");
    expect(files).toHaveLength(1);
  });

  it("an unknown action kind is rejected", async () => {
    const demoInvoke = await loadDemo();
    const result = await demoInvoke<GitResult>("run_git_action", { action: { kind: "definitelyNotAKind" } });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("unknown git action");
  });
});

describe("demo backend: clone slot", () => {
  async function loadClone() {
    vi.resetModules();
    return import("./demo");
  }

  it("a second clone is refused while one runs", async () => {
    vi.useFakeTimers();
    try {
      const { demoClone, demoInvoke } = await loadClone();
      const first = demoClone({ url: "o/r", path: "/dev/first" }).catch((err: Error) => err.message);
      const second = demoClone({ url: "o/r", path: "/dev/second" }).catch((err: Error) => err.message);
      expect(await second).toBe("A clone is already running.");
      expect(await demoInvoke<boolean>("cancel_clone", {})).toBe(true);
      expect(await first).toBe("Clone cancelled.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishing one clone does not break cancelling the next", async () => {
    vi.useFakeTimers();
    try {
      const { demoClone, demoInvoke } = await loadClone();
      const first = demoClone({ url: "o/r", path: "/dev/first" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await first).root).toBe("/dev/first");
      expect(await demoInvoke<boolean>("cancel_clone", {})).toBe(false);

      const next = demoClone({ url: "o/r", path: "/dev/next" }).catch((err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(200);
      expect(await demoInvoke<boolean>("cancel_clone", {})).toBe(true);
      expect(await next).toBe("Clone cancelled.");
      expect(await demoInvoke<boolean>("cancel_clone", {})).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
