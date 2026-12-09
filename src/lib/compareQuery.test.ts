import { describe, expect, it } from "vitest";
import { fileAfterCompare, isEmptyCompare, queryKey, sameQuery } from "./compareQuery";
import type { CommitFileChange, CommitNode } from "./types";

const file = { path: "src/App.svelte", status: "M" } as CommitFileChange;
const commit = { hash: "abc" } as CommitNode;

describe("compareQuery", () => {
  it("a direct diff with files but nothing ahead is not empty", () => {
    expect(isEmptyCompare({ files: [file], commits: [] })).toBe(false);
  });

  it("commits without files are not empty", () => {
    expect(isEmptyCompare({ files: [], commits: [commit] })).toBe(false);
  });

  it("no files and no commits is empty", () => {
    expect(isEmptyCompare({ files: [], commits: [] })).toBe(true);
  });

  it("queryKey distinguishes mode and order", () => {
    const a = queryKey({ base: "main", head: "feature", threeDot: true });
    expect(queryKey({ base: "main", head: "feature", threeDot: false })).not.toBe(a);
    expect(queryKey({ base: "feature", head: "main", threeDot: true })).not.toBe(a);
    expect(queryKey({ base: "", head: "mainfeature", threeDot: true })).not.toBe(a);
    expect(queryKey({ base: "main", head: "feature", threeDot: true })).toBe(a);
  });

  it("sameQuery", () => {
    const q = { base: "main", head: "feature", threeDot: true };
    expect(sameQuery(q, { ...q })).toBe(true);
    expect(sameQuery(q, { ...q, threeDot: false })).toBe(false);
    expect(sameQuery(q, { ...q, base: "" })).toBe(false);
    expect(sameQuery(null, null)).toBe(true);
    expect(sameQuery(q, null)).toBe(false);
    expect(sameQuery(null, q)).toBe(false);
  });
});

describe("fileAfterCompare", () => {
  const files = [{ path: "src/a.ts" }, { path: "src/b.ts" }];

  it("reloads the open file's diff when it is still listed (also for a re-run of the same compare)", () => {
    expect(fileAfterCompare("src/a.ts", files)).toBe("reload");
  });

  it("closes the open file when the new result no longer lists it", () => {
    expect(fileAfterCompare("src/gone.ts", files)).toBe("clear");
    expect(fileAfterCompare("src/a.ts", [])).toBe("clear");
  });

  it("does nothing without an open file", () => {
    expect(fileAfterCompare(null, files)).toBe("none");
  });
});
