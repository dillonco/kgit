// The branch-cleanup dialog as one explicit state machine. The component holds a
// single `CleanupState` and moves it only through `transition`, so "can I close
// now?" and "what gets deleted?" are read off the state instead of a handful of
// flags that could disagree.
import { assertNever } from "./exhaustive";
import type { BranchAudit, BranchClassification, BranchCleanupReport, GitAction, GitResult, Worktree } from "./types";

/** What the user confirmed. Frozen at confirm time so the run cannot drift from the copy. */
export type Plan = { branches: BranchAudit[]; worktrees: Worktree[] };

export type ResultLine =
  | { kind: "branch"; id: string; state: "deleted"; head: string; detail: string }
  | { kind: "branch"; id: string; state: "restoring"; head: string; detail: string }
  | { kind: "branch"; id: string; state: "restored"; detail: string }
  | { kind: "branch"; id: string; state: "failed"; head: string; detail: string; canForce: boolean; forcing: boolean }
  | { kind: "worktree"; id: string; state: "removed"; detail: string }
  | { kind: "worktree"; id: string; state: "failed"; detail: string; canForce: boolean; force: "idle" | "confirming" | "running" };

export type CleanupState =
  | { kind: "auditing"; previous?: BranchCleanupReport }
  | { kind: "auditFailed"; error: string; previous?: BranchCleanupReport }
  | { kind: "ready"; report: BranchCleanupReport }
  | { kind: "confirming"; report: BranchCleanupReport; plan: Plan }
  | { kind: "running"; report: BranchCleanupReport; plan: Plan }
  | { kind: "result"; lines: ResultLine[]; error?: string };

export type CleanupEvent =
  | { type: "auditStarted" }
  | { type: "auditLoaded"; report: BranchCleanupReport }
  | { type: "auditFailed"; error: string }
  | { type: "confirmRequested"; plan: Plan }
  | { type: "confirmCancelled" }
  /** From `ready` the event's plan runs; from `confirming` the frozen plan runs and `plan` is ignored. */
  | { type: "runStarted"; plan?: Plan }
  | { type: "runFinished"; lines: ResultLine[] }
  | { type: "runFailed"; lines: ResultLine[]; error: string }
  /** Replaces the result line with the same `kind:id`. */
  | { type: "lineChanged"; line: ResultLine };

export const initialState: CleanupState = { kind: "auditing" };

/** Events that do not apply to the current state return it unchanged (same object). */
export function transition(state: CleanupState, event: CleanupEvent): CleanupState {
  switch (event.type) {
    case "auditStarted":
      if (state.kind === "ready") return { kind: "auditing", previous: state.report };
      if (state.kind === "auditFailed") return { kind: "auditing", previous: state.previous };
      return state;
    case "auditLoaded":
      return state.kind === "auditing" ? { kind: "ready", report: event.report } : state;
    case "auditFailed":
      return state.kind === "auditing" ? { kind: "auditFailed", error: event.error, previous: state.previous } : state;
    case "confirmRequested":
      return state.kind === "ready" ? { kind: "confirming", report: state.report, plan: event.plan } : state;
    case "confirmCancelled":
      return state.kind === "confirming" ? { kind: "ready", report: state.report } : state;
    case "runStarted":
      if (state.kind === "confirming") return { kind: "running", report: state.report, plan: state.plan };
      if (state.kind === "ready" && event.plan) return { kind: "running", report: state.report, plan: event.plan };
      return state;
    case "runFinished":
      return state.kind === "running" ? { kind: "result", lines: event.lines } : state;
    case "runFailed":
      return state.kind === "running" ? { kind: "result", lines: event.lines, error: event.error } : state;
    case "lineChanged": {
      if (state.kind !== "result") return state;
      const key = lineKey(event.line);
      if (!state.lines.some((line) => lineKey(line) === key)) return state;
      return { ...state, lines: state.lines.map((line) => (lineKey(line) === key ? event.line : line)) };
    }
    default:
      return assertNever(event, "cleanup event");
  }
}

export function lineKey(line: { kind: string; id: string }): string {
  return `${line.kind}:${line.id}`;
}

function lineInFlight(line: ResultLine): boolean {
  if (line.kind === "branch") return line.state === "restoring" || (line.state === "failed" && line.forcing);
  return line.state === "failed" && line.force === "running";
}

/** Something is running: an audit, the deletion, or a per-line retry. */
export function isBusy(state: CleanupState): boolean {
  switch (state.kind) {
    case "auditing":
    case "running":
      return true;
    case "result":
      return state.lines.some(lineInFlight);
    case "auditFailed":
    case "ready":
    case "confirming":
      return false;
    default:
      return assertNever(state, "cleanup state");
  }
}

export function canClose(state: CleanupState): boolean {
  return !isBusy(state);
}

