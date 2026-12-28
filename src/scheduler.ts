/**
 * Propagation scheduler — runs an effect once per change, not once per signal.
 *
 * A propagation starts with the outermost notification (a bare `.update()` /
 * `.notify()`, or a `batch()` commit) and covers everything it triggers. While
 * it runs, plain listeners and derived signals fire right away, and jobs wait
 * in a queue. Once the graph has settled the queue is drained, still inside the
 * call that started the propagation: when `.update()` returns, effects have run.
 *
 * Internal: not exported from the package.
 */

export interface Job {
  readonly run: () => void;
  readonly phase: Phase;
  queued: boolean;
}

/** Effects and renders. */
export const EFFECT = 0;
/** Whole-store snapshots (persist, broadcast) — after effects, which may write. */
export const STORE = 1;
export type Phase = typeof EFFECT | typeof STORE;

/**
 * Rounds allowed in one propagation before it is treated as an endless loop.
 * Jobs are drained from a loop, so a cycle would hang the tab instead of
 * overflowing the stack.
 */
const MAX_ROUNDS = 10_000;

const queues: readonly [Job[], Job[]] = [[], []];
let depth = 0;

export function createJob(run: () => void, phase: Phase): Job {
  return { run, phase, queued: false };
}

/** Runs the job now, or once at the end of the propagation in progress. */
export function schedule(job: Job): void {
  if (depth === 0) {
    // Fired by a signal this scheduler doesn't drive: a custom implementation, or
    // one from another copy of the core (each CJS entry point bundles its own).
    job.run();
  } else if (!job.queued) {
    job.queued = true;
    queues[job.phase].push(job);
  }
}

export function cancelJob(job: Job): void {
  job.queued = false; // its queue entry is skipped when reached
}

/** Runs `notifyAll` as a propagation, or as part of the one in progress. */
export function propagate(notifyAll: () => void): void {
  depth++;
  try {
    notifyAll();
    if (depth === 1) drain();
  } finally {
    depth--;
  }
}

/** True while a propagation is in progress. */
export const isPropagating = (): boolean => depth > 0;

function drain(): void {
  const [effects, stores] = queues;
  if (effects.length === 0 && stores.length === 0) return;

  let effectIndex = 0;
  let storeIndex = 0;
  let rounds = 0;
  let roundEnd = effects.length + stores.length;

  try {
    for (;;) {
      if (effectIndex + storeIndex >= roundEnd) {
        roundEnd = effects.length + stores.length;
        if (++rounds > MAX_ROUNDS) {
          console.error(
            '[RefSignal] Endless update loop: effects keep updating signals that trigger them again. ' +
              'Remaining effects of this update were dropped.',
          );
          return;
        }
      }
      const job = effects[effectIndex] ?? stores[storeIndex];
      if (!job) return;
      if (job.phase === EFFECT) effectIndex++;
      else storeIndex++;

      if (!job.queued) continue;
      job.queued = false; // before running, so the job can queue itself again
      try {
        job.run();
      } catch (error) {
        console.error('[RefSignal] Listener error:', error);
      }
    }
  } finally {
    for (const queue of queues) {
      for (const job of queue) job.queued = false;
      queue.length = 0;
    }
  }
}
