/**
 * @jest-environment jsdom
 */
import { act } from 'react';
import { renderHook } from '../test-utils/renderHook';
import {
  batch,
  CANCEL,
  createRefSignal,
  setDevToolsAdapter,
  type RefSignal,
} from '../refsignal';
import { broadcast, localStorageTransport, useBroadcast } from './index';
import { setupBroadcast } from './broadcast';
import { useRefSignal } from '../hooks/useRefSignal';
import { setupRafMock } from '../test-utils/raf';
import type { BroadcastOptions } from './types';
import type { Transport } from './transport';
import * as v8 from 'node:v8';

type ScoreStore = { score: RefSignal<number> };

/**
 * Builds and instantiates a one-signal broadcast store. Collapses the
 * `const factory = broadcast(() => ({ score: createRefSignal(initial) }), opts); const store = factory();`
 * pattern that repeats across this file into one call. `initial` defaults to 0.
 */
function mountScoreBroadcaster(
  options: BroadcastOptions<ScoreStore>,
  initial = 0,
) {
  return broadcast(() => ({ score: createRefSignal(initial) }), options)();
}

// ─── Transport mocks ──────────────────────────────────────────────────────────

type Listener = (msg: unknown) => void;

/** Minimal BroadcastChannel stub — channels share a bus per name. */
const buses = new Map<string, Set<{ instance: MockBC; cb: Listener | null }>>();

class MockBC {
  name: string;
  onmessage: ((e: { data: unknown }) => void) | null = null;

  constructor(name: string) {
    this.name = name;
    if (!buses.has(name)) buses.set(name, new Set());
    buses.get(name)!.add({ instance: this, cb: null });
  }

  postMessage(data: unknown) {
    for (const entry of buses.get(this.name) ?? []) {
      if (entry.instance !== this && entry.instance.onmessage) {
        entry.instance.onmessage({ data });
      }
    }
  }

  close() {
    const bus = buses.get(this.name);
    if (bus) {
      for (const entry of bus) {
        if (entry.instance === this) {
          bus.delete(entry);
          break;
        }
      }
    }
  }
}

beforeEach(() => {
  buses.clear();
  (globalThis as any).BroadcastChannel = MockBC;
  jest.useFakeTimers();
});

afterEach(() => {
  delete (globalThis as any).BroadcastChannel;
  jest.useRealTimers();
});

// Helper: simulate a message arriving from another tab on a channel.
// Routes through `postMessage` + `close` so the delivery path matches
// production usage (BroadcastChannel never delivers to its own sender).
function deliverFromOtherTab(channel: string, msg: unknown) {
  const sender = new MockBC(channel);
  sender.postMessage(msg);
  sender.close();
}

// ─── broadcast() — factory wrapper ───────────────────────────────────────────

describe('broadcast() — many-to-many', () => {
  it('sends snapshot to other tabs when a signal updates', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
    });

    const received: unknown[] = [];
    deliverFromOtherTab('test', null); // warm up listener

    // Intercept outgoing by listening on the same channel from "another tab"
    const bc = new MockBC('test');
    bc.onmessage = (e) => received.push(e.data);

    store.score.update(42);

    expect(received).toHaveLength(1);
    expect((received[0] as any).type).toBe('update');
    expect((received[0] as any).payload.score).toBe(42);

    bc.close();
  });

  it('applies incoming snapshot from another tab', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
    });

    deliverFromOtherTab('test', {
      type: 'update',
      tabId: 'other-tab',
      payload: { score: 99 },
    });

    expect(store.score.current).toBe(99);
  });

  it('ignores own messages (tabId check)', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
    });

    // Simulate a message arriving with our own TAB_ID — should be ignored
    // We can't know the internal TAB_ID, but we can verify applying a snapshot
    // from a known-different tabId works, and count updates
    const listener = jest.fn();
    store.score.subscribe(listener);

    // Incoming from other tab — should apply
    deliverFromOtherTab('test', {
      type: 'update',
      tabId: 'other-tab',
      payload: { score: 5 },
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('skips outgoing send when filter returns false', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
      filter: (s) => s.score > 10,
    });

    const received: unknown[] = [];
    const bc = new MockBC('test');
    bc.onmessage = (e) => received.push(e.data);

    store.score.update(5); // filter false — skip
    expect(received).toHaveLength(0);

    store.score.update(15); // filter true — send
    expect(received).toHaveLength(1);

    bc.close();
  });

  it('respects throttle — collapses rapid updates into one send', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
      throttle: 100,
    });

    const received: unknown[] = [];
    const bc = new MockBC('test');
    bc.onmessage = (e) => received.push(e.data);

    store.score.update(1); // leading edge
    store.score.update(2);
    store.score.update(3);
    jest.advanceTimersByTime(110); // trailing edge

    expect(received).toHaveLength(2); // leading + trailing
    bc.close();
  });

  it('ignores unknown keys in incoming snapshot', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
    });

    expect(() => {
      deliverFromOtherTab('test', {
        type: 'update',
        tabId: 'other-tab',
        payload: { score: 10, unknown: 'ignored' },
      });
    }).not.toThrow();

    expect(store.score.current).toBe(10);
  });

  it('ignores malformed messages', () => {
    const store = mountScoreBroadcaster({
      channel: 'test',
    });

    expect(() => {
      deliverFromOtherTab('test', null);
      deliverFromOtherTab('test', 'not-an-object');
      deliverFromOtherTab('test', { noType: true });
    }).not.toThrow();

    expect(store.score.current).toBe(0);
  });
});

// ─── broadcast() — one-to-many ────────────────────────────────────────────────

