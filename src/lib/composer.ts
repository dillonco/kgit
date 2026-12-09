// The commit composer's "Amend" box as a state machine keyed to the HEAD it
// amends. Ticking it loads HEAD's message into the fields (saving what was
// typed); if HEAD moves, amend turns itself off rather than rewriting a
// different commit with the old one's message.
import { assertNever } from "./exhaustive";

export type Draft = { message: string; description: string };

export type Amend =
  | { kind: "off" }
  | { kind: "loading"; head: string; saved: Draft }
  | { kind: "ready"; head: string; saved: Draft; loaded: Draft }
  | { kind: "failed"; head: string; saved: Draft; error: string };

export type ComposerEvent =
  | { type: "amendOn"; head: string; current: Draft }
  | { type: "amendLoaded"; head: string; loaded: Draft }
  | { type: "amendFailed"; head: string; error: string }
  | { type: "amendOff"; current: Draft }
  | { type: "committed" }
  /** `current` (the fields now) lets the toggle-off rule decide whether to restore. */
  | { type: "headChanged"; head: string; current?: Draft };

function sameDraft(a: Draft, b: Draft): boolean {
  return a.message === b.message && a.description === b.description;
}

/** Turning amend off puts the saved draft back unless the loaded message was edited
 * (or never arrived, in which case the fields still hold the saved draft). */
function turnOff(amend: Exclude<Amend, { kind: "off" }>, current: Draft): { amend: Amend; draft?: Draft } {
  const untouched = amend.kind !== "ready" || sameDraft(current, amend.loaded);
  return untouched ? { amend: { kind: "off" }, draft: amend.saved } : { amend: { kind: "off" } };
}

/** Next amend state plus the draft to put in the fields (undefined = leave them). */
export function composerReduce(amend: Amend, event: ComposerEvent): { amend: Amend; draft?: Draft } {
  switch (event.type) {
    case "amendOn":
      if (amend.kind !== "off") return { amend };
      return { amend: { kind: "loading", head: event.head, saved: event.current } };
    case "amendLoaded":
      // Only the load for the HEAD being amended applies: this is the request token.
      if (amend.kind !== "loading" || amend.head !== event.head) return { amend };
      return { amend: { kind: "ready", head: amend.head, saved: amend.saved, loaded: event.loaded }, draft: event.loaded };
    case "amendFailed":
      if (amend.kind !== "loading" || amend.head !== event.head) return { amend };
      return { amend: { kind: "failed", head: amend.head, saved: amend.saved, error: event.error } };
    case "amendOff":
      if (amend.kind === "off") return { amend };
      return turnOff(amend, event.current);
    case "committed":
      return { amend: { kind: "off" } };
    case "headChanged":
      if (amend.kind === "off" || amend.head === event.head) return { amend };
      if (event.current) return turnOff(amend, event.current);
      // Without the fields to compare, a loaded message is kept: it may have been edited.
      return amend.kind === "ready" ? { amend: { kind: "off" } } : { amend: { kind: "off" }, draft: amend.saved };
    default:
      return assertNever(event, "composer event");
  }
}

/** False while HEAD's message is loading or after it failed to load. */
export function canCommit(amend: Amend): boolean {
  return amend.kind === "off" || amend.kind === "ready";
}
