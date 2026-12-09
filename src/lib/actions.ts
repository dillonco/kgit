// The action kinds the backend's run_git_action accepts, as a closed union so
// a typo or a stale kind fails to compile instead of failing at runtime.

/** Every action kind the backend accepts (mirrors ACTION_KINDS in src-tauri/src/lib.rs). */
export const GIT_ACTION_KINDS = [
  "stage", "unstage", "discard", "cleanUntracked", "commit", "commitAmend", "checkoutBranch",
  "createBranch", "deleteBranch", "deleteBranchForce", "branchAt", "checkoutRemote",
  "checkoutCommit", "createTag", "deleteTag", "fetch", "fetchAll", "pull", "pullMerge",
  "pullRebase", "push", "forcePush", "stashCreate", "stashApply", "stashPop", "stashDrop", "merge",
  "rebase", "mergeContinue", "mergeAbort", "rebaseContinue", "rebaseAbort", "cherryPick", "revert",
  "reset", "markResolved", "worktreeAdd", "worktreeRemove", "worktreeRemoveForce", "worktreePrune",
  "renameBranch", "setUpstream", "unsetUpstream", "pushBranch", "deleteRemoteBranch", "pushTo",
  "stashBranch", "mergeNoFf", "mergeFfOnly", "mergeSquash", "stashPush", "createAnnotatedTag",
  "pushTag", "pushAllTags", "deleteRemoteTag", "addRemote", "removeRemote", "renameRemote",
  "setRemoteUrl", "fetchRemote", "worktreeLock", "worktreeUnlock", "lfsInstall", "lfsTrack",
  "lfsUntrack", "lfsPull", "lfsFetch", "lfsPushAll", "lfsPrune", "sparseSet", "sparseDisable",
  "sparseReapply", "submoduleUpdate", "submoduleSync", "submoduleAdd", "submoduleDeinit",
  "submoduleRemove", "ignorePath", "discardAll", "rebaseSkip", "cherryPickContinue",
  "cherryPickAbort", "cherryPickSkip", "revertContinue", "revertAbort", "revertSkip", "amContinue",
  "amAbort", "amSkip",
] as const;
export type GitActionKind = (typeof GIT_ACTION_KINDS)[number];

const kindSet: ReadonlySet<string> = new Set(GIT_ACTION_KINDS);

export function isGitActionKind(value: string): value is GitActionKind {
  return kindSet.has(value);
}

export const PULL_KINDS = ["pullMerge", "pull", "pullRebase"] as const;
export type PullKind = (typeof PULL_KINDS)[number];

/** A stored preference as a pull kind; anything unrecognised is "pull" (fast-forward only). */
export function pullKindOf(value: string | null | undefined): PullKind {
  return (PULL_KINDS as readonly string[]).includes(value ?? "") ? (value as PullKind) : "pull";
}
