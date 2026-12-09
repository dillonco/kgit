import { describe, expect, it } from "vitest";
import { canCommit, composerReduce, type Amend, type Draft } from "./composer";

const typed: Draft = { message: "wip: new thing", description: "" };
const headMessage: Draft = { message: "Fix the parser", description: "Handles tabs." };

function loaded(head = "aaa"): Amend {
  const on = composerReduce({ kind: "off" }, { type: "amendOn", head, current: typed }).amend;
  return composerReduce(on, { type: "amendLoaded", head, loaded: headMessage }).amend;
}

describe("composerReduce", () => {
  it("toggling on then off restores the draft", () => {
    const on = composerReduce({ kind: "off" }, { type: "amendOn", head: "aaa", current: typed });
    expect(on.amend).toEqual({ kind: "loading", head: "aaa", saved: typed });
    expect(on.draft).toBeUndefined();
    const ready = composerReduce(on.amend, { type: "amendLoaded", head: "aaa", loaded: headMessage });
    expect(ready.draft).toEqual(headMessage);
    const off = composerReduce(ready.amend, { type: "amendOff", current: headMessage });
    expect(off).toEqual({ amend: { kind: "off" }, draft: typed });
  });

  it("an edited loaded message is kept on toggle off", () => {
    const off = composerReduce(loaded(), { type: "amendOff", current: { ...headMessage, message: "Fix the parser properly" } });
    expect(off).toEqual({ amend: { kind: "off" } });
  });

  it("a late load for an old head is ignored", () => {
    const first = composerReduce({ kind: "off" }, { type: "amendOn", head: "aaa", current: typed }).amend;
    const moved = composerReduce(first, { type: "headChanged", head: "bbb" }).amend;
    const again = composerReduce(moved, { type: "amendOn", head: "bbb", current: typed }).amend;
    const late = composerReduce(again, { type: "amendLoaded", head: "aaa", loaded: headMessage });
    expect(late.amend).toEqual(again);
    expect(late.draft).toBeUndefined();
    const lateFailure = composerReduce(again, { type: "amendFailed", head: "aaa", error: "boom" });
    expect(lateFailure.amend).toEqual(again);
  });

  it("a load arriving after amend was turned off is ignored", () => {
    const on = composerReduce({ kind: "off" }, { type: "amendOn", head: "aaa", current: typed }).amend;
    const off = composerReduce(on, { type: "amendOff", current: typed }).amend;
    expect(composerReduce(off, { type: "amendLoaded", head: "aaa", loaded: headMessage })).toEqual({ amend: { kind: "off" } });
  });

  it("head moving turns amend off", () => {
    const unchanged = composerReduce(loaded("aaa"), { type: "headChanged", head: "aaa", current: headMessage });
    expect(unchanged.amend.kind).toBe("ready");
    const moved = composerReduce(loaded("aaa"), { type: "headChanged", head: "bbb", current: headMessage });
    expect(moved).toEqual({ amend: { kind: "off" }, draft: typed });
    const edited = composerReduce(loaded("aaa"), { type: "headChanged", head: "bbb", current: { message: "edited", description: "" } });
    expect(edited).toEqual({ amend: { kind: "off" } });
  });

  it("cannot commit while loading or after a failed load", () => {
    const on = composerReduce({ kind: "off" }, { type: "amendOn", head: "aaa", current: typed }).amend;
    expect(canCommit(on)).toBe(false);
    const failed = composerReduce(on, { type: "amendFailed", head: "aaa", error: "no HEAD" }).amend;
    expect(failed.kind).toBe("failed");
    expect(canCommit(failed)).toBe(false);
    expect(canCommit(loaded())).toBe(true);
    expect(canCommit({ kind: "off" })).toBe(true);
  });

  it("committed resets", () => {
    expect(composerReduce(loaded(), { type: "committed" })).toEqual({ amend: { kind: "off" } });
  });
});
