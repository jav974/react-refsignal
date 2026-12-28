/**
 * @jest-environment jsdom
 */

import {
  applyTimingOptions,
  createDebounce,
  createRAF,
  createThrottle,
} from './timing';
import { setupRafMock } from './test-utils/raf';

describe('createThrottle', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('calls fn immediately on first invocation (leading)', () => {
    const fn = jest.fn();
    const { call } = createThrottle(fn, 100);

    call();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('suppresses calls within the window and fires trailing', () => {
    const fn = jest.fn();
    const { call } = createThrottle(fn, 100);

    call(); // leading
    call(); // within window — suppressed, trailing queued
    call(); // within window — suppressed, trailing timer replaced
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2); // trailing fires
  });

  it('cancels a pending trailing timer when a new leading call arrives', () => {
    // To hit this branch we need: elapsed >= ms AND timer !== null simultaneously.
    // Advancing fake timers fires the trailing callback before the next call, setting
    // timer=null. Mock Date.now so we can control elapsed without advancing timers.
    const fn = jest.fn();
    const { call } = createThrottle(fn, 100);

    // lastCall starts at 0; Date.now must return >= ms for the first call to be leading
    let now = 1000;
    const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    now = 1000;
    call(); // elapsed=1000-0=1000 >= 100 → leading, lastCall=1000
    expect(fn).toHaveBeenCalledTimes(1);

    now = 1050;
    call(); // elapsed=50 < 100 → trailing queued (timer !== null)
    expect(fn).toHaveBeenCalledTimes(1);

    now = 1200;
    call(); // elapsed=200 >= 100 → leading, timer still pending → lines 28-29 hit
    expect(fn).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(500); // no extra trailing fires
    expect(fn).toHaveBeenCalledTimes(2);

    dateSpy.mockRestore();
  });

  it('cancel() clears a pending trailing timer', () => {
    const fn = jest.fn();
    const { call, cancel } = createThrottle(fn, 100);

    call(); // leading
    call(); // trailing queued
    cancel();

    jest.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1); // only the leading call, trailing was canceled
  });

  it('cancel() is a no-op when no timer is pending', () => {
    const fn = jest.fn();
    const { cancel } = createThrottle(fn, 100);

    expect(() => {
      cancel();
    }).not.toThrow();
  });
});

