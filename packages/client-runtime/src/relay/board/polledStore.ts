import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schedule from "effect/Schedule";

export interface PolledState<A> {
  readonly value: A | null;
  readonly pending: boolean;
  readonly error: string | null;
}

export interface PolledStore<A> {
  readonly getSnapshot: () => PolledState<A>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refresh: () => Promise<void> | undefined;
  readonly invalidate: () => Promise<void> | undefined;
  readonly update: (change: (value: A) => A) => void;
  readonly watch: () => () => void;
}

export const BOARD_POLL_INTERVAL = "5 seconds";

export function createPolledStore<A>(
  read: (signal: AbortSignal) => Promise<A>,
  failure: (cause: unknown) => string,
): PolledStore<A> {
  let state: PolledState<A> = { value: null, pending: true, error: null };
  let generation = 0;
  let watchers = 0;
  let lifetime: AbortController | null = null;
  let active: AbortSignal | null = null;
  let request: { readonly generation: number; readonly promise: Promise<void> } | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: PolledState<A>) => {
    if (Equal.equals(state, next)) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const load = async (signal: AbortSignal, mine: number) => {
    try {
      const value = await read(signal);
      if (!signal.aborted && mine === generation) publish({ value, pending: false, error: null });
    } catch (cause) {
      if (!signal.aborted && mine === generation)
        publish({ ...state, pending: false, error: failure(cause) });
    }
  };
  const refresh = () => {
    const signal = active;
    if (!signal) return;
    if (request?.generation === generation) return request.promise;
    const mine = ++generation;
    const promise = load(signal, mine).finally(() => {
      if (request?.generation === mine) request = null;
    });
    request = { generation: mine, promise };
    return promise;
  };
  const invalidate = () => {
    generation++;
    return refresh();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    invalidate,
    update(change) {
      if (state.value === null) return;
      generation++;
      publish({ ...state, value: change(state.value) });
    },
    watch() {
      watchers++;
      if (!lifetime) {
        const poll = new AbortController();
        lifetime = poll;
        active = poll.signal;
        Effect.runFork(
          Effect.sync(refresh).pipe(Effect.repeat(Schedule.spaced(BOARD_POLL_INTERVAL))),
          { signal: poll.signal },
        );
      }
      let watching = true;
      return () => {
        if (!watching) return;
        watching = false;
        watchers--;
        if (watchers > 0) return;
        lifetime?.abort();
        lifetime = null;
        active = null;
        request = null;
      };
    },
  };
}
