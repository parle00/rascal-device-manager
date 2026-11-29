import type { Clock } from '../utils/clock';

interface Bucket {
  failures: number[];
  lockedUntil: number;
}

export interface RateLimitOptions {
  maxAttempts: number;
  windowMs: number;
  lockoutMs: number;
}

/**
 * Brute-force protection for the login endpoint. Failures are tracked independently per
 * client IP and per username, so neither rotating usernames nor rotating IPs bypasses it.
 * State is in memory: a restart resets counters, which is acceptable for a single device.
 * Timestamps are monotonic: an NTP jump back by weeks must not lock the admin out for weeks.
 */
export class LoginRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly options: RateLimitOptions,
    private readonly clock: Clock,
  ) {}

  private keys(ip: string | null, username: string): string[] {
    return [`ip:${ip ?? 'unknown'}`, `user:${username.toLowerCase()}`];
  }

  /** Returns seconds until retry is allowed, or 0 if the attempt may proceed. */
  check(ip: string | null, username: string): number {
    const now = this.clock.monoNow();
    let wait = 0;
    for (const key of this.keys(ip, username)) {
      const bucket = this.buckets.get(key);
      if (bucket && bucket.lockedUntil > now) wait = Math.max(wait, Math.ceil((bucket.lockedUntil - now) / 1000));
    }
    return wait;
  }

  recordFailure(ip: string | null, username: string): void {
    const now = this.clock.monoNow();
    for (const key of this.keys(ip, username)) {
      const bucket = this.buckets.get(key) ?? { failures: [], lockedUntil: 0 };
      bucket.failures = bucket.failures.filter((t) => now - t < this.options.windowMs);
      bucket.failures.push(now);
      // IPs get a little more headroom than a single username (shared NAT is unlikely here, but cheap to allow).
      const limit = key.startsWith('ip:') ? this.options.maxAttempts * 2 : this.options.maxAttempts;
      if (bucket.failures.length >= limit) {
        bucket.lockedUntil = now + this.options.lockoutMs;
        bucket.failures = [];
      }
      this.buckets.set(key, bucket);
    }
    this.gc(now);
  }

  recordSuccess(ip: string | null, username: string): void {
    for (const key of this.keys(ip, username)) this.buckets.delete(key);
  }

  private gc(now: number): void {
    if (this.buckets.size < 1000) return;
    for (const [key, b] of this.buckets) {
      if (b.lockedUntil < now && b.failures.every((t) => now - t > this.options.windowMs)) this.buckets.delete(key);
    }
  }
}
