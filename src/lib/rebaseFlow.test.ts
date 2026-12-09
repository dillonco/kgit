import { describe, expect, it } from "vitest";
import {
  buildRows,
  canClose,
  canStart,
  errorOf,
  planIssue,
  primaryAction,
  rowsIssue,
  rowsOf,
  stepsPayload,
  transition,
} from "./rebaseFlow";
import type { RebaseState, Row } from "./rebaseFlow";
import type { CommitNode, GitResult, RebasePlan } from "./types";

function commit(hash: string, subject = `subject ${hash}`, bodySummary = ""): CommitNode {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents: [],
    refs: [],
    author: "a",
    email: "a@example.com",
    timestamp: 0,
    relativeDate: "now",
    subject,
    bodySummary,
  };
}

function plan(extra: Partial<RebasePlan> = {}): RebasePlan {
  return {
    base: "main",
    mergeBase: "m",
    commits: [commit("aaaaaaa1"), commit("bbbbbbb2", "second", "body")],
    clean: true,
    inProgress: false,
    currentBranch: "feature",
    upstream: null,
    ...extra,
  };
}

const okResult: GitResult = { ok: true, stdout: "", stderr: "", code: 0, refresh: true };

function editing(p = plan()): Extract<RebaseState, { kind: "editing" }> {
  return { kind: "editing", plan: p, rows: buildRows(p), cursor: 0 };
}

function succeeded(undo: "idle" | "confirming" | "running" = "idle"): RebaseState {
  return { kind: "succeeded", plan: plan(), result: okResult, label: "Rebased 2 commits onto main", undo };
}

describe("rebase helpers", () => {
  it("planIssue", () => {
    expect(planIssue(plan({ inProgress: true, clean: false }))).toBe("inProgress");
    expect(planIssue(plan({ clean: false }))).toBe("dirty");
    expect(planIssue(plan({ commits: [] }))).toBe("empty");
    expect(planIssue(plan())).toBeNull();
  });

  it("buildRows picks every commit and seeds the message from subject and body", () => {
    expect(buildRows(plan())).toEqual([
      { hash: "aaaaaaa1", shortHash: "aaaaaaa", subject: "subject aaaaaaa1", bodySummary: "", action: "pick", message: "subject aaaaaaa1" },
      { hash: "bbbbbbb2", shortHash: "bbbbbbb", subject: "second", bodySummary: "body", action: "pick", message: "second\n\nbody" },
    ]);
  });

  it("stepsPayload keeps a message only for reword and non-blank squash", () => {
    const base = buildRows(plan())[0];
    const rows: Row[] = [
      { ...base, hash: "1", action: "reword", message: "new" },
      { ...base, hash: "2", action: "squash", message: "  " },
      { ...base, hash: "3", action: "squash", message: "combined" },
      { ...base, hash: "4", action: "pick", message: "ignored" },
      { ...base, hash: "5", action: "fixup", message: "ignored" },
      { ...base, hash: "6", action: "drop", message: "ignored" },
    ];
    expect(stepsPayload(rows)).toEqual([
      { action: "reword", hash: "1", message: "new" },
      { action: "squash", hash: "2", message: null },
      { action: "squash", hash: "3", message: "combined" },
      { action: "pick", hash: "4", message: null },
      { action: "fixup", hash: "5", message: null },
      { action: "drop", hash: "6", message: null },
    ]);
  });

  it("rowsIssue flags a squashed first live commit and an empty reword", () => {
    const rows = buildRows(plan());
    expect(rowsIssue(rows)).toBe("");
    expect(rowsIssue([{ ...rows[0], action: "drop" }, { ...rows[1], action: "fixup" }])).toBe("first commit can't be squashed");
    expect(rowsIssue([{ ...rows[0], action: "reword", message: " " }, rows[1]])).toBe("reword needs a message");
  });
});

