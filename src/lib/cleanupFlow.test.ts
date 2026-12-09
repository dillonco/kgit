import { describe, expect, it } from "vitest";
import {
  afterForceDelete,
  afterForceRemove,
  afterRestore,
  attempt,
  buildSections,
  canClose,
  confirmCopy,
  defaultSelection,
  doneSummary,
  initialState,
  isBusy,
  primaryLabel,
  reportOf,
  runPlan,
  transition,
} from "./cleanupFlow";
import type { CleanupState, Plan, ResultLine } from "./cleanupFlow";
import type { BranchAudit, BranchClassification, BranchCleanupReport, GitAction, GitResult, Worktree } from "./types";

function audit(name: string, classification: BranchClassification, extra: Partial<BranchAudit> = {}): BranchAudit {
  return {
    name,
    current: classification === "current",
    isBase: classification === "base",
    head: `${name}-head-sha-0000`,
    shortHead: `${name}-he`,
    upstream: null,
    upstreamGone: classification === "gone",
    ahead: 0,
    behind: 0,
    aheadOfBase: 0,
    behindBase: 0,
    merged: classification === "merged",
    squashMerged: classification === "squashMerged",
    stale: classification === "stale",
    lastCommitUnix: 0,
    lastCommitRelative: "1 day ago",
    worktreePath: null,
    classification,
    ...extra,
  };
}

function worktree(path: string, extra: Partial<Worktree> = {}): Worktree {
  return {
    path,
    head: "abc",
    branch: null,
    detached: false,
    bare: false,
    current: false,
    main: false,
    locked: false,
    lockReason: null,
    prunable: false,
    ...extra,
  };
}

function report(base = "main"): BranchCleanupReport {
  return {
    base,
    staleDays: 30,
    branches: [
      audit("main", "base"),
      audit("work", "current"),
      audit("done", "merged"),
      audit("squashed", "squashMerged"),
      audit("orphan", "gone"),
      audit("old", "stale"),
      audit("live", "active"),
    ],
  };
}

function ok(stdout = ""): GitResult {
  return { ok: true, stdout, stderr: "", code: 0, refresh: true };
}
function fail(stderr: string): GitResult {
  return { ok: false, stdout: "", stderr, code: 1, refresh: false };
}

const plan: Plan = { branches: [audit("done", "merged")], worktrees: [] };
const deleted: ResultLine = { kind: "branch", id: "done", state: "deleted", head: "h", detail: "deleted (was h)" };

