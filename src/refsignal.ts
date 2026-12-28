import { applyTimingOptions } from './timing';
import type { TimingOptions, WatchOptions } from './timing';

export type Listener<T = unknown> = (value: T) => void;

/**
 * Generic event shape pushed onto the devtools bus by subsystems (broadcast,
 * persist, pulse) and by the core itself. `kind` is a colon-namespaced
 * discriminator (e.g. `'broadcast:peers'`, `'signal:update'`); `t` is a
 * `Date.now()` timestamp. Subsystems attach their own payload fields beyond
 * these two — narrowing happens at consumption time in the overlay panels.
 */
export interface DevToolsEvent {
  kind: string;
  t: number;
  [extra: string]: unknown;
}

export interface DevToolsAdapter {
  trackUpdate<T>(signal: RefSignal<T>, oldValue: T, newValue: T): void;
  registerSignal<T>(
    signal: RefSignal<T>,
    debugName?: string,
  ): (() => void) | undefined;
  getSignalName<T>(signal: RefSignal<T>): string | undefined;
  /**
   * Called by core when an effect (watch/watchSignals listener, hook effect
   * callback) begins running. The adapter pushes onto an internal stack so
   * any `trackUpdate` calls during the effect can be attributed to it for
   * cascade-graph edge construction.
   */
  trackEffectStart(effectId: string, depSignals: readonly RefSignal[]): void;
  /** Balanced with `trackEffectStart` — pops the adapter's effect stack. */
  trackEffectEnd(effectId: string): void;
  /** Generic bus channel — subsystems push typed events for their panels. */
  emit(event: DevToolsEvent): void;
  /**
   * Optional: called by `createRefSignalStore` after the factory runs — the
   * one place that knows a group of signals is one store. All policy lives
   * adapter-side: walking the members, deriving names for anonymous signals
   * (`game.score`), auto-naming unnamed stores, collision handling, grouping.
   * Custom adapters can omit it.
   */
  registerStore?(store: object, debugName?: string): void;
  /**
   * Called when a signal is touched via `notify()` / `notifyUpdate()` (the
   * direct-mutation hot path, distinct from `.update()` which carries
   * old → new diff via `trackUpdate`). Adapter typically throttles these
   * per-signal to avoid saturating the bus on rAF-driven write loops.
   */
  trackNotify<T>(signal: RefSignal<T>): void;
}

let devtoolsAdapter: DevToolsAdapter | null = null;
export function setDevToolsAdapter(adapter: DevToolsAdapter | null): void {
  devtoolsAdapter = adapter;
}
export function getDevToolsAdapter(): DevToolsAdapter | null {
  return devtoolsAdapter;
}

let effectIdCounter = 0;
/** @internal — generates stable effect IDs for cascade attribution. */
export function nextEffectId(prefix = 'eff'): string {
  return `${prefix}_${String(effectIdCounter++)}`;
}

/** Minimal opaque shape — full `BroadcastSignalOptions` is defined in `react-refsignal/broadcast`. */
export type SignalBroadcastInput =
  | string
  | { channel: string; [key: string]: unknown };

export interface SignalBroadcastAdapter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  attach(signal: RefSignal<any>, options: SignalBroadcastInput): () => void;
}

let signalBroadcastAdapter: SignalBroadcastAdapter | null = null;
let warnedBroadcast = false;
export function setSignalBroadcastAdapter(
  adapter: SignalBroadcastAdapter,
): void {
  signalBroadcastAdapter = adapter;
}

/** @internal Called by `useRefSignal` and `createRefSignal` to set up broadcast with React lifecycle cleanup. */
export function attachSignalBroadcast(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  signal: RefSignal<any>,
  options: SignalBroadcastInput,
): (() => void) | undefined {
  if (!signalBroadcastAdapter) {
    if (!warnedBroadcast) {
      warnedBroadcast = true;
      console.warn(
        '[refsignal] `broadcast` option has no effect: add `import "react-refsignal/broadcast"` to your entry point.',
      );
    }
    return;
  }
  return signalBroadcastAdapter.attach(signal, options);
}

/** Minimal opaque shape — full `PersistSignalOptions` is defined in `react-refsignal/persist`. */
export type SignalPersistInput =
  | string
  | { key: string; [key: string]: unknown };

