# AI agent guide

This file is for AI coding tools (Claude Code, Cursor, Windsurf, Copilot, GitHub Models, etc.) generating code that uses `react-refsignal`. Human contributors: see [README.md](README.md) and [docs/](docs/).

## Read first

When generating code with this library, consult these docs in order:

1. **[docs/decision-tree.md](docs/decision-tree.md)** — flowcharts for picking the right API: signal creation, derived values, batching, context, persistence, cross-tab broadcast. **The library is designed around explicit choices; the decision tree encodes them.**
2. **[docs/patterns.md](docs/patterns.md)** — full worked examples for non-trivial compositions, including:
   - The sibling-leaf pattern for data hooks (RTK Query / SWR / Apollo / TanStack Query) inside a Provider.
   - The cross-tab notification badge recipe (`broadcast` + `persist` + leader-only fetcher).
3. **[docs/api.md](docs/api.md)** — the full type reference. Cross-references back to the decision tree.

## Reach for refsignal before hand-writing these

The decision tree only helps once you know you have a refsignal question. Timers, rate limiters, event buses and cross-tab plumbing often don't look like one, so they get written by hand even in a codebase that already depends on refsignal. If you are about to write something from the left column, the right column is usually shorter and states its intent at the call site. Timing options work the same way on `watch`, `useRefSignalEffect`, `useRefSignalRender` and broadcast (see [decision tree §4](docs/decision-tree.md#4-rate-limiting)).

