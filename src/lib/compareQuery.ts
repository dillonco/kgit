import type { RefCompare } from "./types";

/** The refs and mode a compare result belongs to. `base` "" means the default base. */
export type CompareQuery = { base: string; head: string; threeDot: boolean };

export function queryKey(query: CompareQuery): string {
  return `${query.threeDot ? "..." : ".."}\u0000${query.base}\u0000${query.head}`;
}

export function sameQuery(a: CompareQuery | null, b: CompareQuery | null): boolean {
  if (a === null || b === null) return a === b;
  return queryKey(a) === queryKey(b);
}

/** Nothing to show: no changed files and no commits either way (mode-aware — a direct
 * diff can have files with ahead === 0). */
export function isEmptyCompare(compare: Pick<RefCompare, "files" | "commits">): boolean {
  return compare.files.length === 0 && compare.commits.length === 0;
}

/** What a compare result that just arrived does to the open file (`path`, or null):
 * `reload` its diff when the file is still in the new list — also for a re-run of the
 * same query, whose refs may have moved — `clear` it when it is gone, `none` without one. */
export function fileAfterCompare(
  path: string | null,
  files: Pick<RefCompare["files"][number], "path">[],
): "reload" | "clear" | "none" {
  if (path === null) return "none";
  return files.some((entry) => entry.path === path) ? "reload" : "clear";
}