export interface SignalPersistAdapter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  attach(signal: RefSignal<any>, options: SignalPersistInput): () => void;
}

let signalPersistAdapter: SignalPersistAdapter | null = null;
let warnedPersist = false;
export function setSignalPersistAdapter(adapter: SignalPersistAdapter): void {
  signalPersistAdapter = adapter;
}

/** @internal Called by `useRefSignal` and `createRefSignal` to set up persist with React lifecycle cleanup. */
export function attachSignalPersist(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  signal: RefSignal<any>,
  options: SignalPersistInput,
): (() => void) | undefined {
  if (!signalPersistAdapter) {
    if (!warnedPersist) {
      warnedPersist = true;
      console.warn(
        '[refsignal] `persist` option has no effect: add `import "react-refsignal/persist"` to your entry point.',
      );
    }
    return;
  }
  return signalPersistAdapter.attach(signal, options);
}

export const CANCEL = Symbol('refsignal.cancel');
export type Interceptor<T> = (incoming: T, current: T) => T | typeof CANCEL;

export type SignalOptions<T> = {
  debugName?: string;
  interceptor?: Interceptor<T>;
  /**
   * Custom equality function. When provided, an update is skipped if `equal(incoming, current)`
   * returns `true`. Useful for object signals where reference equality produces false positives.
   *
   * @example
   * createRefSignal({ x: 0, y: 0 }, {
   *   equal: (a, b) => a.x === b.x && a.y === b.y,
   * });
   */
  equal?: (a: T, b: T) => boolean;
  /** Sync this signal across tabs. Import `react-refsignal/broadcast` to activate. */
  broadcast?: SignalBroadcastInput;
  /** Persist this signal's value to storage. Import `react-refsignal/persist` to activate. */
  persist?: SignalPersistInput;
};
// Using object instead of RefSignal to avoid variance issues with generic T
export const listenersMap = new WeakMap<object, Set<Listener>>();
const batchStack: Set<RefSignal>[] = [];
let batchedSignals: Set<RefSignal> | null = null;
let updateCounter = 0;

// Work deferred to the end of the batch commit in progress. Store-level
// subscribers (persist, broadcast) snapshot every signal, so one run after the
// commit replaces one identical run per batched signal.
let commitDepth = 0;
const afterCommit = new Set<() => void>();

/**
 * @internal Runs `fn` right away, or once at the end of the batch commit in
 * progress (still synchronous). Calls with the same `fn` are merged.
 */
export function runAfterCommit(fn: () => void): void {
  if (commitDepth > 0) afterCommit.add(fn);
  else fn();
}

/** @internal Drops a call queued by `runAfterCommit`. */
export function cancelAfterCommit(fn: () => void): void {
  afterCommit.delete(fn);
}

/** Runs a batch's notifications, then the work queued by `runAfterCommit`. */
function commit(notifyAll: () => void): void {
  commitDepth++;
  try {
    notifyAll();
  } finally {
    if (--commitDepth === 0 && afterCommit.size > 0) {
      const pending = [...afterCommit];
      afterCommit.clear();
      for (const fn of pending) {
        try {
          fn();
        } catch (error) {
          console.error('[RefSignal] Listener error:', error);
        }
      }
    }
  }
}

export interface RefSignal<T = unknown> {
  current: T;
  lastUpdated: number;
  readonly subscribe: (listener: Listener<T>) => void;
  readonly unsubscribe: (listener: Listener<T>) => void;
  readonly update: (value: T) => void;
  readonly reset: () => void;
  readonly notify: () => void;
  readonly notifyUpdate: () => void;
  /** Returns the signal's debug name if registered with devtools, otherwise undefined. */
  readonly getDebugName: () => string | undefined;
}

// T is used for call-site type narrowing only — the shape check is structural,
// the type of `.current` is not validated at runtime.
export function isRefSignal<T = unknown>(obj: unknown): obj is RefSignal<T> {
  if (typeof obj !== 'object' || obj === null) return false;
  const candidate = obj as Record<string, unknown>;
  return (
    'current' in candidate &&
    typeof candidate['lastUpdated'] === 'number' &&
    typeof candidate['subscribe'] === 'function' &&
    typeof candidate['unsubscribe'] === 'function' &&
    typeof candidate['update'] === 'function' &&
    typeof candidate['reset'] === 'function' &&
    typeof candidate['notify'] === 'function' &&
    typeof candidate['notifyUpdate'] === 'function'
  );
}

