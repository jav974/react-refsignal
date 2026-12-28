# Why refsignal

← [Back to README](../README.md) · [Concepts](concepts.md) · [API Reference](api.md) · [Patterns](patterns.md)

---

## How it started

A `useRef` has two useful properties. It lives outside the render cycle, and reading `.current` always gives the latest value, even from an old closure. What it can't do is tell anyone that it changed.

refsignal started there: I wanted a ref I could put in a `useEffect`.

```tsx
const position = useRefSignal({ x: 0, y: 0 });

useRefSignalEffect(() => {
  draw(position.current);
}, [position]);
```

That was the whole library for a while. The rest came from using it.

- **Rendering.** I kept writing effects whose only job was to force a render. That line became `useRefSignalRender`.
- **Timing.** Then I used it for drags and simulations, and rendering on every change brought back the problem I was trying to leave. The render hook got `throttle`, `debounce` and `frame`. Effects needed the same options, so they became a vocabulary shared by every consumer.
- **Stores.** While building a node editor, I kept putting signals in a Context. React already had the dependency injection I needed, so I built on it: `createRefSignalContext`, with `renderOn` and `unwrap`.

Context has a reputation for re-rendering too much, because it re-renders its consumers whenever its value changes. Here the value is the store, and the store never changes. Only the signals inside it do, and only the components that named them in `renderOn` render.

## Rendering is an intention

If you know Context and hooks, you can already read refsignal code. The tools are the ones you use every day. What changes is the default.

In React, changing state means rendering. You start from there, then remove the renders you don't want with `memo`, selectors or a ref on the side.

In refsignal, changing a signal means telling its subscribers. Nothing renders until a component asks for it. You start from no renders, then add the ones you want.

This is the part that takes getting used to. Reading `.current` in JSX does not subscribe the component, so if you forget to ask for the render, the screen simply doesn't move. There is no error, because nothing went wrong: no one asked.

It also changes how you break a problem down. The first question is no longer "which component owns this state?" but "who needs to know when it changes, and what should each of them do?" For a node being dragged in an editor:

- its element moves, on every frame;
- its links are redrawn, on every frame;
- its position is saved, once it stops;
- the side panel shows its coordinates, a few times per second.

Only the last one might need React to render. In a render-first model, all four tend to go through it.

When most of your state changes at human speed, use a store with `renderOn` and `unwrap`. You get plain values and setters, and the intention is stated in one place.

## The consumer sets the pace

`update()` takes a value and nothing else. The code that writes a signal has no way to say how often others should react, or even to know who they are. Each consumer decides that for itself.

So you can add a slow consumer to a fast signal without touching the code that writes it. A physics engine can update its bodies at every step, while a debug overlay reads the same signals once per frame and a panel ten times per second. Nobody keeps a second copy of the values for display.

The [replay demo](https://github.com/jav974/react-refsignal/blob/main/demo/demos/replay/index.tsx) takes this further. A comet follows the cursor: seven ghosts, each retracing its exact path with a different delay. There is one `pointer` signal, and each ghost is a delayed view of it:

```tsx
const ghost = useReplayRefSignal(pointer, 300);

useRefSignalEffect(() => moveTo(ghost.current), [ghost], { frame: true });
```

It reads the way you would say it: the ghost is the pointer, 300 ms ago. The buffer, the timers and their cleanup are still there, but in the library rather than in your component.

A consumer that limits its rate sees samples, not every value. That is usually what you want for display. When every value matters, use `watch()` without timing options.

## Writes say what they do

There are three ways to announce a change:

| Write | Use it when | Renders | Effects |
|---|---|---|---|
| `update(value)` | You have a new value | Yes | Yes |
| `notifyUpdate()` | You changed `.current` in place | Yes | Yes |
| `notify()` | You changed `.current` in place, and only effects care | No | Yes |

Assigning `.current` directly tells no one.

A proxy could hide this behind a single way to write. I chose not to use one: when you read a line that writes a signal, you should know what it can trigger. Dependencies are explicit for the same reason.

In-place writes exist because of the garbage collector. A new object per update costs little for one cursor, but not for thousands of objects moving on every frame. `update()` is the normal choice, and the other two are there for hot loops.

## What it costs

- **A different reflex.** You have to think about who reacts, and forgetting to ask for a render fails silently.
- **Three writes to learn.** Most code only needs `update()`.
- **Values captured at mount.** As with `useState`, the initial value is read once. Changing it later has no effect.
- **More to write in simple cases.** For state that changes rarely and is used by a single component, `useState` is shorter and just as good.

It starts to pay off with a second consumer, or with changes faster than React should render.
