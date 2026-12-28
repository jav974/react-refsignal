# react-refsignal

[![CI](https://github.com/jav974/react-refsignal/actions/workflows/ci.yml/badge.svg)](https://github.com/jav974/react-refsignal/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/jav974/react-refsignal/graph/badge.svg?token=32TYI353M2)](https://codecov.io/gh/jav974/react-refsignal)
![React >=18.0.0](https://img.shields.io/badge/react-%3E%3D18.0.0-blue)
[![npm version](https://img.shields.io/npm/v/react-refsignal.svg)](https://www.npmjs.com/package/react-refsignal)
[![npm downloads](https://img.shields.io/npm/dt/react-refsignal.svg)](https://www.npmjs.com/package/react-refsignal)
[![bundlephobia](https://badgen.net/bundlephobia/minzip/react-refsignal)](https://bundlephobia.com/result?p=react-refsignal)
[![MIT License](https://img.shields.io/github/license/jav974/react-refsignal.svg)](LICENSE)

**Signals for React where rendering is an intention, not a default.**

A signal is a ref you can subscribe to: read and write `.current` anywhere, and each consumer decides what an update does. Run an effect, redraw a canvas, or re-render the component, at the rate it chooses.

Made for interfaces that change faster than React should render, such as node editors, canvases, drag interactions and simulations. The same stores serve the ordinary parts of the app around them.

**[Live demo](https://stackblitz.com/edit/vitejs-vite-jurlgxkf?file=index.html)**: a draggable node graph with no React re-renders.

## Installation

```sh
npm install react-refsignal
```

Requires React 18 or later.

## Quick start

Create a store and its Provider:

```tsx
import { createRefSignal, createRefSignalContext } from 'react-refsignal';

const { EditorProvider, useEditorContext } = createRefSignalContext(
  'Editor',
  () => ({
    zoom: createRefSignal(1),
    pointer: createRefSignal({ x: 0, y: 0 }),
  }),
);
```

Components name the signals they render on. With `unwrap`, they get plain values and setters:

```tsx
function ZoomButton() {
  const { zoom, setZoom } = useEditorContext({
    renderOn: ['zoom'],
    unwrap: true,
  });

  return <button onClick={() => setZoom(zoom * 2)}>{zoom * 100}%</button>;
}
```

`ZoomButton` renders when `zoom` changes, and never when `pointer` does. The Provider itself does not re-render its consumers: the store it holds keeps the same identity.

For high-frequency updates, take the signals themselves and work imperatively:

```tsx
import { useRef } from 'react';
import { useRefSignalEffect } from 'react-refsignal';

function Cursor() {
  const { pointer } = useEditorContext();
  const ref = useRef<HTMLDivElement>(null);

  useRefSignalEffect(
    () => {
      const { x, y } = pointer.current;
      ref.current!.style.transform = `translate(${x}px, ${y}px)`;
    },
    [pointer],
    { frame: true },
  );

  return <div ref={ref} className="cursor" />;
}
```

`Cursor` follows every pointer move, at most once per frame, and renders once. Without `renderOn`, reading the store never causes a render.

Both components use the same store. Moving from one style to the other changes the consumer, not the state.

## The model

Every consumer makes three choices, at its own call site:

| Choice | How |
|---|---|
| **What** to observe | A signal, several signals, or a derived one |
| **When** to react | Immediately, or with `throttle`, `debounce`, `delayed`, `frame` or `filter` |
| **Whether** to render | `useRefSignalEffect` runs code, `useRefSignalRender` renders the component |

One `position` signal can therefore drive very different consumers:

```tsx
import {
  useRefSignalEffect,
  useRefSignalMemo,
  useRefSignalRender,
  type RefSignal,
} from 'react-refsignal';

function NodeStatus({ position }: { position: RefSignal<{ x: number }> }) {
  // Redraw on each frame where the position changed
  useRefSignalEffect(() => drawLinks(position.current), [position], {
    frame: true,
  });

  // Save once the node has stopped moving
  useRefSignalEffect(() => savePosition(position.current), [position], {
    debounce: 500,
  });

  // Render only when the node enters or leaves the screen
  const visible = useRefSignalMemo(() => position.current.x >= 0, [position]);
  useRefSignalRender([visible]);

  return <span>{visible.current ? 'Visible' : 'Off screen'}</span>;
}
```

The code that moves the node knows nothing about any of them.

Dependencies are explicit, as in `useEffect`. There is no proxy, compiler or patching of React: the library uses public APIs only.

## API at a glance

| | In a component | Anywhere |
|---|---|---|
| Signal | `useRefSignal` | `createRefSignal` |
| Derived signal | `useRefSignalMemo` | `createComputedRefSignal` |
| React to changes | `useRefSignalEffect` | `watch` |
| Render on changes | `useRefSignalRender` | |
| Clock or frame loop | `usePulseRefSignal` | `createPulseRefSignal` |
| Store in a Provider | the generated hook | `createRefSignalContext` |
| Global store | `useRefSignalStore` | `createRefSignalStore` |
| Group updates | | `batch` |

Optional entry points:

| Import | Adds |
|---|---|
| `react-refsignal/persist` | Saves signals and stores to `localStorage`, `sessionStorage`, IndexedDB or a custom adapter |
| `react-refsignal/broadcast` | Syncs signals and stores across tabs |
| `react-refsignal/devtools` | An in-page overlay with signals, update timeline and cascade graph |

## When to use it

refsignal pays off when state changes often, or when several consumers need the same state at different rates. For a boolean used by a single component, `useState` is the right tool.

## Documentation

- [Decision tree](docs/decision-tree.md): which API fits which situation. Start here.
- [Concepts](docs/concepts.md): signals, the three ways to write, effects and renders, lifetime.
- [API reference](docs/api.md): every hook and function, with examples.
- [Patterns](docs/patterns.md): stores, collections, draggable graphs, batching, data-fetching hooks.
- [Imperative renderers](docs/imperative-renderers.md): Canvas, Pixi, WebGL and audio.
- [Pulse](docs/pulse.md), [Persist](docs/persist.md), [Broadcast](docs/broadcast.md), [Devtools](docs/devtools.md).
- [Why refsignal](docs/why.md): how the library came to be, and its design choices.

The docs ship in the npm package, with an [`AGENTS.md`](AGENTS.md) guide for AI coding tools.

## License

[MIT](LICENSE)