function subscribe<T>(
  signal: ReadonlyRefSignal<T>,
  listener: Listener<T>,
): void {
  if (!listenersMap.has(signal)) {
    listenersMap.set(signal, new Set());
  }
  listenersMap.get(signal)?.add(listener as Listener);
}

/**
 * Removes a listener from a signal. Safe to call on a signal whose listener
 * set has already been cleared (e.g. by `dispose()`) — this is what makes
 * cleanup closures returned by `watch()`/`subscribe()` no-op safely after
 * dispose.
 */
function unsubscribe<T>(
  signal: ReadonlyRefSignal<T>,
  listener: Listener<T>,
): void {
  const listeners = listenersMap.get(signal);

  if (listeners) {
    listeners.delete(listener as Listener);
    if (listeners.size === 0) {
      listenersMap.delete(signal);
    }
  }
}

function notify<T>(signal: RefSignal<T>): void {
  const inBatch =
    batchStack[batchStack.length - 1]?.has(signal as RefSignal) ||
    (batchedSignals && batchedSignals.has(signal as RefSignal));

  if (!inBatch) {
    listenersMap.get(signal)?.forEach((listener) => {
      try {
        listener(signal.current);
      } catch (error) {
        const name = devtoolsAdapter?.getSignalName(signal) ?? null;
        console.error(
          `[RefSignal] Listener error${name ? ` in ${name}` : ''}:`,
          error,
        );
      }
    });
  }
}

function notifyUpdate<T>(signal: RefSignal<T>): void {
  signal.lastUpdated = ++updateCounter;
  notify(signal);
}

function update<T>(signal: RefSignal<T>, value: T) {
  if (signal.current !== value) {
    const oldValue = signal.current;
    signal.current = value;

    if (batchedSignals) {
      batchedSignals.add(signal as RefSignal);
    }

    devtoolsAdapter?.trackUpdate(signal, oldValue, value);

    notifyUpdate(signal);
  }
}

/**
 * Creates a signal outside React — at module scope, in a context factory, or in any non-component code.
 *
 * @see [Decision Tree §1 — Signal Creation](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#1-signal-creation)
 *
 * Returns a {@link RefSignal} with `.current`, `.update()`, `.reset()`, `.subscribe()`, notification methods,
 * and `.dispose()`. Inside a React component, prefer {@link useRefSignal} so the signal's lifetime
 * is tied to the component (the hook's return type intentionally omits `.dispose()` — React owns
 * cleanup there).
 *
 * **Dispose semantics:** calling `.dispose()` runs adapter cleanups (broadcast, persist) and clears
 * all subscribers from the WeakMap. Idempotent. Cleanup closures returned by prior `watch()` /
 * `subscribe()` calls become safe no-ops afterwards. Re-subscribing after dispose works normally.
 */
export function createRefSignal<T = unknown>(
  initialValue: T,
  options?: string | SignalOptions<T>,
): RefSignal<T> & { readonly dispose: () => void } {
  const resolved =
    typeof options === 'string' ? { debugName: options } : options;
  const { debugName, interceptor, equal } = resolved ?? {};

  const intercepted = interceptor
    ? interceptor(initialValue, initialValue)
    : initialValue;
  const safeInitial = intercepted === CANCEL ? initialValue : intercepted;

  const cleanups: Array<() => void> = [];

  const signal: RefSignal<T> & { dispose: () => void } = {
    current: safeInitial,
    lastUpdated: 0,
    subscribe: (listener: Listener<T>) => {
      subscribe(signal, listener);
    },
    unsubscribe: (listener: Listener<T>) => {
      unsubscribe(signal, listener);
    },
    notify: () => {
      notify(signal);
      devtoolsAdapter?.trackNotify(signal);
    },
    notifyUpdate: () => {
      notifyUpdate(signal);
      devtoolsAdapter?.trackNotify(signal);
    },
    update: (value: T) => {
      const result = interceptor ? interceptor(value, signal.current) : value;
      if (result === CANCEL) return;
      if (equal?.(result, signal.current)) return;
      update(signal, result);
    },
    reset: () => {
      signal.update(safeInitial);
    },
    getDebugName: () => devtoolsAdapter?.getSignalName(signal),
    dispose: () => {
      let fn = cleanups.pop();
      while (fn) {
        fn();
        fn = cleanups.pop();
      }
      listenersMap.delete(signal);
    },
  };

  const devtoolsCleanup = devtoolsAdapter?.registerSignal(signal, debugName);
  if (devtoolsCleanup) cleanups.push(devtoolsCleanup);

  if (resolved?.broadcast) {
    const cleanup = attachSignalBroadcast(signal, resolved.broadcast);
    if (cleanup) cleanups.push(cleanup);
  }

  if (resolved?.persist) {
    const cleanup = attachSignalPersist(signal, resolved.persist);
    if (cleanup) cleanups.push(cleanup);
  }

  return signal;
}

