/** One async value and where its load stands. `stale` is the last good value, kept
 * on screen while a reload runs or after it fails. */
export type Resource<T> =
  | { status: "idle" }
  | { status: "loading"; stale?: T }
  | { status: "ready"; data: T }
  | { status: "error"; error: string; stale?: T };

export const idle: { status: "idle" } = { status: "idle" };

/** The value to show: ready data, else the stale value, else undefined. */
export function dataOf<T>(resource: Resource<T>): T | undefined {
  switch (resource.status) {
    case "ready":
      return resource.data;
    case "loading":
    case "error":
      return resource.stale;
    default:
      return undefined;
  }
}

export function isLoading(resource: Resource<unknown>): boolean {
  return resource.status === "loading";
}

/** The error message, or "" when not in error. */
export function errorOf(resource: Resource<unknown>): string {
  return resource.status === "error" ? resource.error : "";
}

/** Latest-wins loader: owns the request token and an optional debounce, so an older
 * response can never overwrite a newer one. */
export function latestLoader<K, T>(
  fetch: (key: K) => Promise<T>,
  set: (next: Resource<T>, key: K) => void,
  options: { debounceMs?: number; keepStale?: boolean } = {},
): {
  load(key: K): Promise<void>;
  cancel(): void;
} {
  let token = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Settles the promise of a load that was waiting on the debounce when it got superseded.
  let releasePending: (() => void) | null = null;
  let last: { value: T } | null = null;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const release = releasePending;
    releasePending = null;
    release?.();
  }

  function withStale<S extends object>(base: S): S & { stale?: T } {
    return options.keepStale && last ? { ...base, stale: last.value } : base;
  }

  async function run(key: K, mine: number): Promise<void> {
    let next: Resource<T>;
    try {
      const data = await fetch(key);
      next = { status: "ready", data };
    } catch (err) {
      next = withStale({ status: "error" as const, error: String(err) });
    }
    if (mine !== token) return;
    if (next.status === "ready") last = { value: next.data };
    set(next, key);
  }

  function load(key: K): Promise<void> {
    const mine = ++token;
    clearTimer();
    set(withStale({ status: "loading" as const }), key);
    if (options.debounceMs === undefined) return run(key, mine);
    return new Promise<void>((resolve) => {
      releasePending = resolve;
      timer = setTimeout(() => {
        timer = null;
        releasePending = null;
        run(key, mine).then(resolve);
      }, options.debounceMs);
    });
  }

  function cancel() {
    token++;
    clearTimer();
  }

  return { load, cancel };
}

/** Request token for hand-written loaders:
 *   const current = guard.begin();  …await…  if (!current()) return; */
export function latestGuard(): { begin(): () => boolean; invalidate(): void } {
  let token = 0;
  return {
    begin() {
      const mine = ++token;
      return () => mine === token;
    },
    invalidate() {
      token++;
    },
  };
}
