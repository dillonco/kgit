// The rebase dialog as one explicit state machine. Every control and shortcut
// asks the current `RebaseState` whether it applies, so a run can only start
// from a validated plan, and only once.
import { assertNever } from "./exhaustive";
import type { CommitNode, GitResult, RebaseAction, RebasePlan, RebaseStep } from "./types";

export type Row = {
  hash: string;
  shortHash: string;
  subject: string;
  bodySummary: string;
  action: RebaseAction;
  message: string;
};

/** Why a loaded plan cannot be edited: a rebase/merge is in progress, the tree is dirty, or nothing to replay. */
export type Blocked = "inProgress" | "dirty" | "empty";

export type RebaseState =
  | { kind: "loading"; base: string; previous?: { plan: RebasePlan; rows: Row[] } }
  | { kind: "loadFailed"; base: string; error: string }
  | { kind: "blocked"; reason: Blocked; plan: RebasePlan; stashing: boolean; error?: string }
  | { kind: "editing"; plan: RebasePlan; rows: Row[]; cursor: number; error?: string }
  /** Rows are frozen: no row event applies until the confirm is cancelled. */
  | { kind: "confirming"; plan: RebasePlan; rows: Row[]; cursor: number }
  /** `confirmed`: the run went through the confirm step (its copy stays on screen while running). */
  | { kind: "running"; plan: RebasePlan; rows: Row[]; cursor: number; confirmed: boolean }
  | {
      kind: "succeeded";
      plan: RebasePlan;
      result: GitResult;
      label: string;
      undo: "idle" | "confirming" | "running";
      error?: string;
    };

export type RebaseEvent =
  | { type: "loadStarted"; base: string }
  | { type: "loadSucceeded"; plan: RebasePlan }
  | { type: "loadFailed"; error: string }
  | { type: "stashStarted" }
  | { type: "stashFailed"; error: string }
  | { type: "setAction"; index: number; action: RebaseAction }
  | { type: "setMessage"; index: number; message: string }
  | { type: "moveRow"; index: number; direction: -1 | 1 }
  | { type: "setCursor"; index: number }
  /** From `editing`: to `confirming` when a confirm is required, else straight to `running`. */
  | { type: "startRequested"; mode: RebaseMode; needsConfirm: boolean }
  | { type: "confirmCancelled" }
  | { type: "startConfirmed"; mode: RebaseMode }
  | { type: "runSucceeded"; result: GitResult; label: string }
  /** `plan` is the plan re-read after the failure (null when it could not be read). */
  | { type: "runFailed"; error: string; plan: RebasePlan | null }
  | { type: "undoRequested" }
  | { type: "undoCancelled" }
  | { type: "undoStarted" }
  | { type: "undoFailed"; error: string };

export type RebaseMode = "interactive" | "plain";

export function planIssue(plan: RebasePlan): Blocked | null {
  if (plan.inProgress) return "inProgress";
  if (!plan.clean) return "dirty";
  if (plan.commits.length === 0) return "empty";
  return null;
}

export function buildRows(plan: RebasePlan): Row[] {
  return plan.commits.map(rowFor);
}

function rowFor(commit: CommitNode): Row {
  return {
    hash: commit.hash,
    shortHash: commit.shortHash,
    subject: commit.subject,
    bodySummary: commit.bodySummary,
    action: "pick",
    message: commit.bodySummary ? `${commit.subject}\n\n${commit.bodySummary}` : commit.subject,
  };
}

export function firstLiveIndex(rows: Row[]): number {
  return rows.findIndex((row) => row.action !== "drop");
}

/** What is wrong with the edited rows, as shown under the list; "" when nothing. */
export function rowsIssue(rows: Row[]): string {
  const first = firstLiveIndex(rows);
  if (first !== -1 && (rows[first].action === "squash" || rows[first].action === "fixup")) {
    return "first commit can't be squashed";
  }
  if (rows.some((row) => row.action === "reword" && !row.message.trim())) {
    return "reword needs a message";
  }
  return "";
}

/** Message only for reword, and for squash when non-blank; otherwise null. */
export function stepsPayload(rows: Row[]): RebaseStep[] {
  return rows.map((row) => ({
    action: row.action,
    hash: row.hash,
    message: row.action === "reword" || (row.action === "squash" && row.message.trim()) ? row.message : null,
  }));
}

/** The rows of a startable state are valid (plain mode replays every commit as-is, so only interactive edits can be invalid). */
export function canStart(state: RebaseState, mode: RebaseMode): boolean {
  if (state.kind !== "editing" && state.kind !== "confirming") return false;
  if (state.rows.length === 0) return false;
  return mode === "plain" || !rowsIssue(state.rows);
}

export function canClose(state: RebaseState): boolean {
  switch (state.kind) {
    case "running":
      return false;
    case "succeeded":
      return state.undo !== "running";
    case "blocked":
      return !state.stashing;
    case "loading":
    case "loadFailed":
    case "editing":
    case "confirming":
      return true;
    default:
      return assertNever(state, "rebase state");
  }
}

/** What ⌘↩ does in this state; null when it does nothing. */
export type PrimaryAction = "requestStart" | "start" | "undo" | "done";
export function primaryAction(state: RebaseState): PrimaryAction | null {
  switch (state.kind) {
    case "editing":
      return "requestStart";
    case "confirming":
      return "start";
    case "succeeded":
      if (state.undo === "confirming") return "undo";
      if (state.undo === "idle") return "done";
      return null;
    case "loading":
    case "loadFailed":
    case "blocked":
    case "running":
      return null;
    default:
      return assertNever(state, "rebase state");
  }
}

