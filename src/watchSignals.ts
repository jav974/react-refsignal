/**
 * `watchSignals` — the non-React primitive for watching a set of RefSignals
 * with consistent semantics around timing, filtering, and dynamic
 * (nested-signal) tracking. The React hooks (`useRefSignalEffect`,
 * `useRefSignalMemo`, `useRefSignalRender`) consume this primitive under the
 * hood so behavior is identical whether you are in a component or not.
 *
 * For the single-signal case prefer `watch()` — it returns a cleanup function
 * and delivers the new value to the listener. `watchSignals` is for multiple
 * signals and for the dynamic-identity case where the set of signals to watch
 * is resolved from another signal's current value (via `options.trackSignals`).
 *
 * See `WatchOptions` in `./timing` for option semantics.
 */

import {
  getDevToolsAdapter,
  isRefSignal,
  nextEffectId,
  type ReadonlyRefSignal,
  type RefSignal,
} from './refsignal';
import { cancelJob, createJob, EFFECT, schedule } from './scheduler';
import {
  applyTimingOptions,
  type TimingOptions,
  type WatchOptions,
} from './timing';

export interface WatchHandle {
  /**
   * Cancels any pending timing-wrapped flush and unsubscribes all
   * currently-watched static and dynamic signals. Idempotent —
   * subsequent calls are no-ops.
   */
  dispose(): void;

