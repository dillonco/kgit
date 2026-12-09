/** `default: return assertNever(x)` makes a switch fail to compile when a case is missing. */
export function assertNever(value: never, context = "value"): never {
  throw new Error(`unexpected ${context}: ${JSON.stringify(value)}`);
}
