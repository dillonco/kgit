import { describe, expect, it } from "vitest";
import { enterOp, failureText, leaveOp } from "./opStatus";

describe("opStatus", () => {
  it("only the outermost operation is outermost", () => {
    const outer = enterOp(0);
    expect(outer).toEqual({ depth: 1, outermost: true });
    const inner = enterOp(outer.depth);
    expect(inner).toEqual({ depth: 2, outermost: false });
    expect(enterOp(inner.depth).outermost).toBe(false);
  });

  it("depth never goes below zero", () => {
    expect(leaveOp(0)).toBe(0);
    expect(leaveOp(leaveOp(1))).toBe(0);
    expect(enterOp(-3)).toEqual({ depth: 1, outermost: true });
  });

  it("nested enter/leave returns to idle", () => {
    let depth = 0;
    depth = enterOp(depth).depth;
    depth = enterOp(depth).depth;
    depth = enterOp(depth).depth;
    expect(depth).toBe(3);
    depth = leaveOp(depth);
    depth = leaveOp(depth);
    expect(depth).toBe(1);
    depth = leaveOp(depth);
    expect(depth).toBe(0);
    expect(enterOp(depth).outermost).toBe(true);
  });

  it("failureText prefers stderr, then stdout, then the fallback", () => {
    expect(failureText({ stderr: "err", stdout: "out" }, "failed")).toBe("err");
    expect(failureText({ stderr: "", stdout: "out" }, "failed")).toBe("out");
    expect(failureText({ stderr: "", stdout: "" }, "failed")).toBe("failed");
  });
});
