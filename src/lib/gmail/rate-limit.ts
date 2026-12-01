import "server-only";

/**
 * Per-user, in-memory token-bucket rate limiter for Gmail operations.
 *
 * Why in-memory and not a Redis or the DB:
 *  - Vercel scales horizontally, so this limit is per Node instance, not
 *    strictly per user across the fleet. That's deliberately fine: the goal
 *    is to protect Google's per-user quota and this app from a runaway UI,
 *    not to enforce a billing-grade limit. One instance usually serves a
 *    given user during a given minute (session stickiness + low traffic),
 *    so the limits below hold in practice.
 *  - It adds no new infrastructure (Redis is not in this stack).
 *  - If/when we scale enough that this matters, this file is a 20-line
 *    adapter swap.
 *
 * Defaults are conservative, well under Google's per-user hard limits:
 *  - Reads: 60 / minute
 *  - Sends: 10 / minute
 *
 * Call allow() before hitting Google. If false, surface a friendly message
 * to the user and return the cached last-known state.
 */

interface Bucket {
  tokens: number;
  lastRefilledAt: number;
}

interface LimiterConfig {
  /** Max number of operations in the burst window. */
  capacity: number;
  /** How many tokens refill per millisecond. 60/min = 60/60000 = 0.001. */
  refillPerMs: number;
}

const READ_LIMIT: LimiterConfig = {
  capacity: 60,
  refillPerMs: 60 / 60_000,
};

const SEND_LIMIT: LimiterConfig = {
  capacity: 10,
  refillPerMs: 10 / 60_000,
};

const readBuckets = new Map<string, Bucket>();
const sendBuckets = new Map<string, Bucket>();

function take(buckets: Map<string, Bucket>, cfg: LimiterConfig, key: string): {
  allowed: boolean;
  retryAfterMs: number;
} {
  const now = Date.now();
  const existing = buckets.get(key);
  const bucket: Bucket = existing ?? { tokens: cfg.capacity, lastRefilledAt: now };

  const elapsed = now - bucket.lastRefilledAt;
  bucket.tokens = Math.min(cfg.capacity, bucket.tokens + elapsed * cfg.refillPerMs);
  bucket.lastRefilledAt = now;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return { allowed: true, retryAfterMs: 0 };
  }

  // Not enough tokens. Compute how long until the next full token.
  const needed = 1 - bucket.tokens;
  const retryAfterMs = Math.ceil(needed / cfg.refillPerMs);
  buckets.set(key, bucket);
  return { allowed: false, retryAfterMs };
}

export function allowGmailRead(teamMemberId: string): {
  allowed: boolean;
  retryAfterMs: number;
} {
  return take(readBuckets, READ_LIMIT, teamMemberId);
}

export function allowGmailSend(teamMemberId: string): {
  allowed: boolean;
  retryAfterMs: number;
} {
  return take(sendBuckets, SEND_LIMIT, teamMemberId);
}

/** For tests — clears every bucket. */
export function __resetGmailRateLimits(): void {
  readBuckets.clear();
  sendBuckets.clear();
}

/**
 * Turns a retry-after millisecond count into a plain-English hint for the
 * user. Covers "a few seconds" through "a minute".
 */
export function humanizeRetry(retryAfterMs: number): string {
  if (retryAfterMs < 5_000) return "a couple of seconds";
  if (retryAfterMs < 20_000) return "about 15 seconds";
  if (retryAfterMs < 45_000) return "about 30 seconds";
  return "about a minute";
}