describe("cleanup transitions", () => {
  const ready: CleanupState = { kind: "ready", report: report() };

  it("starts auditing", () => {
    expect(initialState).toEqual({ kind: "auditing" });
  });

  it("auditStarted from ready keeps the report as previous", () => {
    expect(transition(ready, { type: "auditStarted" })).toEqual({ kind: "auditing", previous: report() });
  });

  it("auditStarted from auditFailed keeps its previous", () => {
    const failed: CleanupState = { kind: "auditFailed", error: "x", previous: report("dev") };
    expect(transition(failed, { type: "auditStarted" })).toEqual({ kind: "auditing", previous: report("dev") });
  });

  it("auditStarted is ignored while confirming, running or showing results", () => {
    const confirming: CleanupState = { kind: "confirming", report: report(), plan };
    const result: CleanupState = { kind: "result", lines: [] };
    expect(transition(confirming, { type: "auditStarted" })).toBe(confirming);
    expect(transition(result, { type: "auditStarted" })).toBe(result);
  });

  it("auditLoaded moves auditing to ready", () => {
    expect(transition({ kind: "auditing" }, { type: "auditLoaded", report: report() })).toEqual(ready);
  });

  it("auditFailed on the first audit has nothing previous", () => {
    expect(transition({ kind: "auditing" }, { type: "auditFailed", error: "boom" })).toEqual({
      kind: "auditFailed",
      error: "boom",
      previous: undefined,
    });
  });

  it("a failed re-audit keeps the previous report", () => {
    const auditing = transition(ready, { type: "auditStarted" });
    const failed = transition(auditing, { type: "auditFailed", error: "bad base" });
    expect(failed).toEqual({ kind: "auditFailed", error: "bad base", previous: report() });
    expect(reportOf(failed)?.base).toBe("main");
  });

  it("confirmRequested freezes the plan and confirmCancelled returns to ready", () => {
    const confirming = transition(ready, { type: "confirmRequested", plan });
    expect(confirming).toEqual({ kind: "confirming", report: report(), plan });
    expect(transition(confirming, { type: "confirmCancelled" })).toEqual(ready);
  });

  it("the confirmed plan is the one that runs", () => {
    const confirming = transition(ready, { type: "confirmRequested", plan });
    const other: Plan = { branches: [audit("live", "active")], worktrees: [] };
    const running = transition(confirming, { type: "runStarted", plan: other });
    expect(running).toEqual({ kind: "running", report: report(), plan });
  });

  it("runStarted from ready needs a plan", () => {
    expect(transition(ready, { type: "runStarted" })).toBe(ready);
    expect(transition(ready, { type: "runStarted", plan })).toEqual({ kind: "running", report: report(), plan });
  });

  it("runStarted while running is ignored, so a second press cannot start a second run", () => {
    const running: CleanupState = { kind: "running", report: report(), plan };
    expect(transition(running, { type: "runStarted", plan })).toBe(running);
  });

  it("runFinished and runFailed move running to result", () => {
    const running: CleanupState = { kind: "running", report: report(), plan };
    expect(transition(running, { type: "runFinished", lines: [deleted] })).toEqual({ kind: "result", lines: [deleted] });
    expect(transition(running, { type: "runFailed", lines: [deleted], error: "locked" })).toEqual({
      kind: "result",
      lines: [deleted],
      error: "locked",
    });
    expect(transition(ready, { type: "runFinished", lines: [] })).toBe(ready);
  });

  it("lineChanged replaces the line with the same kind and id", () => {
    const worktreeSameId: ResultLine = { kind: "worktree", id: "done", state: "removed", detail: "removed" };
    const result: CleanupState = { kind: "result", lines: [deleted, worktreeSameId] };
    const restored: ResultLine = { kind: "branch", id: "done", state: "restored", detail: "r" };
    expect(transition(result, { type: "lineChanged", line: restored })).toEqual({
      kind: "result",
      lines: [restored, worktreeSameId],
    });
    const unknown: ResultLine = { kind: "branch", id: "nope", state: "restored", detail: "r" };
    expect(transition(result, { type: "lineChanged", line: unknown })).toBe(result);
    expect(transition(ready, { type: "lineChanged", line: restored })).toBe(ready);
  });
});

describe("cleanup busy and close", () => {
  it("closing is blocked while running and while a line is in flight", () => {
    const rows: [CleanupState, boolean][] = [
      [{ kind: "auditing" }, false],
      [{ kind: "auditFailed", error: "x" }, true],
      [{ kind: "ready", report: report() }, true],
      [{ kind: "confirming", report: report(), plan }, true],
      [{ kind: "running", report: report(), plan }, false],
      [{ kind: "result", lines: [deleted] }, true],
      [{ kind: "result", lines: [{ ...deleted, state: "restoring" }] }, false],
      [
        {
          kind: "result",
          lines: [{ kind: "branch", id: "a", state: "failed", head: "h", detail: "", canForce: true, forcing: true }],
        },
        false,
      ],
      [
        {
          kind: "result",
          lines: [{ kind: "worktree", id: "/w", state: "failed", detail: "", canForce: true, force: "running" }],
        },
        false,
      ],
      [
        {
          kind: "result",
          lines: [{ kind: "worktree", id: "/w", state: "failed", detail: "", canForce: true, force: "confirming" }],
        },
        true,
      ],
    ];
    for (const [state, closable] of rows) {
      expect(canClose(state), JSON.stringify(state)).toBe(closable);
      expect(isBusy(state)).toBe(!closable);
    }
  });
});

