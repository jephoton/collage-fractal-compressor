/**
 * Host loop that can give the browser a turn (product-ui task 5.2, R2.2; design D4).
 *
 * The encoders' host phase (exact f64 refit and the exact scan of unresolved blocks) runs after the
 * GPU readback and took 2.6 to 3.1 s for a 512 x 512 colour photo. With `every` set, the loop awaits
 * a macrotask whenever that many milliseconds have passed, so input and painting keep working. The
 * results are exactly those of a plain loop (property 6). Off by default: the dev pages and the
 * oracles behave as before.
 *
 * Yielding only between items was not enough (task 10 measurement): one pool build or one block's
 * exact scan ran 60 to 150 ms by itself. Long host work is therefore written as a step generator
 * (`Steps`) that pauses (`yield`) every so often; `drain` runs it straight through, `drainYielding`
 * and `mapYieldingSteps` check the clock at each pause.
 */

/** A computation that pauses with `yield` and returns R. Pauses carry no value. */
export type Steps<R> = Generator<void, R, void>;

/** A macrotask turn (setTimeout 0): lets the browser handle input and paint. */
export const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A turn that throws the signal's reason (an AbortError) once it is aborted, or undefined for
 * no signal (callers then use `nextTurn`). Lets a yielding loop be abandoned at its next turn.
 */
export function abortableTurn(signal?: AbortSignal): (() => Promise<void>) | undefined {
  if (!signal) return undefined;
  return async () => {
    await nextTurn();
    signal.throwIfAborted();
  };
}

/** Run a step generator to the end without yielding to the browser. */
export function drain<R>(g: Steps<R>): R {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** Awaits a turn whenever `every` ms have passed since the last turn. */
class Pacer {
  private last: number;
  constructor(
    private readonly every: number,
    private readonly clock: () => number,
    private readonly yieldFn: () => Promise<void>,
  ) {
    this.last = clock();
  }
  async tick(): Promise<void> {
    if (this.clock() - this.last >= this.every) {
      await this.yieldFn();
      this.last = this.clock();
    }
  }
}

async function drainPaced<R>(g: Steps<R>, pacer: Pacer): Promise<R> {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
    await pacer.tick();
  }
}

/** Run a step generator, giving the browser a turn every `every` ms (never when undefined). */
export async function drainYielding<R>(
  g: Steps<R>,
  every: number | undefined,
  clock: () => number = () => performance.now(),
  yieldFn: () => Promise<void> = nextTurn,
): Promise<R> {
  if (every === undefined) return drain(g);
  return drainPaced(g, new Pacer(every, clock, yieldFn));
}

export async function mapYielding<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => R,
  every: number | undefined,
  clock: () => number = () => performance.now(),
  yieldFn: () => Promise<void> = nextTurn,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  if (every === undefined) {
    for (let i = 0; i < items.length; i++) out[i] = fn(items[i]!, i);
    return out;
  }
  const pacer = new Pacer(every, clock, yieldFn);
  for (let i = 0; i < items.length; i++) {
    out[i] = fn(items[i]!, i);
    await pacer.tick();
  }
  return out;
}

/** `mapYielding` for step generators: the clock is checked at every pause inside an item too. */
export async function mapYieldingSteps<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Steps<R>,
  every: number | undefined,
  clock: () => number = () => performance.now(),
  yieldFn: () => Promise<void> = nextTurn,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  if (every === undefined) {
    for (let i = 0; i < items.length; i++) out[i] = drain(fn(items[i]!, i));
    return out;
  }
  const pacer = new Pacer(every, clock, yieldFn);
  for (let i = 0; i < items.length; i++) {
    out[i] = await drainPaced(fn(items[i]!, i), pacer);
    await pacer.tick();
  }
  return out;
}
