import { useCallback, useReducer, useRef, useSyncExternalStore } from 'react';
import { ReadonlyRefSignal } from '../refsignal';
import { watchSignals, WatchHandle } from '../watchSignals';
import { useWatchArgs } from './useWatchArgs';
import type { WatchOptions } from '../timing';

/**
 * React hook that forces a component to re-render whenever one or more {@link RefSignal} dependencies update.
 *
 * @see [Decision Tree §3 — Reacting to Changes](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#3-reacting-to-changes)
 *
 * Use this hook to automatically trigger a re-render of your component when the value of any provided RefSignal changes.
 * This is useful when you want your component to reflect the latest signal values in its render output.
 *
 * Implementation Note: This hook uses React 18's `useSyncExternalStore` to ensure compatibility with
 * concurrent rendering features. This prevents "tearing" - a visual inconsistency that can occur when
 * different components read different values from external state during concurrent renders.
 *
 * - The hook subscribes to all given RefSignal dependencies.
 * - The component will re-render whenever any of the signals are updated via `.update()`, `.notifyUpdate()`,
 *   or `.reset()` (which goes through `.update()` internally).
 *   Calling `.notify()` alone does NOT trigger a re-render — it fires listeners but does not change the
 *   snapshot (`lastUpdated` is unchanged), so `useSyncExternalStore` sees no difference. This holds for
 *   both static deps and dynamically-tracked signals (see `trackSignals`).
 * - If the optional `callback` is specified, a re-render will only occur if it returns `true`.
 *   Note: the callback filter applies to signal-triggered re-renders only. The returned `forceUpdate`
 *   function always re-renders unconditionally, bypassing the callback.
 * - The callback is stored in a ref to avoid unnecessary resubscriptions when it changes.
 * - `options.trackSignals` enables **nested-signal traversal**: return signals whose identity
 *   depends on another signal's current value, and the hook will diff-subscribe to them on every
 *   static dep fire. See {@link WatchOptions} for full semantics.
 *
 * @param deps Array of RefSignal objects to watch for changes.
 * @param callbackOrOptions Optional filter callback (legacy) or {@link WatchOptions} object.
 * @returns A function that unconditionally forces a re-render of the component. Bypasses the
 *          `filter` — useful for triggering a render outside of signal updates.
 *
 * @example
 * const count = useRefSignal(0);
 * useRefSignalRender([count]);
 *
 * @example
 * // Legacy callback — still supported
 * useRefSignalRender([count], () => count.current > 5);
 *
 * @example
 * // Options object
 * useRefSignalRender([count], { filter: () => count.current > 5, throttle: 100 });
 * useRefSignalRender([count], { debounce: 200, maxWait: 1000 });
 * useRefSignalRender([count], { frame: true });
 */
export function useRefSignalRender(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deps: ReadonlyRefSignal<any>[],
  callbackOrOptions?: (() => boolean) | WatchOptions,
): () => void {
  const [, forceUpdate] = useReducer((x: number) => x + 1, 0);

  const options: WatchOptions =
    typeof callbackOrOptions === 'function'
      ? { filter: callbackOrOptions }
      : (callbackOrOptions ?? {});

  const { filterRef, watchOptions } = useWatchArgs(options);

  // Holds the active subscription so getSnapshot can read its tracked set
  // to sum dynamic signals' lastUpdated alongside static deps.
  const subRef = useRef<WatchHandle | null>(null);

  // Subscribe function for useSyncExternalStore.
  // Identity changes with deps or watchOptions (timing), triggering resubscription.
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const sub = watchSignals(
        deps,
        () => {
          if (filterRef.current && !filterRef.current()) return;
          onStoreChange();
        },
        watchOptions,
      );
      subRef.current = sub;
      return () => {
        sub.dispose();
        subRef.current = null;
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps forwarded from caller; watchOptions covers timing changes
    [...deps, watchOptions],
  );

  // Snapshot: sum of lastUpdated across static deps + currently-tracked dynamic
  // signals. Unchanged on `.notify()` since it does not bump lastUpdated —
  // avoids spurious re-renders for both static and dynamic sources.
  //
  // With dynamic signals the sum alone can collide: a signal leaving the set
  // takes its lastUpdated away while the static dep that swapped it goes up. The
  // max can't, since lastUpdated comes from one increasing counter. The sum
  // stays for signals that number their updates differently.
  const getSnapshot = useCallback((): number | string => {
    let sum = 0;
    let max = 0;
    const add = ({ lastUpdated }: { readonly lastUpdated: number }) => {
      sum += lastUpdated;
      if (lastUpdated > max) max = lastUpdated;
    };
    deps.forEach(add);
    if (!watchOptions.trackSignals) return sum;
    subRef.current?.trackedSignals().forEach(add);
    return `${String(sum)}:${String(max)}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps forwarded from caller
  }, [...deps, watchOptions]);

  // Use React 18's useSyncExternalStore for concurrent-safe subscriptions.
  // getSnapshot doubles as the server snapshot: same value on server and
  // initial client render prevents hydration mismatches (Next.js, Remix, etc.)
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Return forceUpdate for manual re-renders
  return forceUpdate;
}
