import {
  batch,
  getDevToolsAdapter,
  isRefSignal,
  RefSignal,
  setSignalPersistAdapter,
  SignalPersistInput,
  watch,
} from '../refsignal';
import type {
  PersistOptions,
  PersistSignalOptions,
  StorageConfig,
} from './types';
import type { StoreSnapshot } from '../store/useRefSignalStore';
import { resolveStorage } from './storage';
import { applyTimingOptions, type TimingOptions } from '../timing';
import { cancelJob, createJob, schedule, STORE } from '../scheduler';
import { isProd } from '../env';

// ─── Stored envelope ──────────────────────────────────────────────────────────

type Envelope = { v: number; data: unknown };

/** Structured backends bypass serialization, so a custom codec is dead config. */
function warnStructuredCodecIgnored(options: {
  serialize?: unknown;
  deserialize?: unknown;
}): void {
  if (isProd()) return;
  if (options.serialize !== undefined || options.deserialize !== undefined) {
    console.warn(
      '[refsignal] `serialize`/`deserialize` are ignored with a structured storage backend — ' +
        'values are stored via structured clone, not JSON. Remove the custom codec or drop `structured`.',
    );
  }
}

/**
 * Structural guard for deserialized payloads. Any storage value that does not
 * pass this check is treated as corrupt — protects against partial writes,
 * key collisions with other apps, and custom deserializers returning the
 * wrong shape.
 */
function isEnvelope(x: unknown): x is Envelope {
  return (
    typeof x === 'object' &&
    x !== null &&
    'v' in x &&
    typeof (x as { v: unknown }).v === 'number' &&
    'data' in x
  );
}

/**
 * Resolves the storage backend and the matching envelope codec — the one
 * place that knows structured backends bypass serialize/deserialize.
 * `decode` throws on anything that fails the envelope guard (corrupt data).
 */
function resolvePersistCodec(
  options: StorageConfig & {
    serialize?: (value: unknown) => string;
    deserialize?: (raw: string) => unknown;
    version?: number;
  },
) {
  const {
    serialize = JSON.stringify,
    deserialize = JSON.parse,
    version = 1,
  } = options;
  const storage = resolveStorage(options);
  const structured = storage.structured === true;
  if (structured) warnStructuredCodecIgnored(options);

  return {
    storage,
    decode: (raw: unknown): Envelope => {
      // Structured backends hand back the envelope object as-is.
      const envelope: unknown = structured ? raw : deserialize(raw as string);
      if (!isEnvelope(envelope)) throw new Error('corrupt');
      return envelope;
    },
    encode: (data: unknown): unknown => {
      const envelope: Envelope = { v: version, data };
      return structured ? envelope : serialize(envelope);
    },
  };
}

// ─── Signal-level setup ───────────────────────────────────────────────────────

function setupSignalPersist(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  signal: RefSignal<any>,
  options: PersistSignalOptions,
): () => void {
  const { key, filter, version = 1, migrate, onHydrated } = options;

  const { storage, decode, encode } = resolvePersistCodec(options);

  // ── Hydrate ────────────────────────────────────────────────────────────────

  // Snapshot the update counter before the async read so we can detect whether
  // the signal was updated (e.g. via broadcast state-handoff) while the read
  // was in flight. If it was, hydration is skipped — the newer in-memory state wins.
  const counterAtSetup = signal.lastUpdated;
  const hydrateStartedAt = performance.now();

  void storage.get(key).then((raw) => {
    if (raw !== null && signal.lastUpdated === counterAtSetup) {
      try {
        const envelope = decode(raw);
        if (migrate && envelope.v !== version) {
          const migrated = migrate(envelope.data, envelope.v);
          // null/undefined is the "discard storage, keep declared default" sentinel.
          if (migrated !== null && migrated !== undefined) {
            signal.update(migrated);
          }
        } else {
          signal.update(envelope.data);
        }
      } catch {
        // corrupt — ignore, keep default
      }
    }
    getDevToolsAdapter()?.emit({
      kind: 'persist:hydrate',
      key,
      scope: 'signal',
      durationMs: performance.now() - hydrateStartedAt,
      hadValue: raw !== null,
      t: Date.now(),
    });
    onHydrated?.();
  });

  // ── Save on update ─────────────────────────────────────────────────────────

  const save = () => {
    if (filter && !filter()) return;
    storage.set(key, encode(signal.current)).catch(() => {
      // write failed — silently skip
    });
    getDevToolsAdapter()?.emit({
      kind: 'persist:write',
      key,
      scope: 'signal',
      t: Date.now(),
    });
  };

  const wrapper = applyTimingOptions(save, options as TimingOptions);
  const stopWatching = watch(signal, wrapper.call);

  return () => {
    wrapper.cancel();
    stopWatching();
  };
}