/** Rows to render: the live ones, or the previous plan's while a new base loads. */
export function rowsOf(state: RebaseState): Row[] {
  switch (state.kind) {
    case "editing":
    case "confirming":
    case "running":
      return state.rows;
    case "loading":
      return state.previous?.rows ?? [];
    default:
      return [];
  }
}

export function errorOf(state: RebaseState): string {
  switch (state.kind) {
    case "loadFailed":
      return state.error;
    case "blocked":
    case "editing":
    case "succeeded":
      return state.error ?? "";
    default:
      return "";
  }
}

function sameCommits(a: RebasePlan, b: RebasePlan): boolean {
  return a.commits.length === b.commits.length && a.commits.every((commit, i) => commit.hash === b.commits[i].hash);
}

function afterLoad(plan: RebasePlan, error?: string): RebaseState {
  const reason = planIssue(plan);
  if (reason) return { kind: "blocked", reason, plan, stashing: false, error };
  return { kind: "editing", plan, rows: buildRows(plan), cursor: 0, error };
}

function editRows(state: RebaseState, edit: (rows: Row[], cursor: number) => { rows: Row[]; cursor: number } | null): RebaseState {
  if (state.kind !== "editing") return state;
  const next = edit(state.rows, state.cursor);
  if (!next) return state;
  return { ...state, rows: next.rows, cursor: next.cursor };
}

/** Events that do not apply to the current state return it unchanged (same object). */
export function transition(state: RebaseState, event: RebaseEvent): RebaseState {
  switch (event.type) {
    case "loadStarted":
      switch (state.kind) {
        case "editing":
          return { kind: "loading", base: event.base, previous: { plan: state.plan, rows: state.rows } };
        case "loading":
          return { kind: "loading", base: event.base, previous: state.previous };
        case "blocked":
        case "loadFailed":
          return { kind: "loading", base: event.base };
        default:
          return state;
      }
    case "loadSucceeded":
      return state.kind === "loading" ? afterLoad(event.plan) : state;
    case "loadFailed":
      return state.kind === "loading" ? { kind: "loadFailed", base: state.base, error: event.error } : state;
    case "stashStarted":
      return state.kind === "blocked" && state.reason === "dirty" && !state.stashing
        ? { kind: "blocked", reason: state.reason, plan: state.plan, stashing: true }
        : state;
    case "stashFailed":
      return state.kind === "blocked" && state.stashing ? { ...state, stashing: false, error: event.error } : state;
    case "setAction":
      return editRows(state, (rows, cursor) => {
        const row = rows[event.index];
        if (!row) return null;
        if ((event.action === "squash" || event.action === "fixup") && event.index === firstLiveIndex(rows)) return null;
        return { rows: rows.map((r, i) => (i === event.index ? { ...r, action: event.action } : r)), cursor };
      });
    case "setMessage":
      return editRows(state, (rows, cursor) =>
        rows[event.index]
          ? { rows: rows.map((r, i) => (i === event.index ? { ...r, message: event.message } : r)), cursor }
          : null,
      );
    case "moveRow":
      return editRows(state, (rows) => {
        const target = event.index + event.direction;
        if (!rows[event.index] || target < 0 || target >= rows.length) return null;
        const next = rows.slice();
        [next[event.index], next[target]] = [next[target], next[event.index]];
        return { rows: next, cursor: target };
      });
    case "setCursor":
      return editRows(state, (rows, cursor) =>
        event.index >= 0 && event.index < rows.length && event.index !== cursor ? { rows, cursor: event.index } : null,
      );
    case "startRequested":
      if (state.kind !== "editing" || !canStart(state, event.mode)) return state;
      if (event.needsConfirm) return { kind: "confirming", plan: state.plan, rows: state.rows, cursor: state.cursor };
      return { kind: "running", plan: state.plan, rows: state.rows, cursor: state.cursor, confirmed: false };
    case "confirmCancelled":
      return state.kind === "confirming" ? { kind: "editing", plan: state.plan, rows: state.rows, cursor: state.cursor } : state;
    case "startConfirmed":
      return state.kind === "confirming" && canStart(state, event.mode)
        ? { kind: "running", plan: state.plan, rows: state.rows, cursor: state.cursor, confirmed: true }
        : state;
    case "runSucceeded":
      return state.kind === "running"
        ? { kind: "succeeded", plan: state.plan, result: event.result, label: event.label, undo: "idle" }
        : state;
    case "runFailed": {
      if (state.kind !== "running") return state;
      const fresh = event.plan;
      if (!fresh) return { kind: "editing", plan: state.plan, rows: state.rows, cursor: state.cursor, error: event.error };
      if (planIssue(fresh) === null && sameCommits(state.plan, fresh)) {
        // Same commits to replay: keep what the user edited.
        return { kind: "editing", plan: fresh, rows: state.rows, cursor: state.cursor, error: event.error };
      }
      return afterLoad(fresh, event.error);
    }
    case "undoRequested":
      return state.kind === "succeeded" && state.undo === "idle" ? { ...state, undo: "confirming", error: undefined } : state;
    case "undoCancelled":
      return state.kind === "succeeded" && state.undo === "confirming" ? { ...state, undo: "idle" } : state;
    case "undoStarted":
      return state.kind === "succeeded" && state.undo === "confirming" ? { ...state, undo: "running", error: undefined } : state;
    case "undoFailed":
      return state.kind === "succeeded" && state.undo === "running" ? { ...state, undo: "idle", error: event.error } : state;
    default:
      return assertNever(event, "rebase event");
  }
}
