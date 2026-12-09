import { describe, expect, it } from "vitest";
import { idleLive, liveNext, liveReduce, mergeScope, type LiveQueue } from "./live";

describe("liveReduce", () => {
  it("a change while idle queues it", () => {
    expect(liveReduce(idleLive, { type: "change", scope: "status" })).toEqual({ running: false, queued: "status" });
  });

  it("full absorbs status", () => {
    const queued = liveReduce(idleLive, { type: "change", scope: "status" });
    expect(liveReduce(queued, { type: "change", scope: "full" }).queued).toBe("full");
    expect(mergeScope("status", "full")).toBe("full");
    expect(mergeScope(null, "status")).toBe("status");
    expect(mergeScope(null, null)).toBeNull();
  });

  it("status does not downgrade a queued full", () => {
    const queued = liveReduce(idleLive, { type: "change", scope: "full" });
    expect(liveReduce(queued, { type: "change", scope: "status" }).queued).toBe("full");
  });

  it("started clears the queue and marks running", () => {
    expect(liveReduce({ running: false, queued: "full" }, { type: "started" })).toEqual({ running: true, queued: null });
  });

  it("finished keeps what was queued meanwhile", () => {
    let queue: LiveQueue = liveReduce({ running: false, queued: "full" }, { type: "started" });
    queue = liveReduce(queue, { type: "change", scope: "status" });
    expect(liveReduce(queue, { type: "finished" })).toEqual({ running: false, queued: "status" });
  });
});

describe("liveNext", () => {
  it("liveNext: runs when idle and not busy", () => {
    expect(liveNext({ running: false, queued: "status" }, false)).toBe("status");
    expect(liveNext({ running: false, queued: "full" }, false)).toBe("full");
  });

  it("liveNext: waits while busy", () => {
    expect(liveNext({ running: false, queued: "full" }, true)).toBe("wait");
  });

  it("liveNext: waits while running", () => {
    expect(liveNext({ running: true, queued: "status" }, false)).toBe("wait");
  });

  it("liveNext: null when nothing is queued", () => {
    expect(liveNext(idleLive, false)).toBeNull();
    expect(liveNext({ running: true, queued: null }, true)).toBeNull();
  });
});
