// The clone dialog's clone run as an explicit state machine: one clone at a time,
// with progress, a Stop request, and how it ended.
import type { Destination } from "./cloneUtils";
import { assertNever } from "./exhaustive";
import type { CloneProgress } from "./types";

export type CloneRun =
  | { kind: "idle" }
  | { kind: "cloning"; label: string; path: string; parent: string; progress: CloneProgress; stopRequested: boolean }
  | { kind: "failed"; label: string; path: string; error: string }
  | { kind: "stopped" };

export type CloneEvent =
  | { type: "started"; label: string; path: string; parent: string }
  | { type: "progress"; progress: CloneProgress }
  | { type: "stopRequested" }
  | { type: "stopIgnored" } // cancel_clone resolved false: nothing was registered yet
  | { type: "rejected"; error: string }
  | { type: "resolved" }
  | { type: "dismissed" }; // user edits the form after a failure/stop

/** The backend's rejection text for a cancelled clone. */
export const CLONE_CANCELLED = "Clone cancelled.";

/** Returns `run` itself when the event does not apply to it. */
export function cloneReduce(run: CloneRun, event: CloneEvent): CloneRun {
  switch (event.type) {
    case "started":
      if (run.kind === "cloning") return run;
      return {
        kind: "cloning",
        label: event.label,
        path: event.path,
        parent: event.parent,
        progress: { phase: "Starting", percent: null, line: `Cloning ${event.label} into ${event.path}` },
        stopRequested: false,
      };
    case "progress":
      return run.kind === "cloning" ? { ...run, progress: event.progress } : run;
    case "stopRequested":
      return run.kind === "cloning" && !run.stopRequested ? { ...run, stopRequested: true } : run;
    case "stopIgnored":
      return run.kind === "cloning" && run.stopRequested ? { ...run, stopRequested: false } : run;
    case "rejected":
      if (run.kind !== "cloning") return run;
      // Decided by what the backend said, not by whether Stop was clicked: a clone
      // can fail for its own reasons while a Stop is on its way.
      return event.error.includes(CLONE_CANCELLED)
        ? { kind: "stopped" }
        : { kind: "failed", label: run.label, path: run.path, error: event.error };
    case "resolved":
      // Also covers a clone that finished just as Stop was pressed: it opens normally.
      return run.kind === "cloning" ? { kind: "idle" } : run;
    case "dismissed":
      return run.kind === "failed" || run.kind === "stopped" ? { kind: "idle" } : run;
    default:
      return assertNever(event, "clone event");
  }
}

/** A Clone asked for while the destination check is still running waits for it, then:
 * `clone` when the settled destination allows a clone, `drop` when it does not (an
 * existing checkout to open, a folder in the way, or no destination): nothing runs
 * then that the user did not see first. `wait` while the check is still running. */
export function settlePendingClone(destination: Destination): "wait" | "clone" | "drop" {
  switch (destination.kind) {
    case "checking":
      return "wait";
    case "free":
    case "unknown": // a failed check does not block: the backend checks again before cloning
      return "clone";
    case "none":
    case "sameRepo":
    case "otherRepo":
    case "occupied":
      return "drop";
    default:
      return assertNever(destination, "destination");
  }
}