describe('broadcast() — one-to-many', () => {
  it('calls onBroadcasterChange(true) when elected', () => {
    const onBroadcasterChange = jest.fn();
    mountScoreBroadcaster({
      channel: 'elect',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 100,
    });

    // Immediate election with no competition — should win
    expect(onBroadcasterChange).toHaveBeenCalledWith(true);
  });

  it('elected tab sends updates; non-elected tab does not', () => {
    const received: unknown[] = [];

    // Tab A — broadcaster
    const storeA = mountScoreBroadcaster({
      channel: 'elect',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    const bc = new MockBC('elect');
    bc.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    storeA.score.update(10);
    expect(received).toHaveLength(1);
    bc.close();
  });

  it('non-broadcaster receives incoming updates', () => {
    mountScoreBroadcaster({
      channel: 'recv',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    const store = mountScoreBroadcaster({
      channel: 'recv',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    // Deliver an incoming update regardless of broadcaster status
    deliverFromOtherTab('recv', {
      type: 'update',
      tabId: 'other-tab',
      payload: { score: 77 },
    });

    expect(store.score.current).toBe(77);
  });

  it('re-elects when broadcaster sends bye', () => {
    const onBroadcasterChange = jest.fn();

    // First tab — becomes broadcaster
    mountScoreBroadcaster({
      channel: 'bye-test',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    // Second tab — observes
    mountScoreBroadcaster({
      channel: 'bye-test',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
      onBroadcasterChange,
    });

    // Simulate first tab sending bye
    deliverFromOtherTab('bye-test', { type: 'bye', tabId: 'leaving-tab' });

    // After bye, re-election runs — second tab should win (or at least re-check)
    jest.advanceTimersByTime(110);
    // We just verify no throw and the callback was invoked at some point
    expect(onBroadcasterChange).toHaveBeenCalled();
  });
});

// ─── useBroadcast() hook ──────────────────────────────────────────────────────

describe('useBroadcast()', () => {
  // Two stores in the same process share the same TAB_ID, so they ignore each
  // other's outgoing messages (correct behaviour in production — different tabs
  // have different IDs). Tests split: outgoing and incoming are verified separately.

  it('sends snapshot to other tabs when a signal updates', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, { channel: 'hook-out' });
    });

    const received: unknown[] = [];
    const spy = new MockBC('hook-out');
    spy.onmessage = (e) => received.push(e.data);

    act(() => {
      store.score.update(55);
    });

    expect(received).toHaveLength(1);
    expect((received[0] as any).type).toBe('update');
    expect((received[0] as any).payload.score).toBe(55);

    spy.close();
  });

  it('applies incoming snapshot from another tab', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, { channel: 'hook-in' });
    });

    act(() => {
      deliverFromOtherTab('hook-in', {
        type: 'update',
        tabId: 'other-tab',
        payload: { score: 55 },
      });
    });

    expect(store.score.current).toBe(55);
  });

  it('cleans up transport on unmount', () => {
    const store = { score: createRefSignal(0) };
    const { unmount } = renderHook(() => {
      useBroadcast(store, { channel: 'unmount-test' });
    });

    unmount();

    // After unmount the channel bus should be empty (channel closed)
    const bus = buses.get('unmount-test') ?? new Set();
    expect(bus.size).toBe(0);
  });

  it('resubscribes when channel changes', () => {
    const store = { score: createRefSignal(0) };
    let channel = 'ch-1';

    const { rerender } = renderHook(() => {
      useBroadcast(store, { channel });
    });

    channel = 'ch-2';
    rerender();

    // Old channel should be cleaned up
    const oldBus = buses.get('ch-1') ?? new Set();
    expect(oldBus.size).toBe(0);
  });

  it('respects filter — skips outgoing send when filter returns false', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, {
        channel: 'filter-hook',
        filter: (s) => s.score > 10,
      });
    });

    const received: unknown[] = [];
    const spy = new MockBC('filter-hook');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    act(() => {
      store.score.update(5);
    }); // filter false — no send
    expect(received).toHaveLength(0);

    act(() => {
      store.score.update(15);
    }); // filter true — send
    expect(received).toHaveLength(1);
    expect((received[0] as any).payload.score).toBe(15);

    spy.close();
  });

  it('one-to-many: sends bye on unmount', () => {
    const store = { score: createRefSignal(0) };
    const received: unknown[] = [];

    const bc = new MockBC('bye-hook');
    bc.onmessage = (e) => received.push(e.data);

    const { unmount } = renderHook(() => {
      useBroadcast(store, {
        channel: 'bye-hook',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        heartbeatInterval: 1000,
      });
    });

    unmount();

    const byeMsgs = received.filter((m: any) => m?.type === 'bye');
    expect(byeMsgs).toHaveLength(1);

    bc.close();
  });

  // ── isBroadcaster return value ───────────────────────────────────────────────

  it('isBroadcaster starts true in many-to-many mode', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, { channel: 'is-bc-m2m' }),
    );
    expect(result.current.isBroadcaster.current).toBe(true);
  });

  it('isBroadcaster is false when a lower-ID tab holds broadcaster status', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'is-bc-o2m-false',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        heartbeatInterval: 1000,
      }),
    );

    // Tab wins election immediately as sole tab, then a lower-ID tab claims it
    act(() => {
      deliverFromOtherTab('is-bc-o2m-false', {
        type: 'broadcaster-claim',
        tabId: '0000', // lower ID → this tab yields
      });
    });

    expect(result.current.isBroadcaster.current).toBe(false);
  });

  it('isBroadcaster becomes true when tab wins election', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'is-bc-elect',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        heartbeatInterval: 1000,
      }),
    );

    // Simulate broadcaster-claim arriving from a tab with a higher TAB_ID
    // (so this tab keeps broadcaster status via the election logic)
    act(() => {
      deliverFromOtherTab('is-bc-elect', {
        type: 'broadcaster-claim',
        tabId: 'zzz-higher-id', // higher than TAB_ID → this tab remains broadcaster
      });
    });

    // After receiving a claim from a higher ID, this tab asserts itself
    expect(result.current.isBroadcaster.current).toBe(true);
  });

  it('isBroadcaster signal is correct across channel and mode changes', () => {
    const store = { score: createRefSignal(0) };
    let channel = 'is-bc-ch1';
    let mode: 'many-to-many' | 'one-to-many' = 'many-to-many';

    const { result, rerender } = renderHook(() =>
      useBroadcast(store, {
        channel,
        mode,
        heartbeatInterval: 1000,
        initialElectionDelay: 0,
      }),
    );

    expect(result.current.isBroadcaster.current).toBe(true); // many-to-many — always true

    // Switch to one-to-many — sole tab wins election immediately
    channel = 'is-bc-ch2';
    mode = 'one-to-many';
    rerender();

    expect(result.current.isBroadcaster.current).toBe(true); // won election as sole tab

    // A lower-ID competitor arrives — this tab yields
    act(() => {
      deliverFromOtherTab('is-bc-ch2', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });

    expect(result.current.isBroadcaster.current).toBe(false);
  });

  it('isBroadcaster signal is stable across re-renders', () => {
    const store = { score: createRefSignal(0) };
    const { result, rerender } = renderHook(() =>
      useBroadcast(store, { channel: 'is-bc-stable' }),
    );

    const signalRef = result.current.isBroadcaster;
    rerender();
    expect(result.current.isBroadcaster).toBe(signalRef);
  });

  it('user onBroadcasterChange is still called when isBroadcaster signal is returned', () => {
    const store = { score: createRefSignal(0) };
    const onChange = jest.fn();

    renderHook(() =>
      useBroadcast(store, {
        channel: 'is-bc-callback',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        heartbeatInterval: 1000,
        onBroadcasterChange: onChange,
      }),
    );

    act(() => {
      deliverFromOtherTab('is-bc-callback', {
        type: 'broadcaster-claim',
        tabId: 'zzz-higher-id',
      });
    });

    expect(onChange).toHaveBeenCalledWith(true);
  });
});

// ─── localStorage transport (explicit opt-in) ─────────────────────────────────