/** The report the branch tables render: the live one, or the previous one during/after a re-audit. */
export function reportOf(state: CleanupState): BranchCleanupReport | null {
  switch (state.kind) {
    case "auditing":
    case "auditFailed":
      return state.previous ?? null;
    case "ready":
    case "confirming":
    case "running":
      return state.report;
    case "result":
      return null;
    default:
      return assertNever(state, "cleanup state");
  }
}

/**
 * The close notice once a run has happened, or null before one. A run always
 * reports (even "Nothing changed · 2 failed"), so the main window refreshes
 * after any attempt. Restored branches count as neither deleted nor failed.
 */
export function doneSummary(state: CleanupState): string | null {
  if (state.kind !== "result") return null;
  const lines = state.lines;
  const branchesDeleted = lines.filter((l) => l.kind === "branch" && (l.state === "deleted" || l.state === "restoring")).length;
  const worktreesDone = lines.filter((l) => l.kind === "worktree" && l.state === "removed").length;
  const failed = lines.filter((l) => l.state === "failed").length;
  const parts: string[] = [];
  if (branchesDeleted) parts.push(`deleted ${branchesDeleted} branch${branchesDeleted === 1 ? "" : "es"}`);
  if (worktreesDone) parts.push(`removed ${worktreesDone} worktree${worktreesDone === 1 ? "" : "s"}`);
  let text = parts.length ? parts.join(" and ") : "nothing changed";
  text = text.charAt(0).toUpperCase() + text.slice(1);
  if (failed) text += ` · ${failed} failed`;
  return text;
}

// ---- report helpers -------------------------------------------------------

export type SectionKey = "merged" | "squashMerged" | "gone" | "stale" | "active" | "kept";
export type Section = { key: SectionKey; title: string; rows: BranchAudit[] };

export function deletableClassification(classification: BranchClassification): boolean {
  return classification === "merged" || classification === "squashMerged" || classification === "gone";
}

export function defaultSelection(
  report: BranchCleanupReport,
  worktrees: Worktree[],
): { branches: Set<string>; worktrees: Set<string> } {
  const branchSel = new Set(report.branches.filter((b) => deletableClassification(b.classification)).map((b) => b.name));
  const worktreeSel = new Set<string>();
  for (const wt of worktrees) {
    if (wt.main || wt.current) continue;
    if (wt.prunable || (wt.branch && branchSel.has(wt.branch))) worktreeSel.add(wt.path);
  }
  return { branches: branchSel, worktrees: worktreeSel };
}

export function buildSections(report: BranchCleanupReport | null, days: number): Section[] {
  if (!report) return [];
  const activeBase = report.base;
  const groups: Record<SectionKey, BranchAudit[]> = {
    merged: [],
    squashMerged: [],
    gone: [],
    stale: [],
    active: [],
    kept: [],
  };
  for (const audit of report.branches) {
    if (audit.classification === "current" || audit.classification === "base") groups.kept.push(audit);
    else if (audit.classification === "merged") groups.merged.push(audit);
    else if (audit.classification === "squashMerged") groups.squashMerged.push(audit);
    else if (audit.classification === "gone") groups.gone.push(audit);
    else if (audit.classification === "stale") groups.stale.push(audit);
    else groups.active.push(audit);
  }
  return [
    { key: "merged", title: `SAFE TO DELETE · merged into ${activeBase}`, rows: groups.merged },
    { key: "squashMerged", title: `SQUASH-MERGED · same changes are on ${activeBase}`, rows: groups.squashMerged },
    { key: "gone", title: "UPSTREAM GONE · remote branch was deleted", rows: groups.gone },
    { key: "stale", title: `STALE · no commits in ${days} days`, rows: groups.stale },
    { key: "active", title: "ACTIVE", rows: groups.active },
    { key: "kept", title: "KEPT", rows: groups.kept },
  ];
}

// ---- copy -----------------------------------------------------------------

function branchWord(n: number): string {
  return n === 1 ? "Branch" : "Branches";
}
function worktreeWord(n: number): string {
  return n === 1 ? "Worktree" : "Worktrees";
}

export function primaryLabel(plan: Plan): string {
  const b = plan.branches.length;
  const w = plan.worktrees.length;
  if (b > 0 && w > 0) return `Delete ${b} ${branchWord(b)} and ${w} ${worktreeWord(w)}`;
  if (b > 0) return `Delete ${b} ${branchWord(b)}`;
  if (w > 0) return `Remove ${w} ${worktreeWord(w)}`;
  return "Delete Selected";
}

