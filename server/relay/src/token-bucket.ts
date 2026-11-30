/**
 * A token bucket: it holds at most `burst` tokens, gains `perSecond` tokens every second, and each message (or byte)
 * spends one. A sender that spends faster than the refill for longer than the burst runs it dry and is cut off.
 * Used twice per connection: once counting messages, once counting bytes.
 */
export interface TokenBucket {
  /** Spend `cost` tokens at time `nowMs`; false when there are not enough (nothing is spent then). */
  take(cost: number, nowMs: number): boolean;
}

export function createTokenBucket(perSecond: number, burst: number, startMs: number): TokenBucket {
  let tokens = burst;
  let lastMs = startMs;
  return {
    take(cost, nowMs) {
      tokens = Math.min(burst, tokens + (Math.max(0, nowMs - lastMs) * perSecond) / 1000);
      lastMs = nowMs;
      if (tokens < cost) return false;
      tokens -= cost;
      return true;
    },
  };
}