// ─── Store-level setup ────────────────────────────────────────────────────────

export function setupPersist<TStore extends object>(
  store: TStore,
  options: PersistOptions<TStore>,
): {
  cleanup: () => void;
  flush: () => Promise<void>;
  clear: () => Promise<void>;
} {
  const {
    key,
    keys,
    filter,
    version = 1,
    migrate,
    onHydrated,
    onUnmount,
  } = options;

  const { storage, decode, encode } = resolvePersistCodec(options);

  const signalKeys = (
    keys ?? (Object.keys(store) as Array<keyof TStore>)
  ).filter((k) => isRefSignal(store[k]));

  // ── Hydrate ────────────────────────────────────────────────────────────────

  // Snapshot each signal's update counter before the async read. Hydration is
  // skipped per-signal if the counter moved while the read was in flight —
  // the newer in-memory state (e.g. from a broadcast state-handoff) wins.
  const countersAtSetup = new Map(
    signalKeys.map((k) => [k, (store[k] as RefSignal).lastUpdated]),
  );

  const hydrateStartedAt = performance.now();
  void storage.get(key).then((raw) => {
    if (raw !== null) {
      try {
        const envelope = decode(raw);
        if (typeof envelope.data !== 'object' || envelope.data === null) {
          throw new Error('corrupt');
        }
        let data: Record<string, unknown> | null | undefined =
          envelope.data as Record<string, unknown>;

        if (migrate && envelope.v !== version) {
          data = migrate(data, envelope.v);
        }

        // null/undefined from migrate is the "discard storage, keep declared
        // defaults" sentinel — skip the batch entirely so signals retain the
        // initial values from their factory.
        if (data) {
          // Batch the per-signal updates so subscribers observing the whole
          // store (notably broadcast) see the fully-hydrated snapshot when
          // they fire — not a stream of partial states that could be echoed
          // back into the tab and revert still-hydrating signals.
          batch(() => {
            for (const k of signalKeys) {
              const sk = k as string;
              if (
                sk in data &&
                (store[k] as RefSignal).lastUpdated === countersAtSetup.get(k)
              ) {
                (store[k] as RefSignal).update(data[sk]);
              }
            }
          });
        }
      } catch {
        // corrupt — ignore, keep defaults
      }
    }
    getDevToolsAdapter()?.emit({
      kind: 'persist:hydrate',
      key,
      scope: 'store',
      durationMs: performance.now() - hydrateStartedAt,
      hadValue: raw !== null,
      signalCount: signalKeys.length,
      t: Date.now(),
    });
    onHydrated?.(store);
  });

  // ── Save on any signal update ──────────────────────────────────────────────

  const buildSnapshot = (): Record<string, unknown> => {
    const snapshot: Record<string, unknown> = {};
    for (const k of signalKeys) {
      snapshot[k as string] = (store[k] as RefSignal).current;
    }
    return snapshot;
  };

  // Suppression flag used by `clear()` to short-circuit saves during the
  // reset pass, so the default values do not get written back to storage.
  let suppressed = false;

  // Bypasses filter and timing — always writes the current state immediately.
  // Returns the underlying storage promise so callers can await completion
  // and catch write failures. Fire-and-forget is still fine (unhandled
  // rejections from silent adapters stay silent to the caller).
  //
  // No `suppressed` guard here: `clear()`'s suppression is intended to prevent
  // reset-triggered `save()` calls from re-populating storage mid-clear;
  // manual `flush()` calls are user intent and should write as asked. If a
  // caller flushes mid-`await clear()`, the clear's final `storage.remove`
  // still lands after, leaving storage empty as expected.
  const doFlush = (): Promise<void> =>
    storage.set(key, encode(buildSnapshot()));

  const save = () => {
    if (suppressed) return;
    const snapshot = buildSnapshot();
    if (filter && !filter(snapshot as StoreSnapshot<TStore>)) return;
    storage.set(key, encode(snapshot)).catch(() => {
      // write failed — silently skip
    });
    getDevToolsAdapter()?.emit({
      kind: 'persist:write',
      key,
      scope: 'store',
      signalCount: signalKeys.length,
      t: Date.now(),
    });
  };

  const wrapper = applyTimingOptions(save, options as TimingOptions);
  const job = createJob(wrapper.call, STORE);
  const cleanups = signalKeys.map((k) =>
    watch(store[k] as RefSignal, () => {
      if (!suppressed) schedule(job);
    }),
  );

  const doClear = async (): Promise<void> => {
    // Preventing a re-save during clear requires three barriers — each handles
    // a different save path:
    //   1. `suppressed = true` stops synchronous saves (no-timing, throttle
    //      leading edge) from writing defaults as reset() fires.
    //   2. `wrapper.cancel()` BEFORE reset drops any previously-queued
    //      throttle/debounce timer.
    //   3. `wrapper.cancel()` AFTER reset drops any NEW timer that reset()
    //      itself queued (debounce always does; throttle does if still
    //      within the window).
    // The storage remove runs last so no write can race after it.
    suppressed = true;
    try {
      cancelJob(job);
      wrapper.cancel();
      for (const k of signalKeys) {
        (store[k] as RefSignal).reset();
      }
      wrapper.cancel();
    } finally {
      suppressed = false;
    }
    await storage.remove(key);
  };

  return {
    cleanup: () => {
      if (onUnmount) {
        onUnmount(buildSnapshot() as StoreSnapshot<TStore>, doFlush);
      }
      cancelJob(job);
      wrapper.cancel();
      cleanups.forEach((stop) => {
        stop();
      });
    },
    flush: doFlush,
    clear: doClear,
  };
}