describe("cleanup summary", () => {
  it("summary is null before a run and always reports after one", () => {
    expect(doneSummary({ kind: "ready", report: report() })).toBeNull();
    expect(doneSummary({ kind: "result", lines: [] })).toBe("Nothing changed");
    expect(
      doneSummary({
        kind: "result",
        lines: [{ kind: "branch", id: "a", state: "failed", head: "h", detail: "", canForce: false, forcing: false }],
      }),
    ).toBe("Nothing changed · 1 failed");
  });

  it("restored branches are not counted in the summary", () => {
    const lines: ResultLine[] = [
      deleted,
      { kind: "branch", id: "b", state: "restored", detail: "" },
      { kind: "worktree", id: "/w", state: "removed", detail: "pruned" },
      { kind: "branch", id: "c", state: "failed", head: "h", detail: "", canForce: false, forcing: false },
    ];
    expect(doneSummary({ kind: "result", lines })).toBe("Deleted 1 branch and removed 1 worktree · 1 failed");
    expect(doneSummary({ kind: "result", lines: [{ kind: "branch", id: "b", state: "restored", detail: "" }] })).toBe("Nothing changed");
  });

  it("pluralises", () => {
    const lines: ResultLine[] = [deleted, { ...deleted, id: "x" }];
    expect(doneSummary({ kind: "result", lines })).toBe("Deleted 2 branches");
  });
});

describe("cleanup helpers", () => {
  it("default selection picks merged, squash-merged and gone branches and their worktrees", () => {
    const worktrees = [
      worktree("/main", { main: true, branch: "main" }),
      worktree("/here", { current: true, branch: "done" }),
      worktree("/done", { branch: "done" }),
      worktree("/live", { branch: "live" }),
      worktree("/gone", { prunable: true }),
    ];
    const selection = defaultSelection(report(), worktrees);
    expect([...selection.branches].sort()).toEqual(["done", "orphan", "squashed"]);
    expect([...selection.worktrees].sort()).toEqual(["/done", "/gone"]);
  });

  it("sections group by classification, current and base under KEPT, titled with the report's base", () => {
    const sections = buildSections(report("trunk"), 14);
    expect(sections.map((s) => [s.key, s.rows.map((r) => r.name)])).toEqual([
      ["merged", ["done"]],
      ["squashMerged", ["squashed"]],
      ["gone", ["orphan"]],
      ["stale", ["old"]],
      ["active", ["live"]],
      ["kept", ["main", "work"]],
    ]);
    expect(sections[0].title).toBe("SAFE TO DELETE · merged into trunk");
    expect(sections[3].title).toBe("STALE · no commits in 14 days");
    expect(buildSections(null, 14)).toEqual([]);
  });

  it("copy describes the plan", () => {
    const mixed: Plan = { branches: [audit("done", "merged"), audit("live", "active")], worktrees: [worktree("/w")] };
    expect(primaryLabel(mixed)).toBe("Delete 2 Branches and 1 Worktree");
    expect(primaryLabel({ branches: [], worktrees: [worktree("/a"), worktree("/b")] })).toBe("Remove 2 Worktrees");
    expect(primaryLabel({ branches: [], worktrees: [] })).toBe("Delete Selected");
    expect(confirmCopy(mixed, "main")).toBe(
      "Delete 2 branches? 1 is not merged into main and will be force-deleted: live. Their tips are kept for restore below. The worktree at /w will be removed.",
    );
  });
});