describe('localStorage transport', () => {
  // Prove the explicit transport needs no BroadcastChannel at all.
  beforeEach(() => {
    delete (globalThis as any).BroadcastChannel;
  });

  it('writes to localStorage and receives via storage event', () => {
    const storeA = { score: createRefSignal(0) };
    const storeB = { score: createRefSignal(0) };

    renderHook(() => {
      useBroadcast(storeA, {
        channel: 'ls-test',
        transport: localStorageTransport('ls-test'),
      });
    });
    renderHook(() => {
      useBroadcast(storeB, {
        channel: 'ls-test',
        transport: localStorageTransport('ls-test'),
      });
    });

    // Simulate a storage event (as if another tab wrote)
    const msg = JSON.stringify({
      type: 'update',
      tabId: 'other-tab',
      payload: { score: 33 },
    });

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: '__bc__ls-test', newValue: msg }),
      );
    });

    expect(storeB.score.current).toBe(33);
  });

  it('writes outgoing updates to localStorage (post path)', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, {
        channel: 'ls-post',
        transport: localStorageTransport('ls-post'),
      });
    });

    act(() => {
      store.score.update(21);
    });

    const raw = localStorage.getItem('__bc__ls-post');
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)).toMatchObject({
      type: 'update',
      payload: { score: 21 },
    });
  });

  it('swallows storage write failures (quota / unavailable)', () => {
    const setItem = jest
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
    try {
      const store = { score: createRefSignal(0) };
      renderHook(() => {
        useBroadcast(store, {
          channel: 'ls-quota',
          transport: localStorageTransport('ls-quota'),
        });
      });

      expect(() => {
        act(() => {
          store.score.update(1);
        });
      }).not.toThrow();
    } finally {
      setItem.mockRestore();
    }
  });

  it('ignores storage events for other keys', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, {
        channel: 'ls-test2',
        transport: localStorageTransport('ls-test2'),
      });
    });

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'unrelated-key',
          newValue: JSON.stringify({
            type: 'update',
            tabId: 'x',
            payload: { score: 99 },
          }),
        }),
      );
    });

    expect(store.score.current).toBe(0);
  });

  it('handles corrupt JSON gracefully', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, {
        channel: 'ls-corrupt',
        transport: localStorageTransport('ls-corrupt'),
      });
    });

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: '__bc__ls-corrupt',
            newValue: '{not valid json',
          }),
        );
      });
    }).not.toThrow();

    expect(store.score.current).toBe(0);
  });

  it('ignores storage event with null newValue', () => {
    const store = { score: createRefSignal(0) };
    renderHook(() => {
      useBroadcast(store, {
        channel: 'ls-null',
        transport: localStorageTransport('ls-null'),
      });
    });

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', { key: '__bc__ls-null', newValue: null }),
        );
      });
    }).not.toThrow();

    expect(store.score.current).toBe(0);
  });
});

// ─── Edge cases ───────────────────────────────────────────────────────────────

describe('edge cases — store shape', () => {
  it('snapshots all signals in a multi-signal store', () => {
    const factory = broadcast(
      () => ({ x: createRefSignal(0), y: createRefSignal(0) }),
      { channel: 'multi' },
    );
    const store = factory();

    const received: unknown[] = [];
    const spy = new MockBC('multi');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    store.x.update(10);

    expect(received).toHaveLength(1);
    const payload = (received[0] as any).payload;
    expect(payload.x).toBe(10);
    expect(payload.y).toBe(0); // full snapshot, not just changed signal

    spy.close();
  });

  it('applies incoming snapshot to all matching signals', () => {
    const factory = broadcast(
      () => ({ x: createRefSignal(0), y: createRefSignal(0) }),
      { channel: 'multi-recv' },
    );
    const store = factory();

    deliverFromOtherTab('multi-recv', {
      type: 'update',
      tabId: 'other',
      payload: { x: 3, y: 7 },
    });

    expect(store.x.current).toBe(3);
    expect(store.y.current).toBe(7);
  });

  it('ignores non-signal values in store during snapshot', () => {
    const factory = broadcast(
      () => ({ score: createRefSignal(0), label: 'static' as unknown }),
      { channel: 'mixed' },
    );
    const store = factory();

    const received: unknown[] = [];
    const spy = new MockBC('mixed');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    store.score.update(5);

    expect(received).toHaveLength(1);
    const payload = (received[0] as any).payload;
    expect(payload.score).toBe(5);
    expect('label' in payload).toBe(false); // non-signal excluded

    spy.close();
  });

  it('does not throw when applying snapshot containing a non-signal key', () => {
    const factory = broadcast(
      () => ({ score: createRefSignal(0), label: 'static' as unknown }),
      { channel: 'mixed-recv' },
    );
    const store = factory();

    expect(() => {
      deliverFromOtherTab('mixed-recv', {
        type: 'update',
        tabId: 'other',
        payload: { score: 9, label: 'ignored' },
      });
    }).not.toThrow();

    expect(store.score.current).toBe(9);
  });
});