// ─── Public API ────────────────────────────────────────────────────────────────

/**
 * Wraps a signal store factory to persist state to storage across page loads.
 *
 * @see [Decision Tree §9 — Persistence](https://github.com/jav974/react-refsignal/blob/main/docs/decision-tree.md#9-persistence)
 *
 * Returns a new factory — pass it to `createRefSignalContext` just like the original.
 * Subscriptions live for the app lifetime (factory-level singleton).
 * Use `usePersist` instead when the Provider mounts and unmounts during the session.
 *
 * Signals start with their default values and update asynchronously once
 * hydration from storage completes. Use `onHydrated` to react to that moment.
 *
 * Composes with `broadcast` — wrap one with the other:
 * @example
 * createRefSignalContext('Game',
 *   broadcast(
 *     persist(factory, { key: 'game' }),
 *     { channel: 'game' }
 *   )
 * )
 *
 * @example
 * persist(
 *   () => ({ level: createRefSignal(1), xp: createRefSignal(0) }),
 *   { key: 'game', version: 2, migrate: (stored) => ({ ...stored, xp: stored.xp ?? 0 }) }
 * )
 */
export function persist<TStore extends object>(
  factory: () => TStore,
  options: PersistOptions<TStore>,
): () => TStore {
  return () => {
    const store = factory();
    setupPersist(store, options);
    return store;
  };
}

// ─── Signal-level adapter ──────────────────────────────────────────────────────

function attachSignalPersistImpl(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  signal: RefSignal<any>,
  input: SignalPersistInput,
): () => void {
  const opts: PersistSignalOptions =
    typeof input === 'string' ? { key: input } : input;
  return setupSignalPersist(signal, opts);
}

// Self-register the adapter when this module is imported
setSignalPersistAdapter({ attach: attachSignalPersistImpl });