describe('createDebounce', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('fires after the quiet period', () => {
    const fn = jest.fn();
    const { call } = createDebounce(fn, 100);

    call();
    call();
    call();
    expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('resets the timer on each call', () => {
    const fn = jest.fn();
    const { call } = createDebounce(fn, 100);

    call();
    jest.advanceTimersByTime(50);
    call(); // reset
    jest.advanceTimersByTime(50);
    expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(50);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('maxWait: flushes even if calls keep arriving', () => {
    const fn = jest.fn();
    const { call } = createDebounce(fn, 100, 250);

    for (let i = 0; i < 5; i++) {
      call();
      jest.advanceTimersByTime(50);
    }

    expect(fn).toHaveBeenCalledTimes(1); // maxWait fired at 250ms
  });

  it('cancel() clears both debounce and maxWait timers', () => {
    const fn = jest.fn();
    const { call, cancel } = createDebounce(fn, 100, 250);

    call(); // starts both timers
    cancel();

    jest.advanceTimersByTime(500);
    expect(fn).not.toHaveBeenCalled(); // both timers were canceled
  });

  it('cancel() is a no-op when no timers are pending', () => {
    const fn = jest.fn();
    const { cancel } = createDebounce(fn, 100, 250);

    expect(() => {
      cancel();
    }).not.toThrow();
  });
});

describe('createRAF', () => {
  let raf: ReturnType<typeof setupRafMock>;

  beforeEach(() => {
    raf = setupRafMock();
  });

  afterEach(() => {
    raf.restore();
  });

  it('schedules fn on the next animation frame', () => {
    const fn = jest.fn();
    const { call } = createRAF(fn);

    call();
    expect(fn).not.toHaveBeenCalled();

    raf.fire();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('multiple calls within one frame collapse into one', () => {
    const fn = jest.fn();
    const { call } = createRAF(fn);

    call();
    call();
    call();

    raf.fire();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('cancel() calls cancelAnimationFrame with the pending frame id', () => {
    const fn = jest.fn();
    const { call, cancel } = createRAF(fn);

    call();
    cancel();

    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
    expect(fn).not.toHaveBeenCalled();
  });

  it('cancel() is a no-op when no frame is pending', () => {
    const fn = jest.fn();
    const { cancel } = createRAF(fn);

    expect(() => {
      cancel();
    }).not.toThrow();
    expect(cancelAnimationFrame).not.toHaveBeenCalled();
  });

  it('allows scheduling again after a frame fires', () => {
    const fn = jest.fn();
    const { call } = createRAF(fn);

    call();
    raf.fire();
    expect(fn).toHaveBeenCalledTimes(1);

    call();
    raf.fire();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('applyTimingOptions', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('passthrough: calls fn synchronously when no timing option is set', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, {});
    wrapper.call();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('passthrough: cancel() is a no-op', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, {});
    expect(() => {
      wrapper.cancel();
    }).not.toThrow();
    wrapper.call();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('throttle: returns a throttle wrapper', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { throttle: 100 });
    wrapper.call(); // leading
    wrapper.call(); // trailing queued
    expect(fn).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('debounce: returns a debounce wrapper', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { debounce: 100 });
    wrapper.call();
    wrapper.call();
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('debounce + maxWait: forwards maxWait', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { debounce: 100, maxWait: 150 });
    wrapper.call();
    jest.advanceTimersByTime(80);
    wrapper.call();
    jest.advanceTimersByTime(80); // 160ms total — maxWait hit
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('delayed: is mutually exclusive with the other timing strategies (type-level)', () => {
    const fn = jest.fn();
    // @ts-expect-error — delayed cannot combine with frame
    applyTimingOptions(fn, { delayed: 100, frame: true });
    // @ts-expect-error — delayed cannot combine with throttle
    applyTimingOptions(fn, { delayed: 100, throttle: 50 });
    // @ts-expect-error — delayed cannot combine with debounce
    applyTimingOptions(fn, { delayed: 100, debounce: 50 });
    // @ts-expect-error — maxWait requires debounce, not delayed
    applyTimingOptions(fn, { delayed: 100, maxWait: 500 });
  });

  it('delayed: fires once exactly N ms after the first call of a burst', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { delayed: 100 });

    wrapper.call();
    jest.advanceTimersByTime(50);
    wrapper.call(); // burst continues — debounce timer resets, maxWait holds
    jest.advanceTimersByTime(40);
    wrapper.call();
    expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(10); // 100ms after the FIRST call
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('delayed: a call after the flush opens a new window', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { delayed: 100 });

    wrapper.call();
    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);

    wrapper.call();
    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('delayed: cancel() clears the pending run', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { delayed: 100 });

    wrapper.call();
    wrapper.cancel();
    jest.advanceTimersByTime(500);
    expect(fn).not.toHaveBeenCalled();
  });

  it('frame: returns a rAF wrapper', () => {
    jest.useRealTimers();
    const raf = setupRafMock();
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { frame: true });
    wrapper.call();
    expect(fn).not.toHaveBeenCalled();
    raf.fire();
    expect(fn).toHaveBeenCalledTimes(1);
    raf.restore();
  });

  it('rAF (legacy alias): returns a rAF wrapper', () => {
    jest.useRealTimers();
    const raf = setupRafMock();
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { rAF: true });
    wrapper.call();
    expect(fn).not.toHaveBeenCalled();
    raf.fire();
    expect(fn).toHaveBeenCalledTimes(1);
    raf.restore();
  });

  it('cancel() delegates to the underlying wrapper', () => {
    const fn = jest.fn();
    const wrapper = applyTimingOptions(fn, { debounce: 100 });
    wrapper.call();
    wrapper.cancel();
    jest.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('timer reuse', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ['throttle', { throttle: 100 }, 2],
    ['delayed', { delayed: 100 }, 1],
  ] as const)(
    '%s arms a single timer per burst and keeps its deadline',
    (_name, options, runs) => {
      const fn = jest.fn();
      const wrapper = applyTimingOptions(fn, options);
      const arm = jest.spyOn(globalThis, 'setTimeout');

      for (let i = 0; i < 9; i++) {
        wrapper.call();
        jest.advanceTimersByTime(10);
      }
      expect(arm).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(9);
      expect(fn).toHaveBeenCalledTimes(runs - 1);
      jest.advanceTimersByTime(1);
      expect(fn).toHaveBeenCalledTimes(runs);
    },
  );
});
