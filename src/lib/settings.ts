import type { Profile, Workspace } from "./types";

export type Settings = {
  confirmRisky: boolean;
  clonePath: string;
  graphLimit: number;
  staleDays: number;
  showAvatars: boolean;
  pullMode: string;
  /** Minutes between background `fetch --all --prune`; 0 turns it off. */
  autoFetchMinutes: number;
  refreshOnFocus: boolean;
  detectConflicts: boolean;
  /** Interface zoom, 0.7–1.6. */
  zoom: number;
  showLeftPanel: boolean;
  showRightPanel: boolean;
  /** App names for "Open in editor" / "Open terminal" (macOS `open -a`). */
  editorApp: string;
  terminalApp: string;
  /** Repository paths pinned to ⌥⌘1–9 and the top of the launchpad. */
  favorites: string[];
  profiles: Profile[];
  /** AI features send diffs and file contents to the Claude API; off until the user turns them on. */
  aiEnabled: boolean;
  aiModel: string;
  workspaces: Workspace[];
};

export const defaultSettings: Settings = {
  confirmRisky: true,
  // Filled in from the home directory on first launch (see initClonePath).
  clonePath: "",
  // Commits per page: the graph loads this many, then pages in as you scroll.
  graphLimit: 500,
  staleDays: 30,
  showAvatars: true,
  pullMode: "pull",
  autoFetchMinutes: 5,
  refreshOnFocus: true,
  detectConflicts: true,
  zoom: 1,
  showLeftPanel: true,
  showRightPanel: true,
  editorApp: "",
  terminalApp: "Terminal",
  favorites: [],
  profiles: [],
  aiEnabled: false,
  aiModel: "claude-opus-5-5",
  workspaces: [],
};

/** Clamps and repairs a draft before it is saved. Number inputs can hold blanks,
 * fractions or out-of-range values while the user types. */
export function normalizeSettings(draft: Settings): Settings {
  return {
    ...draft,
    graphLimit: Math.min(5000, Math.max(25, Math.round(Number(draft.graphLimit)) || 500)),
    autoFetchMinutes: Math.min(1440, Math.max(0, Math.round(Number(draft.autoFetchMinutes)) || 0)),
    staleDays: Math.min(3650, Math.max(1, Math.round(Number(draft.staleDays)) || 30)),
  };
}
