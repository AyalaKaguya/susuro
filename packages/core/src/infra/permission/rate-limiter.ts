export interface RateLimitConsumeResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
}

/**
 * In-memory sliding window rate limiter keyed by user/group scopes.
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  consume(key: string, limit: number, windowMs = 60_000, now = Date.now()): RateLimitConsumeResult {
    if (limit <= 0) {
      return { allowed: false, remaining: 0, retryAfterMs: windowMs };
    }

    const cutoff = now - windowMs;
    const existing = this.buckets.get(key);
    const active = existing ? existing.filter(ts => ts > cutoff) : [];

    if (active.length >= limit) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? now;
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1, oldest + windowMs - now),
      };
    }

    active.push(now);
    this.buckets.set(key, active);

    if (this.buckets.size > 4096) {
      this.prune(cutoff);
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      retryAfterMs: 0,
    };
  }

  private prune(cutoff: number): void {
    for (const [key, timestamps] of this.buckets.entries()) {
      const fresh = timestamps.filter(ts => ts > cutoff);
      if (fresh.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, fresh);
      }
    }
  }
}