export function confirmCopy(plan: Plan, base: string): string {
  const audits = plan.branches;
  const forced = audits.filter((audit) => !audit.merged).map((audit) => audit.name);
  let text: string;
  if (forced.length === 0) {
    text = `Delete ${audits.length} merged ${branchWord(audits.length).toLowerCase()}? Their commits stay on ${base}; you can restore any of them from the result list.`;
  } else {
    text = `Delete ${audits.length} ${branchWord(audits.length).toLowerCase()}? ${forced.length} ${forced.length === 1 ? "is" : "are"} not merged into ${base} and will be force-deleted: ${forced.join(", ")}. Their tips are kept for restore below.`;
  }
  if (plan.worktrees.length === 1) {
    text += ` The worktree at ${plan.worktrees[0].path} will be removed.`;
  } else if (plan.worktrees.length > 1) {
    text += ` ${plan.worktrees.length} worktrees will be removed: ${plan.worktrees.map((w) => w.path).join(", ")}.`;
  }
  return text;
}

// ---- running the plan and per-line retries --------------------------------

export type Runner = (action: GitAction) => Promise<GitResult>;
/** A finished git call reduced to what a line needs. A rejection becomes `{ ok: false }` too. */
export type Outcome = { ok: true } | { ok: false; message: string };

export function shortSha(sha: string | undefined): string {
  return (sha ?? "").slice(0, 7);
}

function firstLine(text: string): string {
  return text.split("\n")[0];
}

export function outcomeOf(result: GitResult, fallback: string): Outcome {
  return result.ok ? { ok: true } : { ok: false, message: firstLine(result.stderr || result.stdout || fallback) };
}

/** Runs `run`, folding both failure channels (resolved `ok: false` and rejection) into an Outcome. */
export async function attempt(run: () => Promise<GitResult>, fallback: string): Promise<Outcome> {
  try {
    return outcomeOf(await run(), fallback);
  } catch (err) {
    return { ok: false, message: firstLine(String(err)) || fallback };
  }
}

function deletedLine(id: string, head: string, suffix = ""): ResultLine {
  return { kind: "branch", id, state: "deleted", head, detail: `deleted (was ${shortSha(head)})${suffix}` };
}

/**
 * Deletes the plan in the established order: prune (once, if any worktree is
 * prunable), then each worktree, then each branch (`deleteBranch` when merged,
 * else `deleteBranchForce`). Never rejects: a rejected call ends the run and is
 * returned as `error` alongside the lines that completed before it.
 */
export async function runPlan(plan: Plan, run: Runner): Promise<{ lines: ResultLine[]; error?: string }> {
  const lines: ResultLine[] = [];
  try {
    let pruneFailure: string | null = null;
    if (plan.worktrees.some((w) => w.prunable)) {
      const outcome = outcomeOf(await run({ kind: "worktreePrune" }), "Prune failed");
      if (!outcome.ok) pruneFailure = outcome.message;
    }

    for (const wt of plan.worktrees) {
      if (wt.prunable) {
        lines.push(
          pruneFailure === null
            ? { kind: "worktree", id: wt.path, state: "removed", detail: "pruned" }
            : { kind: "worktree", id: wt.path, state: "failed", detail: pruneFailure, canForce: false, force: "idle" },
        );
        continue;
      }
      const result = await run({ kind: "worktreeRemove", path: wt.path });
      if (result.ok) {
        lines.push({ kind: "worktree", id: wt.path, state: "removed", detail: "removed" });
      } else {
        const dirty = /modified or untracked files|locked working tree|use --force/i.test(result.stderr);
        lines.push({
          kind: "worktree",
          id: wt.path,
          state: "failed",
          detail: firstLine(result.stderr || result.stdout || "Remove failed"),
          canForce: dirty,
          force: "idle",
        });
      }
    }

    for (const audit of plan.branches) {
      const kind = audit.merged ? "deleteBranch" : "deleteBranchForce";
      const result = await run({ kind, branch: audit.name });
      if (result.ok) {
        lines.push(deletedLine(audit.name, audit.head));
      } else {
        lines.push({
          kind: "branch",
          id: audit.name,
          state: "failed",
          head: audit.head,
          detail: firstLine(result.stderr || result.stdout || "Delete failed"),
          canForce: /not fully merged/i.test(result.stderr),
          forcing: false,
        });
      }
    }
    return { lines };
  } catch (err) {
    return { lines, error: String(err) };
  }
}

/** The line after a restore of a deleted branch finished. A failed restore leaves it deleted (and restorable). */
export function afterRestore(id: string, head: string, outcome: Outcome): ResultLine {
  if (outcome.ok) return { kind: "branch", id, state: "restored", detail: `deleted (was ${shortSha(head)}) — restored` };
  return deletedLine(id, head, ` — restore failed: ${outcome.message}`);
}

export function afterForceDelete(id: string, head: string, outcome: Outcome): ResultLine {
  if (outcome.ok) return deletedLine(id, head);
  return { kind: "branch", id, state: "failed", head, detail: outcome.message, canForce: true, forcing: false };
}

export function afterForceRemove(id: string, outcome: Outcome): ResultLine {
  if (outcome.ok) return { kind: "worktree", id, state: "removed", detail: "removed" };
  return { kind: "worktree", id, state: "failed", detail: outcome.message, canForce: true, force: "idle" };
}
