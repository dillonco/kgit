import { describe, expect, it } from "vitest";
import { abortAction, canContinue, continueAction, opLabel, repoOp, skipAction, type RepoOp } from "./repoOp";
import type { RepoOperation } from "./types";

const conflicted = { group: "conflicted" as const };
const unstaged = { group: "unstaged" as const };

describe("repoOp", () => {
  it("none when nothing is in progress", () => {
    expect(repoOp({ merging: false, rebasing: false, cherryPicking: false, reverting: false, files: [unstaged] })).toEqual({
      kind: "none",
    });
    expect(repoOp({ operation: null, files: [] })).toEqual({ kind: "none" });
  });

  it("none for null", () => {
    expect(repoOp(null)).toEqual({ kind: "none" });
    expect(repoOp(undefined)).toEqual({ kind: "none" });
  });

  it("prefers the backend's operation field over the booleans", () => {
    expect(repoOp({ operation: "am", rebasing: true }).kind).toBe("am");
    expect(repoOp({ operation: "cherryPick", merging: true }).kind).toBe("cherryPick");
    // An explicit null from the backend means nothing is paused, whatever the markers say.
    expect(repoOp({ operation: null, merging: true }).kind).toBe("none");
  });

  it("falls back to the booleans with rebase > merge > cherryPick > revert", () => {
    expect(repoOp({ rebasing: true, merging: true, cherryPicking: true, reverting: true }).kind).toBe("rebase");
    expect(repoOp({ merging: true, cherryPicking: true, reverting: true }).kind).toBe("merge");
    expect(repoOp({ cherryPicking: true, reverting: true }).kind).toBe("cherryPick");
    expect(repoOp({ reverting: true }).kind).toBe("revert");
  });

  it("counts conflicted files", () => {
    expect(repoOp({ operation: "merge", files: [conflicted, unstaged, conflicted] })).toEqual({ kind: "merge", conflicted: 2 });
    expect(repoOp({ merging: true })).toEqual({ kind: "merge", conflicted: 0 });
  });

  it("canContinue is false while files are conflicted", () => {
    expect(canContinue(repoOp({ operation: "rebase", files: [conflicted] }))).toBe(false);
    expect(canContinue(repoOp({ operation: "rebase", files: [unstaged] }))).toBe(true);
    expect(canContinue({ kind: "none" })).toBe(false);
  });

  const table: [RepoOperation, string, string, string | null, string][] = [
    ["merge", "mergeContinue", "mergeAbort", null, "Merge"],
    ["rebase", "rebaseContinue", "rebaseAbort", "rebaseSkip", "Rebase"],
    ["am", "amContinue", "amAbort", "amSkip", "Patch apply"],
    ["cherryPick", "cherryPickContinue", "cherryPickAbort", "cherryPickSkip", "Cherry-pick"],
    ["revert", "revertContinue", "revertAbort", "revertSkip", "Revert"],
  ];
  it.each(table)("%s maps to its continue, abort and skip actions and label", (kind, cont, abort, skip, label) => {
    const op: RepoOp = { kind, conflicted: 0 };
    expect(continueAction(op)).toEqual({ kind: cont });
    expect(abortAction(op)).toEqual({ kind: abort });
    expect(skipAction(op)).toEqual(skip === null ? null : { kind: skip });
    expect(opLabel(op)).toBe(label);
  });

  it("merge has no skip", () => {
    expect(skipAction({ kind: "merge", conflicted: 1 })).toBeNull();
  });

  it("none has no actions", () => {
    const none: RepoOp = { kind: "none" };
    expect(continueAction(none)).toBeNull();
    expect(abortAction(none)).toBeNull();
    expect(skipAction(none)).toBeNull();
    expect(opLabel(none)).toBe("");
  });
});
