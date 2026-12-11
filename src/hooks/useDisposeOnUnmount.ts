import { useEffect, useRef } from 'react';

/**
 * Disposes `target` when the component unmounts, and tolerates StrictMode's
 * simulated unmount.
 *
 * StrictMode runs every effect cleanup and then re-runs the effects in the same
 * synchronous pass, while keeping the component's memoized values. Disposing
 * right in the cleanup would wipe every subscriber of a signal that the remount
 * then reuses. Effect-based subscriptions (`useRefSignalEffect`, ...) would
 * come back with their effects, but a `watch()` made outside an effect (in a
 * `useState` / `useMemo` initializer, or in the constructor of an object that
 * receives the signal) would be lost for good, in development only.
 *
 * So the cleanup schedules the dispose on a microtask, and the effect cancels it
 * when it re-runs. A StrictMode remount cancels it. A real unmount lets it run.
 *
 * Internal: not exported from the package.
 */
export function useDisposeOnUnmount(target: { dispose: () => void }): void {
  const pending = useRef<{ cancelled: boolean } | null>(null);

  useEffect(() => {
    if (pending.current) {
      pending.current.cancelled = true;
      pending.current = null;
    }
    return () => {
      const job = { cancelled: false };
      pending.current = job;
      // A promise job rather than `queueMicrotask`: Jest's modern fake timers
      // fake `queueMicrotask`, which would hold the dispose (and show it as a
      // pending timer) in consumers' tests until they advance the clock.
      void Promise.resolve().then(() => {
        if (!job.cancelled) target.dispose();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is stable for the component lifetime
  }, []);
}
