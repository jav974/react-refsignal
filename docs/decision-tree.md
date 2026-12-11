# Decision Tree

← [Back to README](../README.md) · [API Reference](api.md) · [Concepts](concepts.md) · [Patterns](patterns.md) · [Pulse](pulse.md)

---

**Five core hooks**: `useRefSignal`, `useRefSignalEffect`, `useRefSignalRender`, `useRefSignalMemo`, and `usePulseRefSignal`. This tree exists so AI assistants and humans can answer *"which API fits here?"* deterministically — not because the surface is large. The eleven sections below cover every adjacent decision (creation options, derived values, persistence, broadcast, context, batching, periodic firing) so you never have to guess between two near-neighbors.

---

- [1. Signal Creation](#1-signal-creation)
- [2. Signal Updates](#2-signal-updates)
- [3. Reacting to Changes](#3-reacting-to-changes)
- [4. Rate Limiting](#4-rate-limiting)
- [5. Batching](#5-batching)
- [6. Derived Values](#6-derived-values)
- [7. Dynamic Signal Identity](#7-dynamic-signal-identity)
- [8. Context / Shared State](#8-context--shared-state)
- [9. Persistence](#9-persistence)
- [10. Cross-tab Broadcast](#10-cross-tab-broadcast)
- [11. Periodic Firing — Clocks, Loops, Heartbeats](#11-periodic-firing--clocks-loops-heartbeats)

---

## 1. Signal Creation

```mermaid
flowchart TD
    Q1{"Where are you creating the signal?"}
    Q1 -->|Inside a React component| A["useRefSignal(initialValue, options?)"]
    Q1 -->|"Module scope / context factory / outside React"| B["createRefSignal(initialValue, options?)"]

    A & B --> Q2{"Transform, validate, or cancel incoming values?"}
    Q2 -->|Yes| C["interceptor: (incoming, current) => value | CANCEL"]
    Q2 -->|No| Q3

    Q3{"Prevent updates for semantically equal objects?"}
    Q3 -->|Yes| D["equal: (a, b) => boolean"]
    Q3 -->|No| E[Done]
```

---

## 2. Signal Updates

> **Critical:** `useRefSignalRender` watches `lastUpdated`. Only `update()` and `notifyUpdate()` increment it. `notify()` alone never triggers a re-render.

```mermaid
flowchart TD
    Q1{"How are you setting the new value?"}

    Q1 -->|"signal.update(value) — preferred"| A["Runs interceptor → checks equal/=== → sets .current\n→ bumps lastUpdated → notifies all subscribers"]

    Q1 -->|"signal.current = value — direct mutation"| Q2{"Do subscribers need notification?"}
    Q2 -->|No| B[Done — no notification sent]
    Q2 -->|Yes| Q3{"Should components re-render?"}
    Q3 -->|"Yes — value drives JSX"| C["signal.notifyUpdate()\nBumps lastUpdated + notifies\nuseRefSignalRender WILL re-render"]
    Q3 -->|"No — side effects only"| D["signal.notify()\nNotifies subscribers only\nlastUpdated unchanged\nuseRefSignalRender will NOT re-render"]

    Q1 -->|Restore to initial value| E["signal.reset()\nCalls update(initialValue) — respects interceptor and equal"]
```

---

## 3. Reacting to Changes

> Use `watch(signal, listener, options?)` instead of `subscribe`/`unsubscribe` pairs when outside React — it returns a cleanup function and supports the same timing and filter options as hooks.
>
> For high-frequency imperative renderers (Pixi / Canvas / WebGL / Web Audio), see [Imperative renderers](imperative-renderers.md) — the canonical pattern is `useRefSignalEffect` + `{ frame: true }` mutating a `ref`-held handle.

```mermaid
flowchart TD
    Q1{"What should happen when the signal changes?"}

    Q1 -->|"JSX must reflect the value — trigger a re-render"| A["useRefSignalRender(deps, options?)"]
    Q1 -->|"Side effect: canvas, audio, logging, DOM mutation"| B["useRefSignalEffect(effect, deps, options?)"]
    Q1 -->|"Outside React — one signal, need its value"| C["watch(signal, listener, options?) → cleanup fn"]
    Q1 -->|"Outside React — multi-signal or dynamic tracking"| CS["watchSignals(deps, onFire, options?) → WatchHandle\nSame semantics as the React hooks, including trackSignals"]

    A --> Q2{"In a context hook — want plain values + setters?"}
    Q2 -->|Yes| D["renderOn + unwrap: true"]
    Q2 -->|No| E["Read signal.current in JSX"]

    B --> Q3{"Should the effect run on mount?"}
    Q3 -->|"Yes — default"| F[Normal usage]
    Q3 -->|"No — react to changes only"| G["skipMount: true"]

    B --> Q3b{"Driving an imperative renderer at frame rate?"}
    Q3b -->|"Yes — collapse multiple fires per frame"| Ga["Use { frame: true } — see Imperative renderers doc"]
    Q3b -->|No| F

    A & B & C & CS --> Q4{"Gate the callback conditionally?"}
    Q4 -->|Yes| H["filter: () => boolean"]
    Q4 -->|No| I["Rate limit? → Section 4"]
```

---

## 4. Rate Limiting

Applies to `watch()`, `useRefSignalEffect`, `useRefSignalRender`, context hooks, persist, and broadcast. **Options are mutually exclusive** — combining them is a TypeScript error.

```mermaid
flowchart TD
    Q1{"Do you need to limit how often the effect or render fires?"}
    Q1 -->|No| A[No timing options needed]
    Q1 -->|"At most once per N ms — leading + trailing edge"| B["throttle: N"]
    Q1 -->|"Only after N ms of silence"| C["debounce: N"]
    C --> Q2{"Guarantee a flush even if signal keeps firing?"}
    Q2 -->|Yes| D["Add maxWait: N"]
    Q2 -->|No| E[Done]
    Q1 -->|"Exactly N ms after the first fire of a burst"| G["delayed: N"]
    Q1 -->|"Sync to animation frame — collapse multiple fires per frame"| F["frame: true"]
```

> `delayed: N` reads **live state at run time** — it shifts *when* the callback looks, not *what* it sees. If you need the value *as it was* N ms ago (trails, ghosts, delayed playback), use [`useReplayRefSignal`](api.md#usereplayrefsignalt-source-ms-snapshot) instead — see [Patterns — Time-shifted signals](patterns.md#time-shifted-signals--usereplayrefsignal).

---

## 5. Batching

```mermaid
flowchart TD
    Q1{"Updating multiple signals and want a single notification burst?"}
    Q1 -->|No| A[No batch needed]
    Q1 -->|"Yes — all updates via signal.update()"| B["batch(fn)\nAuto-tracks .update() calls — recommended"]
    Q1 -->|"Yes — mutating .current directly or calling .notify() manually"| C["batch(fn, [sig1, sig2, ...])\nExplicit deps required"]
```

---

## 6. Derived Values

```mermaid
flowchart TD
    Q1{"Where do you need the derived value?"}

    Q1 -->|Inside a React component| A["useRefSignalMemo(factory, deps, options?)\nTied to component lifetime\nDeps can mix signals and non-signals (props, state)\nReturns ReadonlyRefSignal — no .dispose() (React owns cleanup)"]
    Q1 -->|"Outside React — module scope, context factory"| B["createComputedRefSignal(compute, deps)\nDeps accept RefSignal / ReadonlyRefSignal\nReturns ReadonlyRefSignal + .dispose() — you own cleanup"]

    A --> Q3{"Need to rate-limit, filter, or follow dynamic signals?"}
    Q3 -->|Rate-limit the recompute| E["Add throttle / debounce / frame — see Section 4"]
    Q3 -->|Skip recompute conditionally| F["options.filter: () => boolean"]
    Q3 -->|"Factor resolves through another signal's value"| G["options.trackSignals — see Section 7"]
    Q3 -->|No| H[Done]

    B --> Q2{"Created dynamically and discarded later?"}
    Q2 -->|Yes| C["Call .dispose() to unsubscribe from deps, release subscribers, allow GC"]
    Q2 -->|"No — app lifetime"| D[No cleanup needed]
```

> **Polymorphic props pattern** — when writing a component that should accept either a `RefSignal<T>` or a plain `T` for the same prop:
> ```ts
> const stable = useRefSignalMemo(
>   () => (isRefSignal(input) ? input.current : input),
>   [input],
> );
> ```
> Normalizes into a single downstream shape. See [Imperative renderers](imperative-renderers.md#polymorphic-refsignalt--t-props).

---

## 7. Dynamic Signal Identity

> When the signal you want to react to is resolved *through another signal's current value* — e.g., `nodes.current.get(id)` inside a `RefSignal<Map<id, RefSignal<V>>>`. The inner signal's *identity* can change at runtime (added, removed, replaced) and your subscription must follow.

```mermaid
flowchart TD
    Q1{"Is the target signal's identity stable at hook call time?"}
    Q1 -->|"Yes — from props, state, or a stable ref"| A["Normal deps array\nuseRefSignalEffect(fn, [sig])\nuseRefSignalMemo(fn, [sig])\nuseRefSignalRender([sig])"]
    Q1 -->|"No — resolved through another signal's current value"| Q2

    Q2{"What shape do you need?"}
    Q2 -->|"A stable signal I can pass downstream as a normal dep"| B["useRefSignalFollow(() => getter(), deps)\n→ ReadonlyRefSignal<T | undefined>\nShorthand for the single-signal case"]
    Q2 -->|"React to N dynamic signals in one effect or render"| C["options.trackSignals: () => signals[]\non useRefSignalEffect / useRefSignalMemo / useRefSignalRender\n(outside React: watchSignals with the same option)"]

    B & C --> D["Diff-subscribed on every static-dep fire.\nRef-equal + content-equal shortcuts skip the diff when the returned array is stable."]
```

> **Timing guarantees & the capture pitfall** — the resolver runs at subscription setup (tracked from mount) and, on a static-dep fire, the reconcile pass runs *before* the callback/re-render, so the subscription already follows the new identity when you're notified. That second guarantee only holds if the closure resolves the target **at call time** (read the driving signal's `.current` inside `trackSignals`); capturing pre-resolved signals from the enclosing render leaves the reconcile pass re-subscribing to the old ones. Full example in [api.md § WatchOptions](api.md#watchoptions).

---

## 8. Context / Shared State

```mermaid
flowchart TD
    Q1{"Scope of shared state?"}
    Q1 -->|"Global singleton — one instance for the whole app"| A["createRefSignalStore(factory, debugName?)\nReturns the store directly — no Provider\ndebugName groups members in devtools"]
    Q1 -->|"Per-subtree — isolated store per Provider mount"| Q2

    A --> B["useRefSignalStore(store, options?)\nConnect to a component with opt-in re-renders"]

    Q2{"Do you need custom logic in the Provider body?\n(typed props, useEffect, external subscriptions)"}
    Q2 -->|No| C["createRefSignalContext(name, factory)\nGenerates Provider + hook automatically"]
    Q2 -->|Yes| D["createRefSignalContextHook(name)\nReturns [Context, hook] — write your own Provider"]

    B & C & D --> Q3{"Should consumers re-render on signal changes?"}
    Q3 -->|"Never — read .current imperatively"| E["No renderOn"]
    Q3 -->|Specific signals| F["renderOn: ['key1', 'key2']"]
    Q3 -->|All signals| G["renderOn: ALL"]

    F & G --> Q4{"Want plain values + auto-generated setters instead of signal refs?"}
    Q4 -->|Yes| H["unwrap: true\nrequires renderOn — type error without it\n(plain JS: dev-mode warning, JSX never refreshes)"]
    Q4 -->|No| I["Read signal.current in JSX"]
```

---

## 9. Persistence

> Activation: add `import 'react-refsignal/persist'` to your entry point. Safe to import in SSR environments.

**Pick the pipe before the backend.** Persist and broadcast are both pluggable (custom `PersistStorage`, custom `Transport`) and either could technically speak to a server — the separator is the conversation shape, not the wire. Litmus test: **can data arrive without you asking?**

| The data… | Pipe |
|---|---|
| loads once at setup, is saved on your writes — nothing arrives unbidden | **persist** (state ↔ storage; carries `version`/`migrate` because storage outlives your code) |
| arrives live from peers — other tabs, a worker, a relay | **broadcast** (state ↔ peers, present-tense only; see [§10](#10-cross-tab-broadcast)) |
| is the *server's* data — cached, refetched, subscribed | a query layer (e.g. react-refsignal-query), not either of these |

If you're writing a `PersistStorage` and thinking "…and the server could push updates back through it," that's the tell you want broadcast: a storage adapter's `get` runs once at hydration, and you'd be rebuilding broadcast's echo suppression and apply-batching by hand. The two compose on one store — persist for reload-survival, broadcast for liveness — and the hydration/state-handoff race is already handled.

```mermaid
flowchart TD
    Q1{"What scope?"}

    Q1 -->|Single signal| A["persist option in createRefSignal / useRefSignal\npersist: { key: 'myKey' }"]
    Q1 -->|Entire store| Q2{"Provider lifecycle?"}

    Q2 -->|"Factory — lives for app lifetime"| B["persist(factory, options) wrapper\npersist(() => ({ ... }), { key: 'x' })"]
    Q2 -->|Provider mounts and unmounts| C["usePersist(store, options)\nReturns { isHydrated, flush, clear }\nflush / clear are async (Promise<void>)"]

    A & B & C --> Q3{"Which storage backend?"}
    Q3 -->|Default| D["localStorage"]
    Q3 -->|Tab session only| E["storage: 'session'"]
    Q3 -->|"Large data / beyond localStorage limits"| F["storage: 'indexeddb'\nOptions: dbName, dbVersion, storeName"]
    Q3 -->|"Binary / rich values (Blob, ArrayBuffer, Date, Map, Set)"| Fs["storage: 'indexeddb', structured: true\nNative structured clone — no base64/JSON\nOpt-in, not backward-compatible with an existing key"]
    Q3 -->|Custom backend| G["Implement PersistStorage\n{ get, set, remove } returning Promise"]

    A & B & C --> Q4{"Data shape may change across releases?"}
    Q4 -->|Yes| H["version: N\nmigrate: (storedData, storedVersion) => newData\nReturn null/undefined to discard storage and keep declared defaults"]
    Q4 -->|No| Q5

    Q5{"High-frequency updates? Want to coalesce storage writes?"}
    Q5 -->|No| Qf
    Q5 -->|"At most once per N ms"| J["throttle: N"]
    Q5 -->|"After N ms of quiet"| K["debounce: N\n+ optional maxWait: N"]
    Q5 -->|"One write per animation frame"| L["frame: true"]

    J & K & L --> Qf
    Qf{"Skip writes conditionally?\n(e.g., not logged in, paused, offline)"}
    Qf -->|Yes| Fi["filter: (snapshot) => boolean\nStore-level receives the snapshot\nOnly gates outgoing writes — hydration always runs"]
    Qf -->|No| Q6

    Q6{"Need to guarantee write on unmount\n(pending timer would be cancelled)?"}
    Q6 -->|No| I[Done]
    Q6 -->|Yes| M["usePersist onUnmount: (snapshot, flush) => flush()\nflush is Promise<void> but React cleanup is sync — fire-and-forget is fine"]
    M --> I
```

### Clearing persisted data

```mermaid
flowchart TD
    QC{"Need to wipe the stored value\n(logout, reset, recovery)?"}
    QC -->|"You have a usePersist controller"| CA["controller.clear(): Promise<void>\nCancels pending timers, resets signals to defaults,\nremoves storage key — race-free"]
    QC -->|"Signal-level persist or just want to remove by key"| CB["clearPersistedStorage(key, storage?)\nOnly removes storage — does NOT reset in-memory signals,\nand may race with an active persist's queued timer.\nDefaults to localStorage; accepts 'session', 'indexeddb', or a custom adapter."]
```

---

## 10. Cross-tab Broadcast

> Activation: add `import 'react-refsignal/broadcast'` to your entry point. Safe to import in SSR environments.
>
> Not limited to tabs: the `transport` option swaps the wire, syncing signals with a Web Worker or an iframe instead. See [Custom transports](broadcast.md#custom-transports).
>
> Unsure whether you want broadcast, persist, or a query layer? See [Pick the pipe](#9-persistence) at the top of §9.

```mermaid
flowchart TD
    Q1{"What scope?"}

    Q1 -->|Single signal| A["broadcast option in createRefSignal / useRefSignal\nbroadcast: 'channel-name'"]
    Q1 -->|Entire store| Q2{"Provider lifecycle?"}

    Q2 -->|"Factory — lives for app lifetime"| B["broadcast(factory, options) wrapper"]
    Q2 -->|Provider mounts and unmounts| C["useBroadcast(store, options)\nReturns { isBroadcaster, isStableBroadcaster }\n(both ReadonlyRefSignal<boolean>)"]

    A & B & C --> Q3{"How should tabs coordinate?"}
    Q3 -->|"All tabs send and receive equally — default"| D["mode: 'many-to-many'"]
    Q3 -->|"One elected tab sends, others receive only"| E["mode: 'one-to-many'"]

    E --> Q4{"Need to react when this tab is elected broadcaster?"}
    Q4 -->|"In JSX — read it like any signal"| F1["Use useBroadcast's isBroadcaster signal\n(subscribe with useRefSignalRender to re-render)"]
    Q4 -->|"Imperative callback on transition"| F2["onBroadcasterChange: (isBroadcaster) => void"]
    Q4 -->|No| G[Done]

    F1 & F2 --> Q5{"Compose with persist so only the broadcaster writes?"}
    Q5 -->|Yes| P["usePersist(store, { key, filter: () => isBroadcaster.current })\nAvoids N tabs competing to write the same value"]
    Q5 -->|No| G

    B --> H["Compose with persist:\nbroadcast(persist(factory, persistOpts), broadcastOpts)"]
```

---

## 11. Periodic Firing — Clocks, Loops, Heartbeats

> Pulse signals are self-firing. `.current` is `performance.now()` at the last tick. Lazy: the timer only runs while at least one subscriber is attached. See [Pulse](pulse.md) for narrative and recipes.

```mermaid
flowchart TD
    Q1{"Do you need a signal that fires itself on a schedule?"}
    Q1 -->|No| Done0["You probably want plain createRefSignal / useRefSignal"]
    Q1 -->|Yes| Q2{"Where are you creating it?"}

    Q2 -->|"Inside a React component"| A["usePulseRefSignal(rate)"]
    Q2 -->|"Module scope / context factory / outside React"| B["createPulseRefSignal(rate)\n→ remember to call .dispose() if you own the lifetime"]

    A & B --> Q3{"What cadence?"}
    Q3 -->|"Every frame at the display's native rate (game loops, FPS counters, smooth animation)"| R["'raf' — RAF driver, no throttle"]
    Q3 -->|"Throttled to N fps (power-saving, retro framelock, capped animation)"| F["'60fps' / '30fps' — RAF driver, throttled"]
    Q3 -->|"Time-based, must keep firing on hidden tabs (clocks, polling, heartbeats)"| M["'1000ms' or 1000 — setInterval driver"]

    R & F & M --> Q4{"Multiple components need the same tick stream?"}
    Q4 -->|"No — single consumer"| Done1[Done]
    Q4 -->|"Yes — share one timer across many components"| P["Provide via context:\nN consumers, one timer, perfect sync.\nSee pulse.md → Shared tick via provider."]

    P --> Done1

    Done1 --> Q5{"Do you also want to persist or broadcast something on this cadence?"}
    Q5 -->|No| End[Done]
    Q5 -->|"Yes — autosave, cross-tab tick, etc."| W["Two signals, composed at the consumer:\n- a non-pulse signal carries the data and has persist/broadcast\n- the pulse signal drives a subscriber that reads/writes the data signal\n\nDO NOT put a PulseRefSignal inside a persist()- or broadcast()-wrapped store —\nthe value is performance.now() and is meaningless to serialize / send across tabs."]
    W --> End
```

