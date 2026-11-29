export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

export class TimeoutError extends Error {
  constructor(message = 'Operation timed out') {
    super(message);
    this.name = 'TimeoutError';
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message?: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Simple async mutex keyed by name. Used to serialise network-changing operations. */
export class KeyedLock {
  private readonly holders = new Map<string, string>();

  tryAcquire(key: string, owner: string): boolean {
    if (this.holders.has(key)) return false;
    this.holders.set(key, owner);
    return true;
  }

  holder(key: string): string | null {
    return this.holders.get(key) ?? null;
  }

  release(key: string, owner: string): void {
    if (this.holders.get(key) === owner) this.holders.delete(key);
  }
}

/**
 * Tracks fire-and-forget background work (scans, connects, AP changes) so shutdown can wait
 * for it to settle before the database is closed.
 */
export class TaskTracker {
  private readonly tasks = new Set<Promise<unknown>>();

  run(fn: () => Promise<unknown>): void {
    const p: Promise<unknown> = fn()
      .catch(() => undefined)
      .finally(() => this.tasks.delete(p));
    this.tasks.add(p);
  }

  async drain(timeoutMs = 5000): Promise<void> {
    if (!this.tasks.size) return;
    await Promise.race([Promise.allSettled([...this.tasks]), sleep(timeoutMs)]);
  }
}