describe("cleanup run", () => {
  function recorder(respond: (action: GitAction) => GitResult | Error) {
    const calls: GitAction[] = [];
    const run = async (action: GitAction) => {
      calls.push(action);
      const answer = respond(action);
      if (answer instanceof Error) throw answer.message;
      return answer;
    };
    return { calls, run };
  }

  it("runs prune, then worktrees, then branches, choosing force for unmerged", async () => {
    const { calls, run } = recorder(() => ok());
    const result = await runPlan(
      {
        branches: [audit("done", "merged"), audit("live", "active")],
        worktrees: [worktree("/stale", { prunable: true }), worktree("/w")],
      },
      run,
    );
    expect(calls).toEqual([
      { kind: "worktreePrune" },
      { kind: "worktreeRemove", path: "/w" },
      { kind: "deleteBranch", branch: "done" },
      { kind: "deleteBranchForce", branch: "live" },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.lines.map((l) => [l.id, l.state, l.detail])).toEqual([
      ["/stale", "removed", "pruned"],
      ["/w", "removed", "removed"],
      ["done", "deleted", "deleted (was done-he)"],
      ["live", "deleted", "deleted (was live-he)"],
    ]);
  });

  it("a failed prune marks the prunable worktrees failed with the git error", async () => {
    const { run } = recorder((action) => (action.kind === "worktreePrune" ? fail("error: cannot prune\nmore") : ok()));
    const result = await runPlan({ branches: [], worktrees: [worktree("/stale", { prunable: true })] }, run);
    expect(result.lines).toEqual([
      { kind: "worktree", id: "/stale", state: "failed", detail: "error: cannot prune", canForce: false, force: "idle" },
    ]);
  });

  it("git failures become failed lines with the right force affordance", async () => {
    const { run } = recorder((action) =>
      action.kind === "worktreeRemove"
        ? fail("fatal: '/w' contains modified or untracked files, use --force to delete it")
        : fail("error: the branch 'live' is not fully merged."),
    );
    const result = await runPlan({ branches: [audit("live", "active")], worktrees: [worktree("/w")] }, run);
    expect(result.lines[0]).toMatchObject({ kind: "worktree", state: "failed", canForce: true, force: "idle" });
    expect(result.lines[1]).toMatchObject({ kind: "branch", state: "failed", canForce: true, forcing: false });
  });

  it("a rejected run still reaches the result screen with what completed", async () => {
    const { calls, run } = recorder((action) =>
      action.kind === "deleteBranchForce" ? new Error("repository is locked") : ok(),
    );
    const outcome = await runPlan(
      { branches: [audit("done", "merged"), audit("live", "active"), audit("orphan", "merged")], worktrees: [] },
      run,
    );
    expect(calls).toHaveLength(2);
    expect(outcome.error).toBe("repository is locked");
    expect(outcome.lines.map((l) => l.id)).toEqual(["done"]);

    const running: CleanupState = { kind: "running", report: report(), plan };
    const state = transition(running, { type: "runFailed", lines: outcome.lines, error: outcome.error ?? "" });
    expect(state.kind).toBe("result");
    expect(canClose(state)).toBe(true);
    expect(doneSummary(state)).toBe("Deleted 1 branch");
  });

  it("attempt folds both failure channels into an outcome", async () => {
    expect(await attempt(async () => ok(), "x")).toEqual({ ok: true });
    expect(await attempt(async () => fail("bad\nmore"), "x")).toEqual({ ok: false, message: "bad" });
    expect(await attempt(async () => fail(""), "fallback")).toEqual({ ok: false, message: "fallback" });
    expect(
      await attempt(async () => {
        throw "worktree currently open";
      }, "x"),
    ).toEqual({ ok: false, message: "worktree currently open" });
  });

  it("per-line outcomes", () => {
    expect(afterRestore("a", "abcdef123", { ok: true })).toEqual({
      kind: "branch",
      id: "a",
      state: "restored",
      detail: "deleted (was abcdef1) — restored",
    });
    expect(afterRestore("a", "abcdef123", { ok: false, message: "exists" })).toEqual({
      kind: "branch",
      id: "a",
      state: "deleted",
      head: "abcdef123",
      detail: "deleted (was abcdef1) — restore failed: exists",
    });
    expect(afterForceDelete("a", "abcdef123", { ok: true })).toMatchObject({ state: "deleted", head: "abcdef123" });
    expect(afterForceDelete("a", "h", { ok: false, message: "no" })).toEqual({
      kind: "branch",
      id: "a",
      state: "failed",
      head: "h",
      detail: "no",
      canForce: true,
      forcing: false,
    });
    expect(afterForceRemove("/w", { ok: true })).toEqual({ kind: "worktree", id: "/w", state: "removed", detail: "removed" });
    expect(afterForceRemove("/w", { ok: false, message: "no" })).toMatchObject({ state: "failed", force: "idle" });
  });
});