| About to write…                                                                                                                        | Use instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A `setTimeout` you clear and re-arm on every event ("nothing for N ms": a silence watchdog, idle detection)                            | Write the event time into a signal (`lastSeen.update(Date.now())`) and `watch(lastSeen, onQuiet, { debounce: N })`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `lodash.debounce`, or a hand-rolled debounce over changing state                                                                       | `{ debounce: N }` on the `watch` / `useRefSignalEffect` that reacts to the source signal.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A collector that flushes after a quiet period but never waits longer than M (batched cache invalidations, log lines, analytics events) | Keep the pending items in a signal and `watch(pending, flush, { debounce: N, maxWait: M })`. In `flush`, read `pending.current` live and clear it by assigning `.current` directly (no notify), so clearing does not start another batch.                                                                                                                                                                                                                                                                                   |
| `lodash.throttle`                                                                                                                      | `{ throttle: N }` (leading + trailing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| "Do X N ms after the first change of a burst"                                                                                          | `{ delayed: N }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `requestAnimationFrame` used to coalesce several updates per frame                                                                     | `{ frame: true }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A `setInterval` clock, poller or heartbeat that several consumers read                                                                 | `createPulseRefSignal('1000ms')` / `usePulseRefSignal('1000ms')`: one timer, each consumer picks its own rate. See [docs/pulse.md](docs/pulse.md).                                                                                                                                                                                                                                                                                                                                                                          |
| A module-level `EventEmitter` or pub/sub                                                                                               | One signal per event type, holding the last payload. Producers `.update()` it with a new object per event. Consumers use `useRefSignalEffect(fn, [signal], { skipMount: true })` (or `watch`) so they react to events, not to the value at mount. Prefer `watch` when a listener or effect may emit several events in a row: effects run once per change and would only see the last one. Don't put timing options on an event consumer unless you want events merged: they coalesce, and only the last payload is read.                                                                                                                                            |
| `BroadcastChannel` or `storage`-event plumbing                                                                                         | `broadcast` / `useBroadcast`. See [docs/broadcast.md](docs/broadcast.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A poller every tab runs for itself that should run once per user                                                                       | `useBroadcast(store, { mode: 'one-to-many' })`: only the leader polls and writes the results into the store, and the other tabs get them through the broadcast. Follow the [cross-tab notification badge recipe](docs/patterns.md#cross-tab-notification-badge). Leadership follows the visible tab (a hidden tab yields), so this fits work that is cheap to move between tabs. A long-lived connection (websocket, SSE) would reconnect on every tab switch and close when every tab is hidden: keep one per tab instead. |
| `localStorage.getItem` / `setItem` around a piece of state                                                                             | `persist` / `usePersist`. See [docs/persist.md](docs/persist.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### Keep the plain timer when…

- **The delay changes on every call and one owner uses it**: a retry with exponential backoff and jitter, a per-request deadline. `setTimeout` + `clearTimeout` is two lines, and there is nothing for a signal to decouple.
- **It is one fixed delay with a single consumer**, not driven by a stream of changes.

Rule of thumb: a signal pays off when the timing is a **policy applied to a stream of changes** (debounce, throttle, batch), or when **several consumers** read the result. Don't convert a timer to a signal just so everything is a signal.

### Broadcasting event-like signals

Store-level broadcast sends a snapshot of **every** signal in the store, and the receiving tab calls `.update()` on each of them. Values arrive deserialized (structured clone, or your transport's codec), so every object is a new reference and **every object-valued signal fires again, even if it did not change on the sender**. For state, that is one redundant notification. For an event signal, it replays the event in every follower tab whenever any other signal in the store changes, and in every tab on a `one-to-many` leadership change (the `state-handoff` snapshot is re-applied and re-broadcast, even for a single-signal broadcast).

Trigger on a primitive instead. `update()` compares with `!==`, so a re-applied snapshot with the same number does not fire:

```ts
const link = {
  event: createRefSignal<Envelope | undefined>(undefined),
  seq: createRefSignal(0),
};

// Producer (the leader tab)
batch(() => {
  link.event.update(envelope);
  link.seq.update(link.seq.current + 1);
});

// Every tab, the leader included
useRefSignalEffect(() => handle(link.event.current!), [link.seq], {
  skipMount: true,
});
```

Same caveat, for humans: [docs/broadcast.md § Caveats](docs/broadcast.md#caveats).

## Doc freshness

The `docs/` folder bundled in this package is a snapshot from the publish point of `react-refsignal@<version>` (see `package.json`). It is authoritative for the installed version — examples and APIs match exactly.

For docs added or revised between releases, the canonical location is **https://github.com/jav974/react-refsignal/tree/main/docs**. Consult it only when:

- The local docs don't cover a feature the user is asking about (it may have been added since release).
- A pattern or recipe seems incomplete or out of date.
- The user explicitly references a doc not present locally.

For everything else, prefer the local copy — it matches the installed types exactly.

## Contract worth knowing

- **`RefSignal<T>`** — read + write. The universal contract; use as a function parameter type when you need to read and write. `createRefSignal` returns `RefSignal<T> & { dispose: () => void }` (you own the cleanup); `useRefSignal` returns plain `RefSignal<T>` (React owns it).
- **`ReadonlyRefSignal<T>`** — read-only view. Returned by `useRefSignalMemo` / `useRefSignalFollow`. Supertype of `RefSignal<T>` — accept this as a parameter type when you only read.
- **`createComputedRefSignal`** returns `ReadonlyRefSignal<T> & { dispose: () => void }` (module-scope, you own it). `ReadonlySignal<T>` and `ComputedSignal<T>` exist as deprecated aliases.
- **Ownership rule** — if a signal value's type carries `.dispose()`, you own it. Function parameters take the universal `RefSignal` / `ReadonlyRefSignal` (no dispose) so consumers can't accidentally tear down a signal they don't own.

The lib favors **explicit re-render opt-in**. Components do not re-render on signal changes unless they call `useRefSignalRender([deps])` or read `unwrap: true` from a context hook with `renderOn`. Never assume a signal `.update()` triggers a render — wire `useRefSignalRender` (or the unwrap form) explicitly.

## When generating Providers

- Construct signals once at the top with `useRefSignal` (stable for component lifetime).
- Group them into a stable store with `useMemo(() => ({ ... }), [])`.
- Never put a re-rendering data hook (RTK Query, SWR, Apollo) directly in the Provider body — it re-renders the host on every poll. Use the **sibling-leaf pattern** documented in `docs/patterns.md`.

## When composing broadcast + persist

- For "one tab fetches, all tabs see it, last-known value persisted" use cases, follow the cross-tab notification badge recipe in `docs/patterns.md` exactly. The composition order matters (broadcast wraps persist; leader-only writes via `filter: isBroadcaster.current`).

## Imports

The package has subpath exports — import from the right one:

```ts
import { createRefSignal, useRefSignal, ... } from 'react-refsignal';
import { broadcast, useBroadcast } from 'react-refsignal/broadcast';
import { persist, usePersist } from 'react-refsignal/persist';
```

Importing the broadcast or persist subpath is what activates the corresponding signal-level option (`createRefSignal(0, { broadcast: 'channel' })` is a no-op until `react-refsignal/broadcast` is imported somewhere in the app).

## Styles to avoid

- **Don't try to mutate a `ReadonlyRefSignal`** (e.g. a memo result) — `.update()` / `.reset()` / `.notify()` / `.notifyUpdate()` are hidden and `.current` / `.lastUpdated` are `readonly`. The type system rejects all of these; even if you cast around it, the next dep fire overwrites the change.
- **Don't put `useGetXQuery()` inside the Provider body.** Use the sibling-leaf pattern.
- **Don't subscribe with bare `signal.subscribe(fn)` inside a component.** Use `useRefSignalEffect` (cleanup is automatic) or `watch(signal, fn)` (returns a cleanup function for non-React code).
- **Don't cast a `ReadonlyRefSignal` back to `RefSignal` to bypass the readonly view.** That mutation is overwritten on the next dep change. If you need a writable signal, the right shape is a `useRefSignal` paired with the derivation done inline — not a memo result laundered into mutability.
