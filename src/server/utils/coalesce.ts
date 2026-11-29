import { performance } from 'node:perf_hooks';

interface Entry {
  at: number;
  value?: unknown;
  promise?: Promise<unknown>;
}

/**
 * Request coalescing + short-lived cache for read-only device queries.
 *
 * Several screens poll the same state (status, AP health, transaction); without this, each poll
 * started its own `sudo rascal-helper wifi-status` (and a PAM session). Concurrent callers now
 * share one in-flight call, and results are reused for `ttlMs`. Any state change invalidates.
 */
export class Coalescer {
  private readonly entries = new Map<string, Entry>();
  /** Number of underlying calls actually executed (diagnostics / tests). */
  calls = 0;

  run<T>(key: string, ttlMs: number, fn: () => Promise<T>, fresh = false): Promise<T> {
    const now = performance.now();
    const e = this.entries.get(key);
    if (e?.promise) return e.promise as Promise<T>;
    if (!fresh && e && 'value' in e && now - e.at < ttlMs) return Promise.resolve(e.value as T);
    this.calls++;
    const promise = fn().then(
      (value) => {
        this.entries.set(key, { at: performance.now(), value });
        return value;
      },
      (err: unknown) => {
        this.entries.delete(key);
        throw err;
      },
    );
    this.entries.set(key, { at: now, promise });
    return promise;
  }

  invalidate(prefix = ''): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix) && !this.entries.get(key)?.promise) this.entries.delete(key);
  }
}