describe("rebase transitions", () => {
  it("loadSucceeded goes to editing, or blocked with the reason", () => {
    const loading: RebaseState = { kind: "loading", base: "" };
    expect(transition(loading, { type: "loadSucceeded", plan: plan() })).toEqual(editing());
    expect(transition(loading, { type: "loadSucceeded", plan: plan({ clean: false }) })).toEqual({
      kind: "blocked",
      reason: "dirty",
      plan: plan({ clean: false }),
      stashing: false,
      error: undefined,
    });
  });

  it("loadStarted from editing keeps the previous plan on screen", () => {
    const next = transition(editing(), { type: "loadStarted", base: "dev" });
    expect(next).toEqual({ kind: "loading", base: "dev", previous: { plan: plan(), rows: buildRows(plan()) } });
    expect(rowsOf(next)).toHaveLength(2);
  });

  it("loadStarted is ignored while confirming, running or after success", () => {
    const confirming = transition(editing(), { type: "startRequested", mode: "interactive", needsConfirm: true });
    expect(transition(confirming, { type: "loadStarted", base: "dev" })).toBe(confirming);
    expect(transition(succeeded(), { type: "loadStarted", base: "dev" })).toEqual(succeeded());
  });

  it("a failed load has nothing to start", () => {
    const loading = transition(editing(), { type: "loadStarted", base: "gone" });
    const failed = transition(loading, { type: "loadFailed", error: "unknown revision" });
    expect(failed).toEqual({ kind: "loadFailed", base: "gone", error: "unknown revision" });
    expect(canStart(failed, "plain")).toBe(false);
    expect(transition(failed, { type: "startRequested", mode: "plain", needsConfirm: false })).toBe(failed);
    expect(primaryAction(failed)).toBeNull();
    expect(rowsOf(failed)).toEqual([]);
    expect(errorOf(failed)).toBe("unknown revision");
    expect(transition(failed, { type: "loadStarted", base: "gone" })).toEqual({ kind: "loading", base: "gone" });
  });

  it("stash: started, failed, then reload", () => {
    const blocked: RebaseState = { kind: "blocked", reason: "dirty", plan: plan({ clean: false }), stashing: false };
    const stashing = transition(blocked, { type: "stashStarted" });
    expect(stashing).toMatchObject({ kind: "blocked", stashing: true });
    expect(transition(stashing, { type: "stashStarted" })).toBe(stashing);
    expect(canClose(stashing)).toBe(false);
    expect(transition(stashing, { type: "stashFailed", error: "nope" })).toMatchObject({ stashing: false, error: "nope" });
    expect(transition(stashing, { type: "loadStarted", base: "main" })).toEqual({ kind: "loading", base: "main" });
    const inProgress: RebaseState = { ...blocked, reason: "inProgress" };
    expect(transition(inProgress, { type: "stashStarted" })).toBe(inProgress);
  });

  it("row edits apply only while editing", () => {
    const state = editing();
    const reworded = transition(state, { type: "setAction", index: 1, action: "reword" });
    expect(rowsOf(reworded)[1].action).toBe("reword");
    const messaged = transition(reworded, { type: "setMessage", index: 1, message: "better" });
    expect(rowsOf(messaged)[1].message).toBe("better");
    const moved = transition(messaged, { type: "moveRow", index: 1, direction: -1 });
    expect(rowsOf(moved).map((r) => r.hash)).toEqual(["bbbbbbb2", "aaaaaaa1"]);
    expect(moved).toMatchObject({ cursor: 0 });
    expect(transition(moved, { type: "moveRow", index: 0, direction: -1 })).toBe(moved);
    expect(transition(moved, { type: "setCursor", index: 1 })).toMatchObject({ cursor: 1 });
    expect(transition(moved, { type: "setCursor", index: 5 })).toBe(moved);
    // The first live commit cannot be folded into nothing.
    expect(transition(state, { type: "setAction", index: 0, action: "squash" })).toBe(state);
  });

  it("rows are frozen while confirming", () => {
    const confirming = transition(editing(), { type: "startRequested", mode: "interactive", needsConfirm: true });
    expect(confirming.kind).toBe("confirming");
    expect(transition(confirming, { type: "setAction", index: 1, action: "drop" })).toBe(confirming);
    expect(transition(confirming, { type: "setMessage", index: 1, message: "x" })).toBe(confirming);
    expect(transition(confirming, { type: "moveRow", index: 1, direction: -1 })).toBe(confirming);
    expect(transition(confirming, { type: "setCursor", index: 1 })).toBe(confirming);
    expect(transition(confirming, { type: "confirmCancelled" })).toEqual(editing());
  });

  it("startRequested without a confirm goes straight to running", () => {
    expect(transition(editing(), { type: "startRequested", mode: "plain", needsConfirm: false })).toMatchObject({
      kind: "running",
      confirmed: false,
    });
  });

  it("startRequested is refused while the rows have an issue", () => {
    const state = editing();
    const bad: RebaseState = { ...state, rows: [{ ...state.rows[0], action: "reword", message: "" }, state.rows[1]] };
    expect(canStart(bad, "interactive")).toBe(false);
    expect(transition(bad, { type: "startRequested", mode: "interactive", needsConfirm: true })).toBe(bad);
  });

  it("start is impossible while running", () => {
    const confirming = transition(editing(), { type: "startRequested", mode: "interactive", needsConfirm: true });
    const running = transition(confirming, { type: "startConfirmed", mode: "interactive" });
    expect(running).toMatchObject({ kind: "running", confirmed: true });
    expect(transition(running, { type: "startConfirmed", mode: "interactive" })).toBe(running);
    expect(transition(running, { type: "startRequested", mode: "interactive", needsConfirm: false })).toBe(running);
    expect(canStart(running, "interactive")).toBe(false);
    expect(primaryAction(running)).toBeNull();
    expect(canClose(running)).toBe(false);
  });

  it("runSucceeded moves running to succeeded", () => {
    const running = transition(editing(), { type: "startRequested", mode: "plain", needsConfirm: false });
    expect(transition(running, { type: "runSucceeded", result: okResult, label: "Rebased 2 commits onto main" })).toEqual(
      succeeded(),
    );
  });

  it("runFailed uses the re-read plan and keeps the user's rows when the commits are unchanged", () => {
    const edited = transition(editing(), { type: "setAction", index: 1, action: "drop" });
    const running = transition(edited, { type: "startRequested", mode: "interactive", needsConfirm: false });
    const fresh = plan({ upstream: "origin/feature" });
    const failed = transition(running, { type: "runFailed", error: "could not apply", plan: fresh });
    expect(failed).toMatchObject({ kind: "editing", plan: fresh, error: "could not apply" });
    expect(rowsOf(failed)[1].action).toBe("drop");
  });

  it("runFailed rebuilds the rows when the commits changed, and blocks when the tree is dirty", () => {
    const running = transition(editing(), { type: "startRequested", mode: "plain", needsConfirm: false });
    const changed = plan({ commits: [commit("ccccccc3")] });
    expect(transition(running, { type: "runFailed", error: "e", plan: changed })).toEqual({
      ...editing(changed),
      error: "e",
    });
    const dirty = plan({ clean: false });
    expect(transition(running, { type: "runFailed", error: "e", plan: dirty })).toEqual({
      kind: "blocked",
      reason: "dirty",
      plan: dirty,
      stashing: false,
      error: "e",
    });
    expect(transition(running, { type: "runFailed", error: "e", plan: null })).toEqual({ ...editing(), error: "e" });
  });

  it("undo: request, cancel, start, fail", () => {
    const requested = transition(succeeded(), { type: "undoRequested" });
    expect(requested).toEqual(succeeded("confirming"));
    expect(transition(requested, { type: "undoCancelled" })).toEqual({ ...succeeded(), undo: "idle" });
    const undoing = transition(requested, { type: "undoStarted" });
    expect(undoing).toEqual({ ...succeeded("running"), error: undefined });
    expect(transition(undoing, { type: "undoStarted" })).toBe(undoing);
  });

  it("a failed undo stays on the result with the error", () => {
    const undoing = transition(transition(succeeded(), { type: "undoRequested" }), { type: "undoStarted" });
    const failed = transition(undoing, { type: "undoFailed", error: "fatal: ORIG_HEAD missing" });
    expect(failed).toMatchObject({ kind: "succeeded", undo: "idle", error: "fatal: ORIG_HEAD missing" });
    expect(errorOf(failed)).toBe("fatal: ORIG_HEAD missing");
    expect(primaryAction(failed)).toBe("done");
  });
});

