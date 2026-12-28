/**
 * @jest-environment jsdom
 */
import { act } from 'react';
import { useRefSignalEffect } from './hooks/useRefSignalEffect';
import { useRefSignalMemo } from './hooks/useRefSignalMemo';
import { useRefSignalRender } from './hooks/useRefSignalRender';
import { setupPersist } from './persist/persist';
import {
  batch,
  createComputedRefSignal,
  createRefSignal,
  watch,
  type Listener,
  type RefSignal,
} from './refsignal';
import { renderHook } from './test-utils/renderHook';
import { watchSignals } from './watchSignals';

describe('effect coalescing', () => {
  it('runs once for a batch that updates several deps', () => {
    const a = createRefSignal(0);
    const b = createRefSignal(0);
    const seen: number[][] = [];
    watchSignals([a, b], () => seen.push([a.current, b.current]));

    batch(() => {
      a.update(1);
      b.update(2);
    });
    expect(seen).toEqual([[1, 2]]);

    batch(() => {
      a.current = 3;
      b.current = 4;
    }, [a, b]);
    expect(seen).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it('runs once on a diamond, with consistent derived values', () => {
    const a = createRefSignal(1);
    const x = createComputedRefSignal(() => a.current * 2, [a]);
    const y = createComputedRefSignal(() => a.current * 3, [a]);
    const seen: number[][] = [];
    watchSignals([a, x, y], () => seen.push([a.current, x.current, y.current]));

    a.update(2);
    expect(seen).toEqual([[2, 4, 6]]);
  });

  it('runs once per update outside a batch, before update() returns', () => {
    const a = createRefSignal(0);
    const b = createRefSignal(0);
    const onFire = jest.fn();
    watchSignals([a, b], onFire);

    a.update(1);
    expect(onFire).toHaveBeenCalledTimes(1);
    b.update(1);
    expect(onFire).toHaveBeenCalledTimes(2);
  });

  it('coalesces with timing options: the throttle leading run sees settled values', () => {
    const a = createRefSignal(1);
    const x = createComputedRefSignal(() => a.current * 2, [a]);
    const y = createComputedRefSignal(() => a.current * 3, [a]);
    const seen: number[][] = [];
    const sub = watchSignals([x, y], () => seen.push([x.current, y.current]), {
      throttle: 1000,
    });
    a.update(2);
    expect(seen).toEqual([[4, 6]]);
    sub.dispose();
  });

  it('keeps derived signals fresh for plain listeners and inside effects', () => {
    const a = createRefSignal(1);
    const b = createRefSignal(1);
    const doubleA = createComputedRefSignal(() => a.current * 2, [a]);
    const doubleB = createComputedRefSignal(() => b.current * 2, [b]);
    let inListener = 0;
    let inEffect = 0;
    watch(a, () => {
      inListener = doubleA.current;
    });
    watchSignals([a], () => {
      b.update(a.current);
      inEffect = doubleB.current;
    });

    a.update(5);
    expect(inListener).toBe(10);
    expect(inEffect).toBe(10);
  });

  it('watch() receives every value; effects see the last one', () => {
    const source = createRefSignal(0);
    const event = createRefSignal('');
    const values: string[] = [];
    const effects: string[] = [];
    watch(event, (v) => values.push(v));
    watchSignals([event], () => effects.push(event.current));
    watch(source, () => {
      event.update('e1');
      event.update('e2');
    });

    source.update(1);
    expect(values).toEqual(['e1', 'e2']);
    expect(effects).toEqual(['e2']);
  });

  it('runs effects triggered by effects before returning', () => {
    const a = createRefSignal(0);
    const b = createRefSignal(0);
    const c = createRefSignal(0);
    watchSignals([a], () => {
      b.update(a.current + 1);
    });
    watchSignals([b], () => {
      c.update(b.current + 1);
    });
    a.update(1);
    expect(c.current).toBe(3);
  });

  it('settles chains far deeper than the call stack allows', () => {
    const chain = Array.from({ length: 5000 }, () => createRefSignal(0));
    for (let i = 1; i < chain.length; i++) {
      watchSignals([chain[i - 1]], () => {
        chain[i]!.update(chain[i - 1]!.current);
      });
    }
    chain[0]!.update(1);
    expect(chain[chain.length - 1]!.current).toBe(1);
  });

  it('runs right away when fired by a signal from outside this core', () => {
    const listeners = new Set<Listener<number>>();
    const foreign: RefSignal<number> = {
      ...createRefSignal(0),
      subscribe: (listener) => {
        listeners.add(listener);
      },
      unsubscribe: (listener) => {
        listeners.delete(listener);
      },
    };
    const onFire = jest.fn();
    const sub = watchSignals([foreign], onFire);

    listeners.forEach((listener) => {
      listener(1);
    });
    expect(onFire).toHaveBeenCalledTimes(1);
    sub.dispose();
    expect(listeners.size).toBe(0);
  });

  it('skips an effect disposed during the propagation', () => {
    const a = createRefSignal(0);
    const onFire = jest.fn();
    const sub = watchSignals([a], onFire);
    watch(a, () => {
      sub.dispose();
    });
    a.update(1);
    expect(onFire).not.toHaveBeenCalled();
  });

  describe('errors', () => {
    let error: jest.SpyInstance;
    beforeEach(() => {
      error = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      error.mockRestore();
    });

    it('a throwing effect does not block the others', () => {
      const a = createRefSignal(0);
      const onFire = jest.fn();
      watchSignals([a], () => {
        throw new Error('boom');
      });
      watchSignals([a], onFire);
      a.update(1);
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
    });

    it('stops an endless loop, reports it, and keeps working', () => {
      const a = createRefSignal(0);
      const sub = watchSignals([a], () => {
        a.update(a.current + 1);
      });
      a.update(1);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Endless update loop'),
      );
      sub.dispose();

      const onFire = jest.fn();
      watchSignals([a], onFire);
      a.update(-1);
      expect(onFire).toHaveBeenCalledTimes(1);
    });
  });

  it('useRefSignalEffect and useRefSignalRender run once on a diamond', () => {
    const a = createRefSignal(1);
    const effects: number[][] = [];
    let renders = 0;
    const { unmount } = renderHook(() => {
      renders++;
      const x = useRefSignalMemo(() => a.current * 2, [a]);
      const y = useRefSignalMemo(() => a.current * 3, [a]);
      useRefSignalRender([x, y]);
      useRefSignalEffect(
        () => {
          effects.push([x.current, y.current]);
        },
        [x, y],
        { skipMount: true },
      );
    });
    renders = 0;
    act(() => {
      a.update(2);
    });
    expect(effects).toEqual([[4, 6]]);
    expect(renders).toBe(1);
    unmount();
  });

  it('persist writes once, after effects that update the store', async () => {
    const set = jest.fn((_key: string, _value: string) => Promise.resolve());
    const store = { a: createRefSignal(0), b: createRefSignal(0) };
    const handle = setupPersist(store, {
      key: 'k',
      storage: {
        get: () => Promise.resolve(null),
        set,
        remove: () => Promise.resolve(),
      },
    });
    await Promise.resolve();
    watchSignals([store.a], () => {
      store.b.update(store.a.current * 10);
    });

    store.a.update(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect(JSON.parse(set.mock.calls[0]![1])).toMatchObject({
      data: { a: 1, b: 10 },
    });
    handle.cleanup();
  });
});
