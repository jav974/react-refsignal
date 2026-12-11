/**
 * @jest-environment jsdom
 */

import { act, StrictMode, useState } from 'react';
import { renderHook } from '../test-utils/renderHook';
import { watch, type ReadonlyRefSignal } from '../refsignal';
import { useRefSignal } from './useRefSignal';

/**
 * An object handed a signal that it watches for its whole life: the case this
 * guards, e.g. a framework-free client into which a Provider injects its
 * signals. Its subscription is made outside any effect, so nothing re-creates
 * it when StrictMode remounts.
 */
class Watcher {
  readonly stop: () => void;
  constructor(signal: ReadonlyRefSignal<unknown>, onFire: () => void) {
    this.stop = watch(signal, onFire);
  }
}

describe('useRefSignal', () => {
  it('should initialize with value', () => {
    const { result } = renderHook(() => useRefSignal('test'));
    expect(result.current.current).toBe('test');
  });

  it('should update value when update is called', () => {
    const { result } = renderHook(() => useRefSignal('test'));
    act(() => {
      result.current.update('newtest');
    });
    expect(result.current.current).toBe('newtest');
  });

  it('should not trigger re-rendering when update is called', () => {
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount++;
      return useRefSignal('test');
    });

    act(() => {
      result.current.update('newtest');
    });

    expect(renderCount).toBe(1); // Should only render once
  });

  it('should subscribe/get notified when value is updated', () => {
    const { result } = renderHook(() => useRefSignal('test'));

    act(() => {
      const listener = jest.fn();
      result.current.subscribe(listener);
      expect(listener).not.toHaveBeenCalled();
      result.current.update('newtest');
      expect(listener).toHaveBeenCalledWith('newtest');
    });
  });

  it('should not get notified after unsubscribe and value is updated', () => {
    const { result } = renderHook(() => useRefSignal('test'));

    act(() => {
      const listener = jest.fn();
      result.current.subscribe(listener);
      result.current.unsubscribe(listener);
      result.current.update('newtest');
      expect(listener).not.toHaveBeenCalled();
    });
  });

  it('applies interceptor on update', () => {
    const { result } = renderHook(() =>
      useRefSignal(0, { interceptor: (v) => Math.max(0, v) }),
    );
    act(() => {
      result.current.update(-10);
    });
    expect(result.current.current).toBe(0);
  });
});

describe('useRefSignal — StrictMode', () => {
  // StrictMode runs effect cleanups then re-runs the effects while keeping
  // memoized values. Disposing in the cleanup would wipe the subscribers of a
  // signal the remount reuses. Effect-based subscriptions (useRefSignalEffect)
  // come back with their effects; subscriptions made outside effects don't.

  it('an object watching the signal keeps receiving updates across the StrictMode cycle', async () => {
    const listener = jest.fn();
    const { result } = renderHook(
      () => {
        const signal = useRefSignal(0);
        useState(() => new Watcher(signal, listener));
        return signal;
      },
      { wrapper: StrictMode },
    );
    await Promise.resolve(); // let any deferred dispose run

    act(() => {
      result.current.update(1);
    });
    // StrictMode double-invokes the initializer, so there may be two watchers:
    // what matters is that they were not wiped (0 calls before the fix).
    expect(listener).toHaveBeenCalled();
  });

  it('still disposes on a real unmount, after the microtask', async () => {
    const listener = jest.fn();
    const { result, unmount } = renderHook(
      () => {
        const signal = useRefSignal(0);
        useState(() => new Watcher(signal, listener));
        return signal;
      },
      { wrapper: StrictMode },
    );
    const signal = result.current;
    unmount();
    await Promise.resolve();

    signal.update(1);
    expect(listener).not.toHaveBeenCalled();
  });
});