  /**
   * Snapshot of signals currently watched via `options.trackSignals`.
   * Static deps are NOT included — the caller already has those.
   * Returns an empty array when no dynamic tracking is configured or the
   * set is currently empty. Intended for `useSyncExternalStore`
   * snapshot hashing in hooks that need to detect changes across both
   * static and dynamic deps.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  trackedSignals(): ReadonlyRefSignal<any>[];
}

/**
 * Watches `onFire` on the set of RefSignals derived from `deps` (static)
 * and `options.trackSignals` (dynamic). Returns a handle whose `dispose()`
 * tears down the subscription.
 *
 * @see [Decision Tree §3 — Reacting to Changes](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#3-reacting-to-changes)
 * @see [Decision Tree §7 — Dynamic Signal Identity](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#7-dynamic-signal-identity)
 *
 * # Static vs dynamic
 *
 * - **Static**: any RefSignal inside `deps`. Subscribed at setup. Their
 *   fires request a reconcile of the dynamic set before `onFire` runs.
 * - **Dynamic**: signals returned by `options.trackSignals()`. Re-resolved
 *   on every coalesced static-fire flush (never on dynamic fires). Their
 *   fires trigger `onFire` directly with no reconcile — keeping the hot
 *   path cheap when dynamic signals tick at frame rate.
 *
 * # Reconcile semantics
 *
 * Reconcile runs when either of these happen:
 * - Initial setup (populates the initial dynamic set).
 * - A coalesced flush whose `reconcileNeeded` flag was set by one or more
 *   static fires since the last flush.
 *
 * Reconcile performs, in order:
 * 1. Ref-equal shortcut — `trackSignals()` returns `===` previous array: skip.
 * 2. Content-equal shortcut — same length + same elements same order: skip
 *    and cache the new array reference for future ref-equal hits.
 * 3. Full delta — build `nextSet`, unsubscribe any signal in `tracked` not
 *    in `nextSet`, subscribe any in `nextSet` not in `tracked`.
 *
 * # Coalescing
 *
 * `onFire` runs once per change, after the change has fully propagated: once
 * for a `batch()` that updates several deps, and once when a single update
 * reaches several deps through derived signals. It is still synchronous —
 * `onFire` has run when the outermost `.update()` or `batch()` returns.
 * To receive every value of a signal, including several updates made by a
 * listener, use `watch()`.
 *
 * # Filter
 *
 * `options.filter` gates `onFire` only. Reconcile always runs on static
 * fires so the dynamic subscription set does not go stale under filtering.
 *
 * @example
 * // Static multi-signal watch
 * const sub = watchSignals([a, b, c], () => {
 *   console.log('something changed');
 * });
 * // later:
 * sub.dispose();
 *
 * @example
 * // Dynamic-identity: outer is a RefSignal<Map<id, RefSignal<V>>>
 * const sub = watchSignals(
 *   [outer],
 *   () => render(outer.current.get(id)?.current),
 *   {
 *     trackSignals: () => {
 *       const s = outer.current.get(id);
 *       return s ? [s] : [];
 *     },
 *     frame: true,
 *   },
 * );
 */
export function watchSignals(
  deps: ReadonlyArray<unknown>,
  onFire: () => void,
  options?: WatchOptions,
): WatchHandle {
  return subscribeSignals(deps, onFire, options, true);
}

/**
 * @internal
 *
 * `watchSignals` for derived signals: `onFire` runs on every dep fire instead of
 * waiting for the propagation to settle, so the derived value is never stale
 * for a listener or effect that reads it.
 */
export function watchSignalsEagerly(
  deps: ReadonlyArray<unknown>,
  onFire: () => void,
  options?: WatchOptions,
): WatchHandle {
  return subscribeSignals(deps, onFire, options, false);
}

function subscribeSignals(
  deps: ReadonlyArray<unknown>,
  onFire: () => void,
  options: WatchOptions | undefined,
  coalesce: boolean,
): WatchHandle {
  const trackSignals = options?.trackSignals;
  const filter = options?.filter;

  let reconcileNeeded = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches `createComputedRefSignal` / `batch` signal-array conventions
  let tracked: Set<ReadonlyRefSignal<any>> = new Set();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let lastTrackedResult: ReadonlyArray<ReadonlyRefSignal<any>> | undefined;
  let disposed = false;

  const reconcile = () => {
    if (!trackSignals) return;
    const next = trackSignals();

    // Ref-equal shortcut — free for memoized getters.
    if (next === lastTrackedResult) return;

    // Content-equal shortcut — same signals in the same order.
    // Caches the new array ref so future ref-equal hits still work.
    if (
      lastTrackedResult !== undefined &&
      next.length === lastTrackedResult.length
    ) {
      let equal = true;
      for (let i = 0; i < next.length; i++) {
        if (next[i] !== lastTrackedResult[i]) {
          equal = false;
          break;
        }
      }
      if (equal) {
        lastTrackedResult = next;
        return;
      }
    }

    lastTrackedResult = next;
    const nextSet = new Set(next);
    for (const signal of tracked) {
      if (!nextSet.has(signal)) signal.unsubscribe(dynamicListener);
    }
    for (const signal of nextSet) {
      if (!tracked.has(signal)) signal.subscribe(dynamicListener);
    }
    tracked = nextSet;
  };

  const effectId = nextEffectId('ws');
  const depCache: RefSignal[] = [];

  const flush = () => {
    if (reconcileNeeded) {
      reconcile();
      reconcileNeeded = false;
    }
    if (filter && !filter()) return;

    const adapter = getDevToolsAdapter();
    if (!adapter) {
      onFire();
      return;
    }
    depCache.length = 0;
    for (const dep of deps) {
      if (isRefSignal(dep)) depCache.push(dep);
    }
    for (const s of tracked) depCache.push(s as RefSignal);
    adapter.trackEffectStart(effectId, depCache);
    try {
      onFire();
    } finally {
      adapter.trackEffectEnd(effectId);
    }
  };

  // Cast is safe: applyTimingOptions only reads timing fields.
  const wrapper = applyTimingOptions(flush, (options ?? {}) as TimingOptions);

  const job = createJob(wrapper.call, EFFECT);
  const fire = coalesce
    ? () => {
        schedule(job);
      }
    : wrapper.call;

  const staticListener = () => {
    reconcileNeeded = true;
    fire();
  };

  const dynamicListener = () => {
    fire();
  };

  // Subscribe static RefSignals in deps.
  for (const dep of deps) {
    if (isRefSignal(dep)) dep.subscribe(staticListener);
  }

  // Initial dynamic resolve — populates `tracked` without firing onFire.
  reconcile();

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cancelJob(job);
      wrapper.cancel();
      for (const dep of deps) {
        if (isRefSignal(dep)) dep.unsubscribe(staticListener);
      }
      for (const signal of tracked) {
        signal.unsubscribe(dynamicListener);
      }
      tracked.clear();
      lastTrackedResult = undefined;
    },
    trackedSignals: () => Array.from(tracked),
  };
}
