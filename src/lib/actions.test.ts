import { describe, expect, it } from "vitest";
import { GIT_ACTION_KINDS, isGitActionKind, PULL_KINDS, pullKindOf } from "./actions";

describe("action kinds", () => {
  it("kinds are unique", () => {
    expect(new Set(GIT_ACTION_KINDS).size).toBe(GIT_ACTION_KINDS.length);
    expect(GIT_ACTION_KINDS.length).toBe(89);
  });

  it("isGitActionKind accepts every listed kind and rejects others", () => {
    for (const kind of GIT_ACTION_KINDS) expect(isGitActionKind(kind)).toBe(true);
    for (const other of ["", "Stage", "definitelyNotAKind", "toString", "constructor"]) {
      expect(isGitActionKind(other)).toBe(false);
    }
  });

  it('pullKindOf falls back to "pull"', () => {
    for (const kind of PULL_KINDS) expect(pullKindOf(kind)).toBe(kind);
    expect(pullKindOf("rebase")).toBe("pull");
    expect(pullKindOf("")).toBe("pull");
    expect(pullKindOf(null)).toBe("pull");
    expect(pullKindOf(undefined)).toBe("pull");
  });
});
