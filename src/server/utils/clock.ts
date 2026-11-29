import fs from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

/**
 * Time sources.
 *
 * The device has no RTC: it boots with a stale wall clock and NTP later jumps it forward
 * (or, rarely, back) by weeks. Anything that measures elapsed time — timeouts, deadlines,
 * session idle time, rate-limit windows, override expiry — must use `monoNow()`, never
 * `Date.now()`. Wall time (`wallNow()`) is only for display, logs, audit and history.
 *
 * `monoNow()` is milliseconds since boot (CLOCK_MONOTONIC semantics): unaffected by NTP and
 * comparable across processes of the same boot. `bootId()` changes on every reboot, so values
 * persisted with a boot id can be recognised as belonging to an earlier boot.
 */
export class Clock {
  private readonly bootBaseMs: number;
  private monoOffsetMs = 0;
  private bootIdOverride: string | null = null;
  private cachedBootId: string | null = null;

  constructor() {
    this.bootBaseMs = Math.max(0, os.uptime() * 1000 - performance.now());
  }

  /** Milliseconds since boot, monotonic. */
  monoNow(): number {
    return this.bootBaseMs + performance.now() + this.monoOffsetMs;
  }

  /** Wall clock (ms since epoch). Display / logging only. */
  wallNow(): number {
    return Date.now();
  }

  bootId(): string {
    if (this.bootIdOverride) return this.bootIdOverride;
    if (!this.cachedBootId) {
      try {
        this.cachedBootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        // Development machines without /proc: stable for the lifetime of this process.
        this.cachedBootId = `dev-${process.pid}-${Math.round(this.bootBaseMs)}`;
      }
    }
    return this.cachedBootId;
  }

  /** Converts a monotonic timestamp to an ISO wall-clock string for display. */
  monoToIso(mono: number): string {
    return new Date(this.wallNow() - (this.monoNow() - mono)).toISOString();
  }

  // ---- test hooks (simulate passage of monotonic time / a reboot) ---------------
  advanceMono(ms: number): void {
    this.monoOffsetMs += ms;
  }

  simulateReboot(newBootId: string): void {
    this.bootIdOverride = newBootId;
    this.monoOffsetMs = -this.bootBaseMs - performance.now(); // uptime restarts near 0
  }
}

export const systemClock = new Clock();
