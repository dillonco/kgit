// Keeps the TypeScript kind list and the backend's ACTION_KINDS in step by
// reading the Rust source between its marker comments.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GIT_ACTION_KINDS } from "./actions";

describe("action kinds against the backend", () => {
  it("the TypeScript kind list matches the backend's ACTION_KINDS", () => {
    const source = readFileSync(join(process.cwd(), "src-tauri", "src", "lib.rs"), "utf8");
    const begin = source.indexOf("// action-kinds:begin");
    const end = source.indexOf("// action-kinds:end");
    if (begin < 0 || end < begin) {
      throw new Error("ACTION_KINDS is missing from src-tauri/src/lib.rs (no action-kinds:begin/end markers)");
    }
    const block = source.slice(begin, end);
    const kinds = [...block.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
    expect(new Set(kinds)).toEqual(new Set(GIT_ACTION_KINDS));
    expect(kinds.length).toBe(GIT_ACTION_KINDS.length);
  });
});
