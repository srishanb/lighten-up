/**
 * QA round 2, should-fix 4: a large honest `sync` on a slow link was resent every 120 ms until acknowledged; with
 * a 300 ms round trip three or more copies of 65 KB went out before the first answer, over the relay's per-player
 * byte burst, so the sender was closed again and again and the sync given up. Now a large event is resent no faster
 * than `resendBytesPerSecond` and waited for at least three such gaps; small events still go every `resendMs`.
 */
import { describe, expect, it } from 'vitest';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import { createReliableEvents } from '../netplay/reliable-events';
import type { NetEvent } from '../netplay/protocol';

/** A sync about as large as the largest honest one QA used (64.7 KB). */
const bigSync = (): NetEvent => ({ kind: 'sync', run: 0, wax: Array.from({ length: 1024 }, (_, i) => ({ id: `e${100000 + i}:wax-s${i % 1000}`, atMs: 1234567.8912345 })),
  crumble: Array.from({ length: 256 }, (_, i) => ({ id: `e${100000 + i}:s${i % 100}`, startedMs: 1234567.8912345 })) });

function copiesOver(event: NetEvent, ms: number): { at: number; bytes: number }[] {
  const events = createReliableEvents('h:', N.resendMs, N.giveUpMs, N.resendBytesPerSecond);
  const first = events.send(event, 0, 0);
  const sent = [{ at: 0, bytes: JSON.stringify(first).length }];
  for (let t = 0; t <= ms; t += 1000 / 60) for (const m of events.due(t)) sent.push({ at: t, bytes: JSON.stringify(m).length });
  return sent;
}

describe('large reliable events are resent at a pace the relay allows', () => {
  it('a 58+ KB sync: copies at most resendBytesPerSecond apart, never over the relay byte burst in any window', () => {
    const sent = copiesOver(bigSync(), 30_000);
    const size = sent[0]!.bytes;
    expect(size).toBeGreaterThan(58_000);
    // The relay's per-player bucket: 16 KiB/s with a 192 KiB burst (server/relay/src/config.ts). Replay the copies
    // through it: it never runs dry (with room for 2 KB/s of states besides).
    let tokens = 192 * 1024, last = 0;
    for (const copy of sent) {
      tokens = Math.min(192 * 1024, tokens + ((copy.at - last) * (16 * 1024 - 2048)) / 1000);
      last = copy.at;
      tokens -= copy.bytes;
      expect(tokens, `copy at ${copy.at.toFixed(0)} ms`).toBeGreaterThan(0);
    }
    for (let i = 1; i < sent.length; i++) expect(sent[i]!.at - sent[i - 1]!.at).toBeGreaterThanOrEqual((size * 1000) / N.resendBytesPerSecond - 20);
    // Waited for at least three gaps (an unanswered sync is not dropped after 8 s any more): at least three copies.
    expect(sent.length).toBeGreaterThanOrEqual(3);
  });

  it('a small event is first resent after resendMs, then backs off (fewer copies on a slow round trip), until giveUpMs', () => {
    const sent = copiesOver({ kind: 'shove', dir: 1 }, 10_000);
    expect(sent[1]!.at).toBeLessThan(N.resendMs + 20);
    expect(sent[2]!.at - sent[1]!.at).toBeGreaterThanOrEqual(2 * N.resendMs - 20);
    // Copies before an answer could come back on a 600 ms round trip: at most 4 (it was 6).
    expect(sent.filter((c) => c.at < 600).length).toBeLessThanOrEqual(4);
    expect(sent.at(-1)!.at).toBeLessThan(N.giveUpMs);
    // Still resent through the whole give-up time, at most a second apart once backed off.
    expect(sent.at(-1)!.at).toBeGreaterThan(N.giveUpMs - 1100);
  });

  it('an acknowledgement stops the copies', () => {
    const events = createReliableEvents('h:', N.resendMs, N.giveUpMs, N.resendBytesPerSecond);
    const m = events.send(bigSync(), 0, 0);
    events.onAck([m.id]);
    expect(events.due(60_000)).toEqual([]);
  });
});