describe("rebase by-state tables", () => {
  const confirming: RebaseState = { kind: "confirming", plan: plan(), rows: buildRows(plan()), cursor: 0 };
  const running: RebaseState = { kind: "running", plan: plan(), rows: buildRows(plan()), cursor: 0, confirmed: true };
  const states: [string, RebaseState][] = [
    ["loading", { kind: "loading", base: "main" }],
    ["loadFailed", { kind: "loadFailed", base: "main", error: "e" }],
    ["blocked", { kind: "blocked", reason: "dirty", plan: plan({ clean: false }), stashing: false }],
    ["stashing", { kind: "blocked", reason: "dirty", plan: plan({ clean: false }), stashing: true }],
    ["editing", editing()],
    ["confirming", confirming],
    ["running", running],
    ["succeeded", succeeded("idle")],
    ["undo confirming", succeeded("confirming")],
    ["undo running", succeeded("running")],
  ];

  it("primary action by state", () => {
    expect(Object.fromEntries(states.map(([name, state]) => [name, primaryAction(state)]))).toEqual({
      loading: null,
      loadFailed: null,
      blocked: null,
      stashing: null,
      editing: "requestStart",
      confirming: "start",
      running: null,
      succeeded: "done",
      "undo confirming": "undo",
      "undo running": null,
    });
  });

  it("canClose by state", () => {
    expect(Object.fromEntries(states.map(([name, state]) => [name, canClose(state)]))).toEqual({
      loading: true,
      loadFailed: true,
      blocked: true,
      stashing: false,
      editing: true,
      confirming: true,
      running: false,
      succeeded: true,
      "undo confirming": true,
      "undo running": false,
    });
  });

  it("canStart only from a valid editing or confirming state", () => {
    expect(states.filter(([, state]) => canStart(state, "interactive")).map(([name]) => name)).toEqual([
      "editing",
      "confirming",
    ]);
  });
});
