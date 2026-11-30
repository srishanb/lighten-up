/**
 * A token bucket: it holds at most `burst` tokens, gains `perSecond` tokens every second, and each message (or byte)
 * spends one. A sender that spends faster than the refill for longer than the burst runs it dry and is cut off.
 * Used per connection (frames and bytes it sends) and once for the whole relay (everything it sends).
 *
 * `charge` spends even when the bucket is short (it goes into debt, repaid by the refill): for the few small things
 * the relay must send (a welcome, a join notice, a ping), so that the forwards after them wait until the debt is
 * repaid. Over any window of `w` seconds, `take` and `charge` together let through at most `burst + perSecond * w`
 * plus whatever was charged into debt and is still unpaid.
 */
export interface TokenBucket {
  /** Spend `cost` tokens at time `nowMs`; false when there are not enough (nothing is spent then). */
  take(cost: number, nowMs: number): boolean;
  /** Spend `cost` tokens at time `nowMs` even if that leaves the bucket in debt. */
  charge(cost: number, nowMs: number): void;
}

export function createTokenBucket(perSecond: number, burst: number, startMs: number): TokenBucket {
  let tokens = burst;
  let lastMs = startMs;
  const refill = (nowMs: number): void => {
    tokens = Math.min(burst, tokens + (Math.max(0, nowMs - lastMs) * perSecond) / 1000);
    lastMs = Math.max(lastMs, nowMs);
  };
  return {
    take(cost, nowMs) {
      refill(nowMs);
      if (tokens < cost) return false;
      tokens -= cost;
      return true;
    },
    charge(cost, nowMs) {
      refill(nowMs);
      tokens -= cost;
    },
  };
}
