// Live repository updates from the backend file watcher (src-tauri/src/watch.rs).
import { isDemo, call } from "./git";
import { assertNever } from "./exhaustive";

export interface RepoChange {
  root: string;
  worktree: boolean;
  index: boolean;
  refs: boolean;
}

/** Starts watching the open repository and calls `onChange` for each burst
 * of changes. Resolves to an unsubscribe function; a no-op in the demo. */
export async function watchRepository(onChange: (change: RepoChange) => void): Promise<() => void> {
  if (isDemo) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<RepoChange>("repo-changed", (event) => onChange(event.payload));
  try {
    await call("watch_repository");
  } catch (err) {
    // The caller never gets the unsubscribe function, so drop the listener here.
    unlisten();
    throw err;
  }
  return unlisten;
}

/** What a change needs: a full state + graph reload, a status-only reload, or nothing. */
export function refreshScope(change: Pick<RepoChange, "worktree" | "index" | "refs">): "full" | "status" | null {
  if (change.refs) return "full";
  if (change.worktree || change.index) return "status";
  return null;
}

export type LiveScope = "full" | "status";
/** The background-refresh queue: at most one refresh runs; changes arriving meanwhile coalesce. */
export type LiveQueue = { running: boolean; queued: LiveScope | null };
export const idleLive: LiveQueue = { running: false, queued: null };

/** "full" absorbs "status". */
export function mergeScope(a: LiveScope | null, b: LiveScope | null): LiveScope | null {
  if (a === "full" || b === "full") return "full";
  return a ?? b;
}

export type LiveEvent =
  | { type: "change"; scope: LiveScope } // queue it (coalesced)
  | { type: "started" } // the runner took the queued scope: running = true, queued = null
  | { type: "finished" }; // running = false (queued is kept)

export function liveReduce(queue: LiveQueue, event: LiveEvent): LiveQueue {
  switch (event.type) {
    case "change":
      return { ...queue, queued: mergeScope(queue.queued, event.scope) };
    case "started":
      return { running: true, queued: null };
    case "finished":
      return { ...queue, running: false };
    default:
      return assertNever(event, "live event");
  }
}

/** What the runner should do now: the scope to refresh, "wait" (something is queued but a
 * user action holds the repo, or a refresh is already running), or null (nothing queued). */
export function liveNext(queue: LiveQueue, busy: boolean): LiveScope | "wait" | null {
  if (!queue.queued) return null;
  // A change that lands during a user action is kept, not dropped, and runs once it ends.
  if (busy || queue.running) return "wait";
  return queue.queued;
}
