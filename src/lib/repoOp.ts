// The merge/rebase/am/cherry-pick/revert a repository is paused in, as one
// value instead of four booleans, with the commands that continue, abort or
// skip it.
import { assertNever } from "./exhaustive";
import type { FileStatus, GitAction, RepoOperation } from "./types";

export type RepoOp = { kind: "none" } | { kind: RepoOperation; conflicted: number };

/** Anything carrying the operation fields; all optional so partial snapshots work. */
export type RepoOpSource = {
  operation?: RepoOperation | null;
  merging?: boolean;
  rebasing?: boolean;
  cherryPicking?: boolean;
  reverting?: boolean;
  files?: Pick<FileStatus, "group">[];
};

function fallbackOperation(source: RepoOpSource): RepoOperation | null {
  // Older backends only send the booleans; the outermost sequencer wins.
  if (source.rebasing) return "rebase";
  if (source.merging) return "merge";
  if (source.cherryPicking) return "cherryPick";
  if (source.reverting) return "revert";
  return null;
}

/** The one operation the repository is paused in. Uses `operation` when the backend
 * sent it; otherwise falls back to the booleans with precedence
 * rebase > merge > cherryPick > revert. `conflicted` counts files in the "conflicted" group. */
export function repoOp(source: RepoOpSource | null | undefined): RepoOp {
  if (!source) return { kind: "none" };
  const kind = source.operation !== undefined ? source.operation : fallbackOperation(source);
  if (!kind) return { kind: "none" };
  const conflicted = (source.files ?? []).filter((file) => file.group === "conflicted").length;
  return { kind, conflicted };
}

/** "Merge" | "Rebase" | "Patch apply" | "Cherry-pick" | "Revert"; "" for none. */
export function opLabel(op: RepoOp): string {
  switch (op.kind) {
    case "none":
      return "";
    case "merge":
      return "Merge";
    case "rebase":
      return "Rebase";
    case "am":
      return "Patch apply";
    case "cherryPick":
      return "Cherry-pick";
    case "revert":
      return "Revert";
    default:
      return assertNever(op, "operation");
  }
}

/** True when Continue can run: an operation is paused and nothing is conflicted. */
export function canContinue(op: RepoOp): boolean {
  return op.kind !== "none" && op.conflicted === 0;
}

export function continueAction(op: RepoOp): GitAction | null {
  switch (op.kind) {
    case "none":
      return null;
    case "merge":
      return { kind: "mergeContinue" };
    case "rebase":
      return { kind: "rebaseContinue" };
    case "am":
      return { kind: "amContinue" };
    case "cherryPick":
      return { kind: "cherryPickContinue" };
    case "revert":
      return { kind: "revertContinue" };
    default:
      return assertNever(op, "operation");
  }
}

export function abortAction(op: RepoOp): GitAction | null {
  switch (op.kind) {
    case "none":
      return null;
    case "merge":
      return { kind: "mergeAbort" };
    case "rebase":
      return { kind: "rebaseAbort" };
    case "am":
      return { kind: "amAbort" };
    case "cherryPick":
      return { kind: "cherryPickAbort" };
    case "revert":
      return { kind: "revertAbort" };
    default:
      return assertNever(op, "operation");
  }
}

export function skipAction(op: RepoOp): GitAction | null {
  switch (op.kind) {
    case "none":
    case "merge":
      return null;
    case "rebase":
      return { kind: "rebaseSkip" };
    case "am":
      return { kind: "amSkip" };
    case "cherryPick":
      return { kind: "cherryPickSkip" };
    case "revert":
      return { kind: "revertSkip" };
    default:
      return assertNever(op, "operation");
  }
}