describe('edge cases — one-to-many election', () => {
  it('yields broadcaster status when a lower-ID tab sends broadcaster-claim', () => {
    const onBroadcasterChange = jest.fn();
    mountScoreBroadcaster({
      channel: 'yield',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 100,
    });

    // Our tab won election immediately — should be broadcaster
    expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);

    // A tab with a lexicographically smaller ID claims broadcaster
    deliverFromOtherTab('yield', { type: 'broadcaster-claim', tabId: '0000' });

    expect(onBroadcasterChange).toHaveBeenLastCalledWith(false);
  });

  it('yields to a lower-ID tab announced via hello, sends state-handoff', () => {
    const onBroadcasterChange = jest.fn();
    mountScoreBroadcaster(
      {
        channel: 'hello-yield',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        onBroadcasterChange,
        heartbeatInterval: 1000,
      },
      42,
    );

    // Tab wins initial election (no competition yet)
    expect(onBroadcasterChange).toHaveBeenCalledWith(true);

    const received: unknown[] = [];
    const spy = new MockBC('hello-yield');
    spy.onmessage = (e) => received.push(e.data);

    // A lower-ID tab announces itself via hello — triggers electBroadcaster, which yields
    deliverFromOtherTab('hello-yield', {
      type: 'hello',
      tabId: '0000',
      ts: Date.now(),
    });

    expect(onBroadcasterChange).toHaveBeenLastCalledWith(false);
    const handoff = received.find((m: any) => m?.type === 'state-handoff');
    expect(handoff).toBeDefined();
    expect((handoff as any).payload.score).toBe(42);

    spy.close();
  });

  it('removes dead tabs after heartbeatTimeout and re-elects', () => {
    const onBroadcasterChange = jest.fn();

    // Simulate another tab that will go silent
    deliverFromOtherTab('timeout-test', {
      type: 'hello',
      tabId: '0000', // lower ID — would normally win
      ts: Date.now(),
    });

    mountScoreBroadcaster({
      channel: 'timeout-test',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 100,
      heartbeatTimeout: 500,
    });

    // The other tab (0000) should win election initially since it was seen
    // After heartbeatTimeout ms of silence, it gets pruned and we take over
    jest.advanceTimersByTime(600); // past heartbeatTimeout

    expect(onBroadcasterChange).toHaveBeenCalledWith(true);
  });

  it('sends state-handoff when yielding to a lower-ID broadcaster-claim', () => {
    const store = mountScoreBroadcaster({
      channel: 'handoff-send',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    // Set a known value so we can assert it appears in the handoff payload
    store.score.update(42);

    const received: unknown[] = [];
    const spy = new MockBC('handoff-send');
    spy.onmessage = (e) => received.push(e.data);

    // A tab with a lexicographically lower ID claims broadcaster — we yield
    deliverFromOtherTab('handoff-send', {
      type: 'broadcaster-claim',
      tabId: '0000',
    });

    const handoff = received.find((m: any) => m?.type === 'state-handoff');
    expect(handoff).toBeDefined();
    expect((handoff as any).payload.score).toBe(42);

    spy.close();
  });

  it('applies state-handoff from yielding tab when this tab is broadcaster', () => {
    const store = mountScoreBroadcaster({
      channel: 'handoff-recv',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    // This tab wins election immediately (no competition) — isBroadcaster = true
    // Simulate the yielding broadcaster sending its in-memory state
    deliverFromOtherTab('handoff-recv', {
      type: 'state-handoff',
      tabId: 'other-tab',
      payload: { score: 99 },
    });

    expect(store.score.current).toBe(99);
  });

  it('non-broadcaster ignores state-handoff', () => {
    const store = mountScoreBroadcaster({
      channel: 'handoff-ignore',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 100,
    });

    // Force the tab to yield broadcaster role
    deliverFromOtherTab('handoff-ignore', {
      type: 'broadcaster-claim',
      tabId: '0000',
    });

    // Now it's a non-broadcaster — state-handoff should be ignored
    store.score.update(42); // update via update() — but isBroadcaster is false so no send
    deliverFromOtherTab('handoff-ignore', {
      type: 'state-handoff',
      tabId: 'other-tab',
      payload: { score: 77 },
    });

    expect(store.score.current).toBe(42); // unchanged
  });
});

describe('initialElectionDelay', () => {
  it('defers first election by the configured delay', () => {
    jest.useFakeTimers();
    try {
      const onBroadcasterChange = jest.fn();
      mountScoreBroadcaster({
        channel: 'delay-basic',
        mode: 'one-to-many',
        onBroadcasterChange,
        heartbeatInterval: 1000,
        initialElectionDelay: 50,
      });

      // Not elected yet — within the delay window
      expect(onBroadcasterChange).not.toHaveBeenCalled();

      jest.advanceTimersByTime(49);
      expect(onBroadcasterChange).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('defaults to heartbeatInterval + 100 (400ms with the default heartbeat)', () => {
    jest.useFakeTimers();
    try {
      const onBroadcasterChange = jest.fn();
      mountScoreBroadcaster({
        channel: 'delay-default',
        mode: 'one-to-many',
        onBroadcasterChange,
      });

      // The 300ms heartbeat tick fires inside the window — must not claim.
      jest.advanceTimersByTime(399);
      expect(onBroadcasterChange).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('derived default scales with a raised heartbeatInterval', () => {
    jest.useFakeTimers();
    try {
      const onBroadcasterChange = jest.fn();
      mountScoreBroadcaster({
        channel: 'delay-derived',
        mode: 'one-to-many',
        onBroadcasterChange,
        heartbeatInterval: 1000,
      });

      jest.advanceTimersByTime(1099);
      expect(onBroadcasterChange).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('heartbeat ticks inside the window do not claim — explicit delay > heartbeatInterval is honored', () => {
    jest.useFakeTimers();
    try {
      const onBroadcasterChange = jest.fn();
      mountScoreBroadcaster({
        channel: 'delay-gated',
        mode: 'one-to-many',
        onBroadcasterChange,
        heartbeatInterval: 100,
        initialElectionDelay: 500,
      });

      // Four heartbeat ticks fire before the deferred election — none claims.
      jest.advanceTimersByTime(499);
      expect(onBroadcasterChange).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('initialElectionDelay: 0 elects synchronously', () => {
    const onBroadcasterChange = jest.fn();
    mountScoreBroadcaster({
      channel: 'delay-zero',
      mode: 'one-to-many',
      onBroadcasterChange,
      heartbeatInterval: 1000,
      initialElectionDelay: 0,
    });

    expect(onBroadcasterChange).toHaveBeenCalledWith(true);
  });

  it('peer hello arriving within the delay window prevents transient self-election', () => {
    jest.useFakeTimers();
    try {
      const onBroadcasterChange = jest.fn();
      mountScoreBroadcaster({
        channel: 'delay-peer',
        mode: 'one-to-many',
        onBroadcasterChange,
        heartbeatInterval: 1000,
        initialElectionDelay: 50,
      });

      // Within the delay window, a lower-ID peer hellos
      deliverFromOtherTab('delay-peer', {
        type: 'hello',
        tabId: '0000',
        ts: Date.now(),
      });

      // Scheduled election fires — peer in tabsLastSeen already, so our tab
      // correctly does NOT self-elect
      jest.advanceTimersByTime(50);

      expect(onBroadcasterChange).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('scheduled election is cancelled on unmount before it fires', () => {
    jest.useFakeTimers();
    try {
      const onBroadcasterChange = jest.fn();
      const { unmount } = renderHook(() =>
        useBroadcast(
          { score: createRefSignal(0) },
          {
            channel: 'delay-cancel',
            mode: 'one-to-many',
            onBroadcasterChange,
            heartbeatInterval: 1000,
            initialElectionDelay: 50,
          },
        ),
      );

      // Unmount within the delay window
      jest.advanceTimersByTime(20);
      unmount();

      // Timer would have fired at 50ms — advance past that; nothing should happen
      jest.advanceTimersByTime(100);

      expect(onBroadcasterChange).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

// ─── visibility handling (one-to-many only) ──────────────────────────────────

describe('visibility handling', () => {
  // jsdom's document.visibilityState is a getter — override with a value we
  // control for the duration of the test.
  const setVisibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => state,
    });
  };

  it('hidden → yields broadcaster role and posts bye', () => {
    setVisibility('visible');
    const onBroadcasterChange = jest.fn();
    const received: unknown[] = [];
    const spy = new MockBC('vis-hidden');
    spy.onmessage = (e) => received.push(e.data);

    mountScoreBroadcaster({
      channel: 'vis-hidden',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 1000,
    });

    // Elected as sole tab
    expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    received.length = 0;

    // Transition to hidden — should yield + send bye
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(onBroadcasterChange).toHaveBeenLastCalledWith(false);
    expect(received.some((m: any) => m?.type === 'bye')).toBe(true);

    spy.close();
    setVisibility('visible');
  });

  it('hidden → visible resumes heartbeat + reclaims if alone', () => {
    jest.useFakeTimers();
    try {
      setVisibility('visible');
      const onBroadcasterChange = jest.fn();
      mountScoreBroadcaster({
        channel: 'vis-resume',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        onBroadcasterChange,
        heartbeatInterval: 1000,
      });

      expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);

      // Hide — yields
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(onBroadcasterChange).toHaveBeenLastCalledWith(false);

      // Show — resumes. With initialElectionDelay: 0 and no competing peers,
      // we reclaim immediately.
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));

      expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    } finally {
      jest.useRealTimers();
      setVisibility('visible');
    }
  });

  it('mounted while hidden → does not start heartbeat until visible', () => {
    setVisibility('hidden');
    const onBroadcasterChange = jest.fn();
    mountScoreBroadcaster({
      channel: 'vis-mounted-hidden',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 1000,
    });

    // Hidden at mount — no election, no onBroadcasterChange
    expect(onBroadcasterChange).not.toHaveBeenCalled();

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
    setVisibility('visible');
  });

  it('unmount removes the visibilitychange listener', () => {
    setVisibility('visible');
    const store = { score: createRefSignal(0) };
    const cleanup = setupBroadcast(store, {
      channel: 'vis-cleanup',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 1000,
    });

    cleanup();

    const onBroadcasterChange = jest.fn();
    const cleanup2 = setupBroadcast(store, {
      channel: 'vis-cleanup-2',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 1000,
    });

    // Firing visibility events for the already-cleaned-up first subscription
    // must NOT affect anything (listener removed). If the old listener
    // leaked, we'd see a second onBroadcasterChange transition on it.
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));

    cleanup2();
    setVisibility('visible');
    // onBroadcasterChange belongs to the second subscription only — its
    // transitions are what we'd see; the first subscription must be inert.
    // This is best-effort: the stronger assertion would be listener count,
    // but jsdom doesn't expose it cleanly.
    expect(onBroadcasterChange).toHaveBeenCalled();
  });
});

describe('edge cases — useBroadcast filter ref', () => {
  it('picks up filter changes without resubscription', () => {
    const store = { score: createRefSignal(0) };
    let allow = false;

    const { rerender } = renderHook(() => {
      useBroadcast(store, { channel: 'filter-ref', filter: () => allow });
    });

    const received: unknown[] = [];
    const spy = new MockBC('filter-ref');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    act(() => {
      store.score.update(1);
    }); // allow=false — skip
    expect(received).toHaveLength(0);

    allow = true;
    rerender(); // filter ref updated, no resubscription

    act(() => {
      store.score.update(2);
    }); // allow=true — send
    expect(received).toHaveLength(1);

    spy.close();
  });
});

// ─── Signal-level broadcast (createRefSignal broadcast option) ────────────────

describe('createRefSignal — broadcast option (string shorthand)', () => {
  it('sends outgoing message when signal updates', () => {
    const signal = createRefSignal(0, { broadcast: 'sig-ch' });

    const received: unknown[] = [];
    const spy = new MockBC('sig-ch');
    spy.onmessage = (e) => received.push(e.data);

    signal.update(7);

    expect(received).toHaveLength(1);
    expect((received[0] as any).type).toBe('update');
    expect((received[0] as any).payload._).toBe(7);

    spy.close();
  });

  it('applies incoming update from another tab', () => {
    const signal = createRefSignal(0, { broadcast: 'sig-recv' });

    deliverFromOtherTab('sig-recv', {
      type: 'update',
      tabId: 'other-tab',
      payload: { _: 42 },
    });

    expect(signal.current).toBe(42);
  });

  it('object form — channel + mode options respected', () => {
    const onBroadcasterChange = jest.fn();
    createRefSignal(0, {
      broadcast: {
        channel: 'sig-obj',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        onBroadcasterChange,
      },
    });

    // initial election fires immediately in one-to-many
    expect(onBroadcasterChange).toHaveBeenCalledWith(true);
  });

  it('filter blocks outgoing when returns false', () => {
    let allow = false;
    const signal = createRefSignal(0, {
      broadcast: { channel: 'sig-filter', filter: () => allow },
    });

    const received: unknown[] = [];
    const spy = new MockBC('sig-filter');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    signal.update(1); // allow=false — skip
    expect(received).toHaveLength(0);

    allow = true;
    signal.update(2); // allow=true — send
    expect(received).toHaveLength(1);

    spy.close();
  });
});

// ─── useRefSignal — broadcast option ─────────────────────────────────────────

describe('useRefSignal — broadcast option', () => {
  it('sends outgoing message when signal updates (after mount effect)', () => {
    const received: unknown[] = [];
    const spy = new MockBC('hook-sig');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    const { result } = renderHook(() =>
      useRefSignal(0, { broadcast: 'hook-sig' }),
    );

    act(() => {
      result.current.update(5);
    });

    expect(received).toHaveLength(1);
    expect((received[0] as any).payload._).toBe(5);

    spy.close();
  });

  it('applies incoming update from another tab', () => {
    const { result } = renderHook(() =>
      useRefSignal(0, { broadcast: 'hook-sig-recv' }),
    );

    act(() => {
      deliverFromOtherTab('hook-sig-recv', {
        type: 'update',
        tabId: 'other-tab',
        payload: { _: 99 },
      });
    });

    expect(result.current.current).toBe(99);
  });

  it('stops sending after unmount', () => {
    const received: unknown[] = [];
    const spy = new MockBC('hook-unmount');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    const { result, unmount } = renderHook(() =>
      useRefSignal(0, { broadcast: 'hook-unmount' }),
    );

    act(() => {
      result.current.update(1);
    });
    expect(received).toHaveLength(1);

    unmount();
    received.length = 0;

    // After unmount, the signal still exists but the transport subscription was torn down.
    // A direct .update() should not send anything over the channel.
    result.current.update(2);
    expect(received).toHaveLength(0);

    spy.close();
  });

  it('string shorthand works identically to object form', () => {
    const received: unknown[] = [];
    const spy = new MockBC('hook-str');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    const { result } = renderHook(() =>
      useRefSignal(0, { broadcast: 'hook-str' }),
    );

    act(() => {
      result.current.update(3);
    });
    expect(received).toHaveLength(1);

    spy.close();
  });
});

// ─── Branch coverage ──────────────────────────────────────────────────────────

describe('branch coverage', () => {
  it('SSR guard: returns a no-op cleanup when window is undefined', () => {
    const savedWindow = (global as any).window;
    (global as any).window = undefined;
    try {
      const store = { score: createRefSignal(0) };
      const cleanup = setupBroadcast(store, { channel: 'ssr-bc' });
      expect(typeof cleanup).toBe('function');
      expect(() => {
        cleanup();
      }).not.toThrow(); // covers the returned () => {} function
    } finally {
      (global as any).window = savedWindow;
    }
  });

  it('frame option: collapses rapid updates into one send per frame', () => {
    const raf = setupRafMock();

    const store = mountScoreBroadcaster({
      channel: 'raf-bc',
      frame: true,
    });

    const received: unknown[] = [];
    const spy = new MockBC('raf-bc');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    store.score.update(1);
    store.score.update(2);
    expect(received).toHaveLength(0); // batched, not sent yet

    raf.fire();
    expect(received).toHaveLength(1); // one send per frame

    spy.close();
    raf.restore();
  });

  it('debounce option: rapid updates produce one send after quiet period', () => {
    const store = mountScoreBroadcaster({
      channel: 'debounce-bc',
      debounce: 100,
    });

    const received: unknown[] = [];
    const spy = new MockBC('debounce-bc');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    store.score.update(1);
    store.score.update(2);
    expect(received).toHaveLength(0);

    jest.advanceTimersByTime(100);
    expect(received).toHaveLength(1);

    spy.close();
  });

  it('prunes timed-out tabs during election, then re-elects', () => {
    const onBroadcasterChange = jest.fn();
    mountScoreBroadcaster({
      channel: 'prune-test',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      onBroadcasterChange,
      heartbeatInterval: 100,
      heartbeatTimeout: 300,
    });

    // Register a lower-ID tab — our tab yields
    deliverFromOtherTab('prune-test', {
      type: 'hello',
      tabId: '0000',
      ts: Date.now(),
    });
    expect(onBroadcasterChange).toHaveBeenLastCalledWith(false);

    // Advance past heartbeatTimeout — '0000' goes stale and is pruned, we re-elect
    jest.advanceTimersByTime(400);
    expect(onBroadcasterChange).toHaveBeenLastCalledWith(true);
  });
});

// ─── edge cases — BroadcastChannel absent at runtime ─────────────────────────

describe('edge cases — BroadcastChannel absent at runtime', () => {
  it('no-ops with a dev warning when BroadcastChannel is unavailable and no transport is given', () => {
    // window exists but BroadcastChannel is not available (pre-2022 browsers)
    delete (globalThis as any).BroadcastChannel;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const store = { score: createRefSignal(0) };
      expect(() => {
        const cleanup = setupBroadcast(store, { channel: 'no-bc' });
        cleanup();
      }).not.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('localStorageTransport'),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

// ─── custom transport ─────────────────────────────────────────────────────────

// NOTE: two live setupBroadcast instances can't talk to each other inside one
// test process — they share the module-scope TAB_ID and drop each other's
// messages as self-echoes (real tabs/workers are separate realms). So these
// tests use one live instance: spy on outgoing `post`, inject incoming
// messages through the captured `listen` callback.

/** Recording transport — captures posts, exposes the listener for injection. */
function recordingTransport() {
  const posted: unknown[] = [];
  let deliver: ((msg: unknown) => void) | null = null;
  const transport: Transport = {
    post: (msg) => {
      posted.push(msg);
    },
    listen: (cb) => {
      deliver = cb;
      return () => {
        deliver = null;
      };
    },
  };
  return {
    transport,
    posted,
    receive: (msg: unknown) => deliver?.(msg),
  };
}

describe('custom transport', () => {
  it('routes outgoing and incoming updates through the injected transport, no BroadcastChannel needed', () => {
    // Prove full independence from the global — no BC constructor available.
    delete (globalThis as any).BroadcastChannel;

    const { transport, posted, receive } = recordingTransport();
    const store = { score: createRefSignal(0) };
    const cleanup = setupBroadcast(store, { channel: 'x', transport });

    store.score.update(42);
    expect(posted).toContainEqual(
      expect.objectContaining({ type: 'update', payload: { score: 42 } }),
    );

    receive({ type: 'update', tabId: 'other', payload: { score: 7 } });
    expect(store.score.current).toBe(7);

    cleanup();
  });

  it('structured-clone wire carries Map and Date intact (no JSON degradation)', () => {
    const { transport, posted, receive } = recordingTransport();
    const store = {
      tags: createRefSignal(new Map<string, number>()),
      seenAt: createRefSignal(new Date(0)),
    };
    const cleanup = setupBroadcast(store, { channel: 's', transport });

    // Incoming: simulate a peer's snapshot crossing a structured-clone wire.
    // (jsdom lacks structuredClone; v8 serialize/deserialize is the same
    // HTML structured clone algorithm.)
    const structuredClone = <T>(v: T): T =>
      v8.deserialize(v8.serialize(v)) as T;
    receive(
      structuredClone({
        type: 'update',
        tabId: 'other',
        payload: {
          tags: new Map([['hp', 100]]),
          seenAt: new Date('2026-07-25T00:00:00Z'),
        },
      }),
    );

    // instanceof fails across realms (v8.deserialize creates node-realm
    // objects in a jsdom test) — assert Map/Date behavior instead, which
    // JSON on the wire would have destroyed.
    expect(store.tags.current.get('hp')).toBe(100);
    expect(store.seenAt.current.toISOString()).toBe('2026-07-25T00:00:00.000Z');

    // Outgoing: the snapshot posts the live Map itself — the transport owns
    // serialization, the library never JSON-degrades it.
    store.tags.update(new Map([['mp', 50]]));
    const last = posted[posted.length - 1] as {
      payload: { tags: Map<string, number> };
    };
    expect(last.payload.tags).toBeInstanceOf(Map);
    expect(last.payload.tags.get('mp')).toBe(50);

    cleanup();
  });
});

// ─── echo suppression ─────────────────────────────────────────────────────────

// Applying a received snapshot must never re-broadcast it. Before the fix,
// the apply fired the store's own outgoing subscription: primitives were
// saved by the `current !== value` dedupe, but object values are a fresh
// clone on every hop, so two peers ping-ponged a single Map/object update
// forever at wire-latency rate.
describe('echo suppression — applied snapshots are not re-broadcast', () => {
  it('does not echo an incoming object update back out', () => {
    const { transport, posted, receive } = recordingTransport();
    const store = { pos: createRefSignal({ x: 0 }) };
    const cleanup = setupBroadcast(store, { channel: 'echo', transport });

    receive({ type: 'update', tabId: 'other', payload: { pos: { x: 1 } } });

    expect(store.pos.current).toEqual({ x: 1 }); // applied…
    expect(posted).toHaveLength(0); // …but never sent back

    cleanup();
  });

  it('does not echo through a throttle timer (scheduled sends stay suppressed)', () => {
    const { transport, posted, receive } = recordingTransport();
    const store = { pos: createRefSignal({ x: 0 }) };
    const cleanup = setupBroadcast(store, {
      channel: 'echo-throttled',
      transport,
      throttle: 50,
    });

    receive({ type: 'update', tabId: 'other', payload: { pos: { x: 1 } } });
    // A flag around the apply alone would miss this: the throttle's trailing
    // edge fires long after the apply returned.
    jest.advanceTimersByTime(200);

    expect(posted).toHaveLength(0);

    cleanup();
  });

  it('local updates still broadcast normally after an applied snapshot', () => {
    const { transport, posted, receive } = recordingTransport();
    const store = { pos: createRefSignal({ x: 0 }) };
    const cleanup = setupBroadcast(store, { channel: 'echo-local', transport });

    receive({ type: 'update', tabId: 'other', payload: { pos: { x: 1 } } });
    expect(posted).toHaveLength(0);

    store.pos.update({ x: 2 }); // genuine local write — guard must be released
    expect(posted).toContainEqual(
      expect.objectContaining({ type: 'update', payload: { pos: { x: 2 } } }),
    );

    cleanup();
  });
});

// ─── devtools peers event ─────────────────────────────────────────────────────

describe('devtools broadcast:peers event', () => {
  it('includes heard peers with lastSeen in the peers payload', () => {
    const emit = jest.fn();
    // Only `emit` matters here; every other adapter method is a no-op.
    const adapter = new Proxy(
      {},
      { get: (_t, prop) => (prop === 'emit' ? emit : () => undefined) },
    ) as import('../refsignal').DevToolsAdapter;
    setDevToolsAdapter(adapter);

    try {
      const store = { score: createRefSignal(0) };
      const cleanup = setupBroadcast(store, {
        channel: 'peers-dt',
        mode: 'one-to-many',
      });

      // A peer announces itself — lands in tabsLastSeen, emitPeers fires.
      deliverFromOtherTab('peers-dt', {
        type: 'hello',
        tabId: 'peer-1',
        ts: Date.now(),
      });

      const peersEvents = emit.mock.calls
        .map(([e]: [{ kind: string; peers?: { id: string }[] }]) => e)
        .filter((e) => e.kind === 'broadcast:peers');
      expect(peersEvents.length).toBeGreaterThan(0);
      const last = peersEvents[peersEvents.length - 1];
      expect(last.peers).toContainEqual(
        expect.objectContaining({ id: 'peer-1' }),
      );

      // A bye from a tab we never heard of is harmless — the election tick
      // still emits peers, but the ghost never appears and peer-1 remains.
      deliverFromOtherTab('peers-dt', { type: 'bye', tabId: 'ghost' });
      const afterBye = emit.mock.calls
        .map(([e]: [{ kind: string; peers?: { id: string }[] }]) => e)
        .filter((e) => e.kind === 'broadcast:peers')
        .pop();
      expect(afterBye?.peers).not.toContainEqual(
        expect.objectContaining({ id: 'ghost' }),
      );
      expect(afterBye?.peers).toContainEqual(
        expect.objectContaining({ id: 'peer-1' }),
      );

      cleanup();
    } finally {
      setDevToolsAdapter(null);
    }
  });
});

// ─── edge cases — interceptor + broadcast ────────────────────────────────────

describe('edge cases — interceptor + broadcast', () => {
  it('interceptor CANCEL on a broadcast-received value leaves the tab out of sync', () => {
    // Documents the current behavior: broadcast-delivered values go through
    // `signal.update` which respects the interceptor. If the interceptor
    // returns CANCEL, the remote value is silently dropped and this tab's
    // state diverges from the sender's. Not a library bug — interceptors
    // are user-owned policy — but worth a regression test + docs call-out.
    const store = {
      score: createRefSignal(0, {
        // Reject negatives — simulates a validation interceptor
        interceptor: (value: number) =>
          value < 0 ? (CANCEL as unknown as number) : value,
      }),
    };

    setupBroadcast(store, { channel: 'interceptor-cancel' });

    // A peer broadcasts a value our interceptor rejects
    deliverFromOtherTab('interceptor-cancel', {
      type: 'update',
      tabId: 'other',
      payload: { score: -5 },
    });

    // Our interceptor cancelled the update — tab stays at 0 while sender had -5.
    expect(store.score.current).toBe(0);
  });

  it('interceptor transform applies to broadcast-received values (coerces on receipt)', () => {
    // A transforming interceptor runs on every incoming broadcast update,
    // including remote ones. This can intentionally normalize peer values
    // (e.g. clamp to a range) or accidentally cause divergence if only
    // some tabs have the interceptor. Documenting the behavior.
    const store = {
      score: createRefSignal(0, {
        interceptor: (value: number) => Math.max(0, Math.min(100, value)),
      }),
    };

    setupBroadcast(store, { channel: 'interceptor-clamp' });

    deliverFromOtherTab('interceptor-clamp', {
      type: 'update',
      tabId: 'other',
      payload: { score: 999 },
    });

    expect(store.score.current).toBe(100); // clamped on receipt, not stored raw
  });
});

// ─── edge cases — persist hydration racing any broadcast update ──────────────

describe('edge cases — persist hydration racing broadcast update', () => {
  it('broadcast update arriving before hydration wins — mixed-signal case', async () => {
    // Scenario: tab sets up persist (async get) and broadcast. Before persist
    // hydration resolves, a full-snapshot `update` arrives from a peer.
    // Signals touched by the broadcast update must NOT be overwritten by
    // the later-resolving hydration. Signals NOT in the broadcast payload
    // should still be hydrated from storage.
    const { setupPersist } = await import('../persist/persist');

    let resolveGet!: (val: string | null) => void;
    const deferredStorage = {
      get: () =>
        new Promise<string | null>((r) => {
          resolveGet = r;
        }),
      set: async () => {},
      remove: async () => {},
    };

    const store = {
      score: createRefSignal(0),
      level: createRefSignal(1),
    };

    const { cleanup: persistCleanup } = setupPersist(store, {
      key: 'race-mixed',
      storage: deferredStorage,
    });
    const broadcastCleanup = setupBroadcast(store, {
      channel: 'race-mixed-channel',
    });

    // Peer broadcasts a full snapshot — but only score is meaningful here
    // (we'll verify mixed behavior: score overridden, level hydrated).
    deliverFromOtherTab('race-mixed-channel', {
      type: 'update',
      tabId: 'peer',
      payload: { score: 77 },
    });

    expect(store.score.current).toBe(77);
    expect(store.level.current).toBe(1); // still default — not yet hydrated

    // Hydration resolves with stale score (5) and a fresh level (9)
    resolveGet(JSON.stringify({ v: 1, data: { score: 5, level: 9 } }));
    await act(async () => {});

    // score stays 77 (broadcast won — lastUpdated moved post-setup)
    // level becomes 9 (hydrated — never touched by broadcast)
    expect(store.score.current).toBe(77);
    expect(store.level.current).toBe(9);

    persistCleanup();
    broadcastCleanup();
  });

  it('multiple broadcast updates during pending hydration stay consistent', async () => {
    // Two back-to-back updates from a peer before persist hydrates —
    // the tab's final state should reflect the LAST broadcast, not be
    // partially overwritten by the stale persisted payload.
    const { setupPersist } = await import('../persist/persist');

    let resolveGet!: (val: string | null) => void;
    const deferredStorage = {
      get: () =>
        new Promise<string | null>((r) => {
          resolveGet = r;
        }),
      set: async () => {},
      remove: async () => {},
    };

    const store = { score: createRefSignal(0) };

    const { cleanup: persistCleanup } = setupPersist(store, {
      key: 'race-multi',
      storage: deferredStorage,
    });
    const broadcastCleanup = setupBroadcast(store, {
      channel: 'race-multi-channel',
    });

    deliverFromOtherTab('race-multi-channel', {
      type: 'update',
      tabId: 'peer',
      payload: { score: 42 },
    });
    deliverFromOtherTab('race-multi-channel', {
      type: 'update',
      tabId: 'peer',
      payload: { score: 100 },
    });

    expect(store.score.current).toBe(100);

    // Hydration arrives with stale data
    resolveGet(JSON.stringify({ v: 1, data: { score: 5 } }));
    await act(async () => {});

    // Latest broadcast wins — hydration skipped because counter moved
    expect(store.score.current).toBe(100);

    persistCleanup();
    broadcastCleanup();
  });
});

// ─── edge cases — persist + broadcast state-handoff race ─────────────────────

describe('edge cases — persist + broadcast state-handoff race', () => {
  it('persist hydration after state-handoff does not overwrite handoff state', async () => {
    // Scenario: tab B becomes broadcaster and receives a state-handoff (score=100)
    // from the yielding broadcaster. Tab B also has persist running whose hydration
    // resolves later with an older stored value (score=5).
    // Expected: the state-handoff value (100) should survive — hydration must not
    // silently overwrite in-memory state that arrived after setup.
    //
    // This test documents the CURRENT behavior. If it fails after a fix, update
    // the expectation to 100.

    let resolveGet!: (val: string | null) => void;
    const deferredStorage = {
      get: () =>
        new Promise<string | null>((r) => {
          resolveGet = r;
        }),
      set: async () => {},
      remove: async () => {},
    };

    // Build a store wrapped with persist (deferred hydration)
    const store = { score: createRefSignal(0) };
    const { setupPersist } = await import('../persist/persist');
    const { cleanup } = setupPersist(store, {
      key: 'race',
      storage: deferredStorage,
    });

    // Tab B starts as non-broadcaster in a one-to-many setup
    const broadcastCleanup = setupBroadcast(store, {
      channel: 'race-channel',
      mode: 'one-to-many',
      initialElectionDelay: 0,
    });

    // Deliver state-handoff from yielding broadcaster (score=100)
    // Tab B is broadcaster here (no other tabs seen yet), so it applies the handoff
    deliverFromOtherTab('race-channel', {
      type: 'state-handoff',
      tabId: '0000',
      payload: { score: 100 },
    });

    expect(store.score.current).toBe(100);

    // Now persist hydration resolves with older stored value (score=5).
    // Because score.lastUpdated moved (state-handoff called update()),
    // hydration detects the in-flight update and skips — handoff wins.
    resolveGet(JSON.stringify({ v: 1, data: { score: 5 } }));
    await act(async () => {});

    expect(store.score.current).toBe(100);

    cleanup();
    broadcastCleanup();
  });
});

// ─── gracePeriod — isStableBroadcaster + trailing emit ────────────────────────

describe('gracePeriod — isStableBroadcaster', () => {
  it('flips true after gracePeriod ms when leader with peers', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'grace-peer',
        mode: 'one-to-many',
        initialElectionDelay: 100,
        gracePeriod: 1000,
        heartbeatInterval: 2000,
      }),
    );

    // Add a higher-ID peer so we're not alone at election time.
    act(() => {
      deliverFromOtherTab('grace-peer', {
        type: 'hello',
        tabId: 'zzz-peer',
        ts: Date.now(),
      });
    });

    // Election fires.
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(result.current.isBroadcaster.current).toBe(true);
    expect(result.current.isStableBroadcaster.current).toBe(false);

    // Grace not yet elapsed.
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(result.current.isStableBroadcaster.current).toBe(false);

    // Grace fully elapsed.
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(result.current.isStableBroadcaster.current).toBe(true);
  });

  it('flips false synchronously on losing leadership', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'grace-lose',
        mode: 'one-to-many',
        initialElectionDelay: 100,
        gracePeriod: 1000,
        heartbeatInterval: 2000,
      }),
    );

    act(() => {
      deliverFromOtherTab('grace-lose', {
        type: 'hello',
        tabId: 'zzz-peer',
        ts: Date.now(),
      });
      jest.advanceTimersByTime(100);
    });

    // Wait out the grace, become stable.
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(result.current.isStableBroadcaster.current).toBe(true);

    // Lower-ID claim arrives, tab yields.
    act(() => {
      deliverFromOtherTab('grace-lose', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });

    expect(result.current.isBroadcaster.current).toBe(false);
    expect(result.current.isStableBroadcaster.current).toBe(false);
  });

  it('flips true synchronously when alone (no peers at election)', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'grace-alone',
        mode: 'one-to-many',
        initialElectionDelay: 0,
        gracePeriod: 5000,
        heartbeatInterval: 2000,
      }),
    );

    // Sole tab — election fires synchronously and grace is skipped.
    expect(result.current.isBroadcaster.current).toBe(true);
    expect(result.current.isStableBroadcaster.current).toBe(true);

    // Confirm: no pending timer would fire later.
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    expect(result.current.isStableBroadcaster.current).toBe(true);
  });

  it('without gracePeriod, behaves identically to isBroadcaster', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'no-grace',
        mode: 'one-to-many',
        initialElectionDelay: 100,
        heartbeatInterval: 2000,
      }),
    );

    act(() => {
      deliverFromOtherTab('no-grace', {
        type: 'hello',
        tabId: 'zzz-peer',
        ts: Date.now(),
      });
      jest.advanceTimersByTime(100);
    });

    // Both flip true together.
    expect(result.current.isBroadcaster.current).toBe(true);
    expect(result.current.isStableBroadcaster.current).toBe(true);

    // Both flip false together on yield.
    act(() => {
      deliverFromOtherTab('no-grace', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });
    expect(result.current.isBroadcaster.current).toBe(false);
    expect(result.current.isStableBroadcaster.current).toBe(false);
  });

  it('always true in many-to-many mode', () => {
    const store = { score: createRefSignal(0) };
    const { result } = renderHook(() =>
      useBroadcast(store, {
        channel: 'grace-m2m',
        gracePeriod: 5000, // even with grace set, no effect in many-to-many
      }),
    );

    expect(result.current.isBroadcaster.current).toBe(true);
    expect(result.current.isStableBroadcaster.current).toBe(true);
  });

  it('cancels pending stable timer on losing leadership', () => {
    const store = { score: createRefSignal(0) };
    const onStable = jest.fn();
    renderHook(() =>
      useBroadcast(store, {
        channel: 'grace-cancel',
        mode: 'one-to-many',
        initialElectionDelay: 100,
        gracePeriod: 1000,
        heartbeatInterval: 2000,
        onStableBroadcasterChange: onStable,
      }),
    );

    act(() => {
      deliverFromOtherTab('grace-cancel', {
        type: 'hello',
        tabId: 'zzz-peer',
        ts: Date.now(),
      });
      jest.advanceTimersByTime(100);
    });

    // Stable timer is pending (scheduled for T=1100); advance partway then yield.
    act(() => {
      jest.advanceTimersByTime(500);
      deliverFromOtherTab('grace-cancel', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });

    // Advance past the original gracePeriod expiry (T=1100) but stay below the
    // first heartbeat tick (T=2100) so the heartbeat doesn't re-elect us with
    // a fresh stable timer — that would be a different timer, not the cancel
    // we're verifying.
    act(() => {
      jest.advanceTimersByTime(1000); // T=1600
    });

    // We should have seen: stable(false) on yield, and never stable(true).
    expect(onStable).toHaveBeenCalledWith(false);
    expect(onStable).not.toHaveBeenCalledWith(true);
  });

  it('cancels pending stable timer on unmount', () => {
    const store = { score: createRefSignal(0) };
    const onStable = jest.fn();
    const { unmount } = renderHook(() =>
      useBroadcast(store, {
        channel: 'grace-unmount',
        mode: 'one-to-many',
        initialElectionDelay: 100,
        gracePeriod: 1000,
        heartbeatInterval: 2000,
        onStableBroadcasterChange: onStable,
      }),
    );

    act(() => {
      deliverFromOtherTab('grace-unmount', {
        type: 'hello',
        tabId: 'zzz-peer',
        ts: Date.now(),
      });
      jest.advanceTimersByTime(100);
    });

    // Unmount before grace elapses.
    act(() => {
      unmount();
      jest.advanceTimersByTime(5000);
    });

    expect(onStable).not.toHaveBeenCalledWith(true);
  });
});

describe('gracePeriod — trailing emit', () => {
  it('former leader can emit during gracePeriod window', () => {
    // Sole-tab setup so this tab is broadcaster from the start.
    const store = mountScoreBroadcaster({
      channel: 'grace-trail',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 2000,
      gracePeriod: 1000,
    });

    const received: unknown[] = [];
    const spy = new MockBC('grace-trail');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    // Lower-ID claim arrives — tab yields (sends state-handoff first).
    act(() => {
      deliverFromOtherTab('grace-trail', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });

    // We're now non-broadcaster but still within gracePeriod.
    // Update should still propagate as an 'update' message.
    store.score.update(42);

    expect(received).toHaveLength(1);
    expect((received[0] as any).payload.score).toBe(42);

    spy.close();
  });

  it('former leader cannot emit after gracePeriod window', () => {
    const store = mountScoreBroadcaster({
      channel: 'grace-trail-expired',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 2000,
      gracePeriod: 1000,
    });

    act(() => {
      deliverFromOtherTab('grace-trail-expired', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });

    // Advance past grace window.
    act(() => {
      jest.advanceTimersByTime(1100);
    });

    const received: unknown[] = [];
    const spy = new MockBC('grace-trail-expired');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    store.score.update(99);

    expect(received).toHaveLength(0);

    spy.close();
  });

  it('no trailing emit when gracePeriod is unset', () => {
    const store = mountScoreBroadcaster({
      channel: 'no-grace-trail',
      mode: 'one-to-many',
      initialElectionDelay: 0,
      heartbeatInterval: 2000,
      // gracePeriod intentionally omitted
    });

    act(() => {
      deliverFromOtherTab('no-grace-trail', {
        type: 'broadcaster-claim',
        tabId: '0000',
      });
    });

    const received: unknown[] = [];
    const spy = new MockBC('no-grace-trail');
    spy.onmessage = (e) => {
      if ((e.data as any)?.type === 'update') received.push(e.data);
    };

    // Update immediately after yield — no grace window, should be dropped.
    store.score.update(7);

    expect(received).toHaveLength(0);

    spy.close();
  });
});

describe('setupBroadcast — batch coalescing', () => {
  it('posts one complete snapshot per batch', () => {
    const post = jest.fn();
    const store = { a: createRefSignal(0), b: createRefSignal(0) };
    const cleanup = setupBroadcast(store, {
      channel: 'coalesce',
      transport: { post, listen: () => () => {} },
    });

    batch(() => {
      store.a.update(1);
      store.b.update(2);
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'update', payload: { a: 1, b: 2 } }),
    );

    store.a.update(3);
    store.b.update(4);
    expect(post).toHaveBeenCalledTimes(3);
    cleanup();
  });
});
