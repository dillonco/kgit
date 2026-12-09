import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertNever } from "./exhaustive";
import { dataOf, errorOf, idle, isLoading, latestGuard, latestLoader, type Resource } from "./resource";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function recorder<T>() {
  const calls: { next: Resource<T>; key: unknown }[] = [];
  return { calls, set: (next: Resource<T>, key: unknown) => void calls.push({ next, key }) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("latestLoader", () => {
  it("sets loading immediately and ready when the fetch resolves", async () => {
    const { calls, set } = recorder<string>();
    const loader = latestLoader(async (key: string) => `data:${key}`, set);
    const done = loader.load("a");
    expect(calls).toEqual([{ next: { status: "loading" }, key: "a" }]);
    await done;
    expect(calls[1]).toEqual({ next: { status: "ready", data: "data:a" }, key: "a" });
  });

  it("drops an older response that resolves after a newer one", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const pending: Record<string, Promise<string>> = { a: first.promise, b: second.promise };
    const { calls, set } = recorder<string>();
    const loader = latestLoader((key: string) => pending[key], set);
    const a = loader.load("a");
    const b = loader.load("b");
    second.resolve("B");
    await b;
    first.resolve("A");
    await a;
    const ready = calls.filter((c) => c.next.status === "ready");
    expect(ready).toEqual([{ next: { status: "ready", data: "B" }, key: "b" }]);
  });

  it("reports String(err) as the error", async () => {
    const { calls, set } = recorder<string>();
    const loader = latestLoader(async () => {
      throw new Error("boom");
    }, set);
    await loader.load("x");
    expect(calls.at(-1)?.next).toEqual({ status: "error", error: "Error: boom" });
  });

  it("keeps the last ready value as stale while reloading and on error when keepStale is set", async () => {
    let fail = false;
    const { calls, set } = recorder<number>();
    const loader = latestLoader(
      async (key: number) => {
        if (fail) throw "nope";
        return key;
      },
      set,
      { keepStale: true },
    );
    await loader.load(1);
    fail = true;
    const second = loader.load(2);
    expect(calls.at(-1)?.next).toEqual({ status: "loading", stale: 1 });
    await second;
    expect(calls.at(-1)?.next).toEqual({ status: "error", error: "nope", stale: 1 });
  });

  it("omits stale otherwise", async () => {
    let fail = false;
    const { calls, set } = recorder<number>();
    const loader = latestLoader(async (key: number) => {
      if (fail) throw "nope";
      return key;
    }, set);
    await loader.load(1);
    fail = true;
    const second = loader.load(2);
    expect(calls.at(-1)?.next).toEqual({ status: "loading" });
    await second;
    expect(calls.at(-1)?.next).toEqual({ status: "error", error: "nope" });
  });

  it("debounce: only the last key within the window is fetched", async () => {
    const fetch = vi.fn(async (key: string) => key);
    const { calls, set } = recorder<string>();
    const loader = latestLoader(fetch, set, { debounceMs: 100 });
    const a = loader.load("a");
    vi.advanceTimersByTime(50);
    const b = loader.load("b");
    expect(fetch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    await Promise.all([a, b]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("b");
    expect(calls.at(-1)).toEqual({ next: { status: "ready", data: "b" }, key: "b" });
  });

  it("cancel drops a pending debounce and an in-flight result, and sets nothing", async () => {
    const inflight = deferred<string>();
    const fetch = vi.fn((key: string) => (key === "slow" ? inflight.promise : Promise.resolve(key)));
    const { calls, set } = recorder<string>();

    const immediate = latestLoader(fetch, set);
    const slow = immediate.load("slow");
    immediate.cancel();
    inflight.resolve("late");
    await slow;
    expect(calls).toEqual([{ next: { status: "loading" }, key: "slow" }]);

    calls.length = 0;
    const debounced = latestLoader(fetch, set, { debounceMs: 100 });
    const pending = debounced.load("later");
    debounced.cancel();
    vi.advanceTimersByTime(500);
    await pending;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([{ next: { status: "loading" }, key: "later" }]);
  });

  it("load resolves when superseded and never rejects", async () => {
    const never = new Promise<string>(() => {});
    const { set } = recorder<string>();
    const debounced = latestLoader((key: string) => (key === "a" ? never : Promise.reject("bad")), set, {
      debounceMs: 10,
    });
    const a = debounced.load("a");
    const b = debounced.load("b");
    vi.advanceTimersByTime(10);
    await expect(a).resolves.toBeUndefined();
    await expect(b).resolves.toBeUndefined();
  });
});

describe("latestGuard", () => {
  it("latestGuard: begin() is current until the next begin() or invalidate()", () => {
    const guard = latestGuard();
    const first = guard.begin();
    expect(first()).toBe(true);
    const second = guard.begin();
    expect(first()).toBe(false);
    expect(second()).toBe(true);
    guard.invalidate();
    expect(second()).toBe(false);
  });
});

describe("resource helpers", () => {
  it("dataOf / isLoading / errorOf", () => {
    const cases: [Resource<number>, number | undefined, boolean, string][] = [
      [idle, undefined, false, ""],
      [{ status: "loading" }, undefined, true, ""],
      [{ status: "loading", stale: 1 }, 1, true, ""],
      [{ status: "ready", data: 2 }, 2, false, ""],
      [{ status: "error", error: "e" }, undefined, false, "e"],
      [{ status: "error", error: "e", stale: 3 }, 3, false, "e"],
    ];
    for (const [resource, data, loading, error] of cases) {
      expect(dataOf(resource)).toBe(data);
      expect(isLoading(resource)).toBe(loading);
      expect(errorOf(resource)).toBe(error);
    }
  });

  it("assertNever throws with the context", () => {
    expect(() => assertNever("x" as never, "kind")).toThrow('unexpected kind: "x"');
  });
});
