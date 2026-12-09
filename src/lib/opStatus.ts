// The busy/error channel for user operations. Operations nest (an action
// refreshes, a refresh reloads the open commit), so only the outermost one
// clears the previous error and only the last to finish clears the busy bar.

/** How many operations are in flight. The busy bar shows while depth > 0. */
export type OpDepth = number;

/** Entering an operation: returns the new depth and whether this is the outermost one
 * (only the outermost clears the previous error). */
export function enterOp(depth: OpDepth): { depth: OpDepth; outermost: boolean } {
  const current = Math.max(0, depth);
  return { depth: current + 1, outermost: current === 0 };
}

export function leaveOp(depth: OpDepth): OpDepth {
  return Math.max(0, depth - 1);
}

/** The text to show for a failed git result. */
export function failureText(result: { stderr: string; stdout: string }, fallback: string): string {
  return result.stderr || result.stdout || fallback;
}
