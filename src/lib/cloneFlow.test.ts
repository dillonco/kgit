import { describe, expect, it } from "vitest";
import { CLONE_CANCELLED, cloneReduce, settlePendingClone, type CloneEvent, type CloneRun } from "./cloneFlow";
import { destinationBlocksClone, type Destination } from "./cloneUtils";

const started: CloneEvent = { type: "started", label: "o/r", path: "/dev/r", parent: "/dev" };

function cloning(stopRequested = false): CloneRun {
  const run = cloneReduce({ kind: "idle" }, started);
  return stopRequested ? cloneReduce(run, { type: "stopRequested" }) : run;
}

describe("cloneReduce", () => {
  it("starts with a progress line naming the source and the folder", () => {
    expect(cloning()).toEqual({
      kind: "cloning",
      label: "o/r",
      path: "/dev/r",
      parent: "/dev",
      progress: { phase: "Starting", percent: null, line: "Cloning o/r into /dev/r" },
      stopRequested: false,
    });
  });

  it("tracks progress while cloning", () => {
    const progress = { phase: "Receiving objects", percent: 40, line: "40%" };
    const run = cloneReduce(cloning(), { type: "progress", progress });
    expect(run.kind === "cloning" && run.progress).toEqual(progress);
  });

  it("progress after the run ended is ignored", () => {
    const progress = { phase: "Resolving deltas", percent: 99, line: "" };
    for (const run of [
      { kind: "idle" } as CloneRun,
      cloneReduce(cloning(), { type: "rejected", error: "boom" }),
      cloneReduce(cloning(), { type: "rejected", error: CLONE_CANCELLED }),
    ]) {
      expect(cloneReduce(run, { type: "progress", progress })).toBe(run);
    }
  });

  it("a failure after Stop was clicked is reported as a failure", () => {
    const run = cloneReduce(cloning(true), { type: "rejected", error: "fatal: repository not found" });
    expect(run).toEqual({ kind: "failed", label: "o/r", path: "/dev/r", error: "fatal: repository not found" });
  });

  it("a cancellation is reported as stopped", () => {
    expect(cloneReduce(cloning(true), { type: "rejected", error: `Error: ${CLONE_CANCELLED}` })).toEqual({
      kind: "stopped",
    });
  });

  it("an ignored stop re-enables Stop", () => {
    const run = cloneReduce(cloning(true), { type: "stopIgnored" });
    expect(run.kind === "cloning" && run.stopRequested).toBe(false);
    expect(cloneReduce(run, { type: "stopRequested" })).toMatchObject({ kind: "cloning", stopRequested: true });
  });

  it("resolved returns to idle", () => {
    expect(cloneReduce(cloning(), { type: "resolved" })).toEqual({ kind: "idle" });
    // A clone that finished as Stop arrived opens normally.
    expect(cloneReduce(cloning(true), { type: "resolved" })).toEqual({ kind: "idle" });
  });

  it("editing the form dismisses a failure or a stop", () => {
    expect(cloneReduce(cloneReduce(cloning(), { type: "rejected", error: "x" }), { type: "dismissed" })).toEqual({
      kind: "idle",
    });
    expect(cloneReduce({ kind: "stopped" }, { type: "dismissed" })).toEqual({ kind: "idle" });
  });

  it("a new clone can start after a failure or a stop", () => {
    expect(cloneReduce({ kind: "stopped" }, started).kind).toBe("cloning");
    expect(cloneReduce({ kind: "failed", label: "a", path: "/a", error: "e" }, started).kind).toBe("cloning");
  });

  const states: [string, CloneRun][] = [
    ["idle", { kind: "idle" }],
    ["cloning", cloning()],
    ["cloning (stop requested)", cloning(true)],
    ["failed", { kind: "failed", label: "o/r", path: "/dev/r", error: "e" }],
    ["stopped", { kind: "stopped" }],
  ];
  const events: CloneEvent[] = [
    started,
    { type: "progress", progress: { phase: "p", percent: 1, line: "" } },
    { type: "stopRequested" },
    { type: "stopIgnored" },
    { type: "rejected", error: "e" },
    { type: "resolved" },
    { type: "dismissed" },
  ];
  // Which events change which states; every other pair must return the state itself.
  const applies: Record<string, CloneEvent["type"][]> = {
    idle: ["started"],
    cloning: ["progress", "stopRequested", "rejected", "resolved"],
    "cloning (stop requested)": ["progress", "stopIgnored", "rejected", "resolved"],
    failed: ["started", "dismissed"],
    stopped: ["started", "dismissed"],
  };
  const pairs = states.flatMap(([name, run]) =>
    events.filter((event) => !applies[name].includes(event.type)).map((event) => [name, event.type, run, event] as const),
  );

  it.each(pairs)("%s ignores %s", (_name, _type, run, event) => {
    expect(cloneReduce(run, event)).toBe(run);
  });
});

describe("settlePendingClone", () => {
  it("keeps waiting while the destination is being checked", () => {
    expect(settlePendingClone({ kind: "checking", path: "/a" })).toBe("wait");
  });

  it("clones once the folder turns out free, or the check failed (the backend checks again)", () => {
    expect(settlePendingClone({ kind: "free", path: "/a" })).toBe("clone");
    expect(settlePendingClone({ kind: "unknown", path: "/a" })).toBe("clone");
  });

  it("never runs anything unseen for an existing checkout or a blocked folder", () => {
    expect(settlePendingClone({ kind: "sameRepo", path: "/a", resolvedPath: "/a" })).toBe("drop");
    expect(settlePendingClone({ kind: "otherRepo", path: "/a" })).toBe("drop");
    expect(settlePendingClone({ kind: "occupied", path: "/a" })).toBe("drop");
    expect(settlePendingClone({ kind: "none" })).toBe("drop");
  });

  it("only clones into a destination that does not block a clone", () => {
    const settled: Destination[] = [
      { kind: "free", path: "/a" },
      { kind: "unknown", path: "/a" },
      { kind: "otherRepo", path: "/a" },
      { kind: "occupied", path: "/a" },
    ];
    for (const destination of settled) {
      expect(settlePendingClone(destination) === "clone").toBe(!destinationBlocksClone(destination));
    }
  });
});