/**
 * A read-only signal. Exposes subscription and current value but not the
 * write-side APIs — `.update()`, `.reset()`, `.notify()`, `.notifyUpdate()`
 * are hidden, and `.current` / `.lastUpdated` are readonly so direct mutation
 * is rejected at compile time. Returned by {@link useRefSignalMemo} (where
 * React owns the lifetime — no `dispose` is exposed).
 *
 * `notify` / `notifyUpdate` are escape hatches for the direct-`.current`-mutation
 * pattern on a writable signal — neither applies when the value is derived.
 * Supertype of `RefSignal` and the return shape of {@link createComputedRefSignal}:
 * anything that accepts `ReadonlyRefSignal<T>` accepts the read-write or
 * computed forms too.
 */
export type ReadonlyRefSignal<T> = Omit<
  RefSignal<T>,
  'update' | 'reset' | 'notify' | 'notifyUpdate' | 'current' | 'lastUpdated'
> & {
  readonly current: T;
  readonly lastUpdated: number;
};

/** @deprecated Renamed to {@link ReadonlyRefSignal}. */
export type ReadonlySignal<T> = ReadonlyRefSignal<T>;

/** @deprecated Use the inline type `ReadonlyRefSignal<T> & { dispose: () => void }`, returned by {@link createComputedRefSignal}. */
export type ComputedSignal<T> = ReadonlyRefSignal<T> & {
  readonly dispose: () => void;
};

/**
 * Creates a derived signal whose value is recomputed whenever any dep signal updates.
 *
 * @see [Decision Tree §6 — Derived Values](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#6-derived-values)
 *
 *
 * The computed signal is read-only — calling `.update()` or `.reset()` is not exposed.
 * The returned signal exposes `.dispose()` — call it to stop watching dep signals
 * and release subscribers on the computed itself.
 *
 * For React components, prefer {@link useRefSignalMemo} which ties the lifetime to the
 * component and handles non-signal deps (props, state) via React's dependency array.
 *
 * @example
 * const price = createRefSignal(10);
 * const qty   = createRefSignal(3);
 * const total = createComputedRefSignal(() => price.current * qty.current, [price, qty]);
 * total.subscribe(v => console.log('total:', v)); // 30
 * price.update(20); // total → 60
 */
export function createComputedRefSignal<T>(
  compute: () => T,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deps: ReadonlyRefSignal<any>[],
): ReadonlyRefSignal<T> & { readonly dispose: () => void } {
  const signal = createRefSignal(compute());
  const recompute = () => {
    signal.update(compute());
  };
  const watchCleanups = deps.map((dep) => watch(dep, recompute));
  const baseDispose = signal.dispose;
  return Object.assign(signal, {
    dispose: () => {
      watchCleanups.forEach((stop) => {
        stop();
      });
      baseDispose();
    },
  });
}

/** @deprecated Renamed to {@link createComputedRefSignal}. */
export const createComputedSignal = createComputedRefSignal;

