import { describe, expect, it } from "vitest";
import { visibleWarnings, warningsKey, type ConflictWarning, type ConflictWatch } from "./conflictWatch";

const warnings: ConflictWarning[] = [{ target: "origin/main", files: ["src/a.ts", "src/b.ts"] }];

describe("visibleWarnings", () => {
  it("shows a finished check for the current key", () => {
    const watch: ConflictWatch = { kind: "checked", key: "repo|feature", warnings };
    expect(visibleWarnings(watch, "repo|feature", "", "feature")).toEqual(warnings);
  });

  it("nothing shows while a new key is pending", () => {
    expect(visibleWarnings({ kind: "pending", key: "repo|other" }, "repo|other", "", "other")).toEqual([]);
    // A result computed for the previous branch never shows under the new one.
    const old: ConflictWatch = { kind: "checked", key: "repo|feature", warnings };
    expect(visibleWarnings(old, "repo|other", "", "other")).toEqual([]);
  });

  it("nothing shows when off", () => {
    expect(visibleWarnings({ kind: "off" }, "repo|feature", "", "feature")).toEqual([]);
    const checked: ConflictWatch = { kind: "checked", key: "repo|feature", warnings };
    expect(visibleWarnings(checked, "", "", "feature")).toEqual([]);
  });

  it("a dismissed set stays dismissed across re-checks with the same result", () => {
    const dismissed = warningsKey("feature", warnings);
    const first: ConflictWatch = { kind: "checked", key: "repo|feature", warnings };
    expect(visibleWarnings(first, "repo|feature", dismissed, "feature")).toEqual([]);
    const recheck: ConflictWatch = {
      kind: "checked",
      key: "repo|feature",
      warnings: [{ target: "origin/main", files: ["src/b.ts", "src/a.ts"] }],
    };
    expect(visibleWarnings(recheck, "repo|feature", dismissed, "feature")).toEqual([]);
  });

  it("a different set of files shows again", () => {
    const dismissed = warningsKey("feature", warnings);
    const changed: ConflictWarning[] = [{ target: "origin/main", files: ["src/a.ts", "src/c.ts"] }];
    const watch: ConflictWatch = { kind: "checked", key: "repo|feature", warnings: changed };
    expect(visibleWarnings(watch, "repo|feature", dismissed, "feature")).toEqual(changed);
  });
});

describe("warningsKey", () => {
  it("warningsKey ignores order", () => {
    const a: ConflictWarning[] = [
      { target: "origin/main", files: ["x", "y"] },
      { target: "origin/feature", files: ["z"] },
    ];
    const b: ConflictWarning[] = [
      { target: "origin/feature", files: ["z"] },
      { target: "origin/main", files: ["y", "x"] },
    ];
    expect(warningsKey("topic", a)).toBe(warningsKey("topic", b));
  });

  it("depends on the branch and the targets", () => {
    expect(warningsKey("one", warnings)).not.toBe(warningsKey("two", warnings));
    expect(warningsKey("one", warnings)).not.toBe(warningsKey("one", [{ ...warnings[0], target: "main" }]));
  });
});
