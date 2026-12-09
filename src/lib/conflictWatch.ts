// Early conflict warnings ("this branch will conflict with main"), stored with
// the key they were computed for, so a result never shows under another branch
// or repository, and a dismissal is tied to what was found rather than to when.

export type ConflictWarning = { target: string; files: string[] };

export type ConflictWatch =
  | { kind: "off" }
  | { kind: "pending"; key: string }
  | { kind: "checked"; key: string; warnings: ConflictWarning[] };

/** Stable identity of what was found, independent of refresh counters. */
export function warningsKey(branch: string, warnings: ConflictWarning[]): string {
  const entries = warnings
    .map((warning) => `${warning.target}\u0000${[...warning.files].sort().join("\u0000")}`)
    .sort();
  return JSON.stringify([branch, entries]);
}

/** Warnings to show: only for a finished check of the current key, and not dismissed. */
export function visibleWarnings(watch: ConflictWatch, currentKey: string, dismissed: string, branch: string): ConflictWarning[] {
  if (watch.kind !== "checked" || !currentKey || watch.key !== currentKey) return [];
  if (watch.warnings.length === 0) return [];
  if (dismissed && dismissed === warningsKey(branch, watch.warnings)) return [];
  return watch.warnings;
}
