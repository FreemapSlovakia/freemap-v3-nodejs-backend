/**
 * A slot per running upstream request, handed on to the next waiting one;
 * past `maxWaiting` waiting (0: none), or after `waitMs`, a request is refused.
 */
export class Gate {
  private running = 0;

  private readonly waiting: Array<() => void> = [];

  // Served only when nobody else waits.
  private readonly background: Array<() => void> = [];

  constructor(
    private readonly max: number,
    private readonly maxWaiting: number,
    private readonly waitMs: number,
  ) {}

  /**
   * Whether a slot was had; not when the queue is full, waited out or aborted.
   * `first` jumps the queue, for work already under way; `background` waits
   * behind everyone, without a time limit.
   */
  enter(
    signal?: AbortSignal,
    priority: 'first' | 'normal' | 'background' = 'normal',
  ): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.resolve(false);
    }

    if (this.running < this.max) {
      this.running++;

      return Promise.resolve(true);
    }

    if (
      priority !== 'first' &&
      this.waiting.length + this.background.length >= this.maxWaiting
    ) {
      return Promise.resolve(false);
    }

    const queue = priority === 'background' ? this.background : this.waiting;

    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);

        signal?.removeEventListener('abort', onAbort);

        const i = queue.indexOf(go);

        if (i !== -1) {
          queue.splice(i, 1);
        }

        resolve(ok);
      };

      // `leave` hands its slot over without counting it free.
      const go = () => done(true);

      const onAbort = () => done(false);

      const timer =
        priority === 'background'
          ? undefined
          : setTimeout(() => done(false), this.waitMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      if (priority === 'first') {
        queue.unshift(go);
      } else {
        queue.push(go);
      }
    });
  }

  leave() {
    const next = this.waiting.shift() ?? this.background.shift();

    if (next) {
      next();
    } else {
      this.running--;
    }
  }
}

/** The gate kept under `key`, made by `make` the first time. */
export function gateOf(
  gates: Map<string, Gate>,
  key: string,
  make: () => Gate,
): Gate {
  let gate = gates.get(key);

  if (!gate) {
    gate = make();

    gates.set(key, gate);
  }

  return gate;
}

/**
 * Runs `fn` holding a slot of each gate, taken in order; throws `BusyError`
 * when one can't be had, giving back those already taken.
 */
export async function withGates<T>(
  gates: Gate[],
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const held: Gate[] = [];

  try {
    for (const gate of gates) {
      if (!(await gate.enter(signal))) {
        throw new BusyError();
      }

      held.push(gate);
    }

    return await fn();
  } finally {
    for (const gate of held.reverse()) {
      gate.leave();
    }
  }
}

export class BusyError extends Error {}