/**
 * Subscribes a listener to a signal and returns a cleanup function.
 *
 * @see [Decision Tree §3 — Reacting to Changes](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#3-reacting-to-changes)
 *
 *
 * Mirrors the `useEffect` return pattern for non-React contexts — no need to
 * hold a reference to the listener just to unsubscribe later.
 *
 * @example
 * const stop = watch(score, (value) => console.log('score:', value));
 * // later:
 * stop();
 *
 * @example
 * // Throttled — fires at most once per 100 ms
 * const stop = watch(score, (v) => draw(v), { throttle: 100 });
 *
 * @example
 * // Frame-synced — collapses rapid updates into one call per animation frame
 * const stop = watch(position, (v) => render(v), { frame: true });
 *
 * @example
 * // Filtered — only reacts when score is positive
 * const stop = watch(score, (v) => log(v), { filter: () => score.current > 0 });
 */
export function watch<T>(
  signal: ReadonlyRefSignal<T>,
  listener: Listener<T>,
  // `trackSignals` is excluded here — `watch()` is single-signal and cannot
  // express "fire my value-delivering listener when a different signal updates"
  // cleanly. Use `watchSignals([...], onFire, { trackSignals })` for that.
  options?: Omit<WatchOptions, 'trackSignals'>,
): () => void {
  const effectId = nextEffectId('w');
  const depRef = [signal as unknown as RefSignal] as const;

  const runListener = (value: T): void => {
    const dev = devtoolsAdapter;
    if (!dev) {
      listener(value);
      return;
    }
    dev.trackEffectStart(effectId, depRef);
    try {
      listener(value);
    } finally {
      dev.trackEffectEnd(effectId);
    }
  };

  const { filter } = options ?? {};
  let latest = signal.current;

  // Cast to TimingOptions — applyTimingOptions only reads timing fields, not filter
  const wrapper = applyTimingOptions(
    () => {
      if (!filter || filter()) runListener(latest);
    },
    (options ?? {}) as TimingOptions,
  );

  const adapter: Listener<T> = (value) => {
    latest = value;
    wrapper.call();
  };

  signal.subscribe(adapter);
  return () => {
    signal.unsubscribe(adapter);
    wrapper.cancel();
  };
}

/**
 * Batch multiple signal updates and defer notifications until the callback completes.
 *
 * @see [Decision Tree §5 — Batching](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#5-batching)
 *
 *
 * **Auto-inference mode** (no deps parameter):
 * - Automatically tracks signals updated via `.update()`
 * - Recommended for most use cases
 * - Direct mutations (`signal.current = value`) are NOT tracked
 *
 * **Explicit deps mode** (with deps parameter):
 * - Manually specify which signals to batch
 * - Use when you need to batch direct mutations or `.notify()` calls
 *
 * @param callback Function that performs signal updates
 * @param deps Optional array of signals to batch (for explicit mode)
 *
 * @example
 * // Auto-inferred (recommended)
 * batch(() => {
 *   signalA.update(1);
 *   signalB.update(2);
 * });
 *
 * @example
 * // Explicit deps (for direct mutations)
 * batch(() => {
 *   signalA.current = 1;
 *   signalB.current = 2;
 * }, [signalA, signalB]);
 */
export function batch(
  callback: () => void,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deps?: RefSignal<any>[],
): void {
  if (deps !== undefined) {
    // Explicit deps mode - original behavior
    batchStack.push(new Set(deps));

    try {
      callback();
    } finally {
      batchStack.pop();

      const lastUpdated = ++updateCounter;

      commit(() => {
        deps.forEach((dep) => {
          dep.lastUpdated = lastUpdated;
          dep.notify();
        });
      });
    }
  } else {
    // Auto-inference mode - track signals updated via .update()
    const tracked = new Set<RefSignal>();
    const previousBatchedSignals = batchedSignals;
    batchedSignals = tracked;

    try {
      callback();
    } finally {
      batchedSignals = previousBatchedSignals;

      if (tracked.size > 0) {
        const lastUpdated = ++updateCounter;

        commit(() => {
          tracked.forEach((dep) => {
            dep.lastUpdated = lastUpdated;
            // Call the internal `notify` (not `dep.notify()` arrow): each dep
            // already fired `trackUpdate` during its `.update()` call inside the
            // batch, so we don't want the arrow's `trackNotify` side-effect to
            // double-track. Listeners still fire; devtools sees one event per
            // batched signal.
            notify(dep);
          });
        });
      }
    }
  }
}
