/**
 * QA round 2, should-fix 4 and 5, and the game half of should-fix 3: the two players find each other again without
 * anyone reloading when the host reloads (once, several times), both reload, the host closes its link for a minute
 * and returns, or the relay restarts and hands out new ids (each knows the other by the token in its handshake, as
 * the same player). A host back in another climb is reported, not joined. A guest in an empty room, and a broken
 * link, get a clear line. Run on an in-process room that stamps senders and counts players like the relay.
 */
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import type { BodyState } from '../netplay/protocol';
import { createNetplaySession, type NetplaySession } from '../netplay/session';
import { netplayStatusKey } from '../netplay/status-key';
import { netplaySwitchProblem } from '../netplay/switch';
import type { Transport } from '../netplay/transport';
import { createTestRoom } from './netplay-room';

const BODY: BodyState = { x: 100, y: 100, vx: 0, vy: 0, grounded: true, platformId: null, charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 };
const FRAME = 1000 / 60;

function harness() {
  const clock = { t: 0 };
  const room = createTestRoom();
  const common = { config: N, gravityY: G.gravityY, now: () => clock.t, build: 'b1' };
  let n = 0;
  const host = (world = { seed: 9, walls: false }): NetplaySession => createNetplaySession({ ...common, role: 'host', transport: room.end(`host${++n}aa`), look: { candleSeed: 1 }, world });
  const guest = (): NetplaySession => createNetplaySession({ ...common, role: 'guest', transport: room.end(`gues${++n}aa`), look: { candleSeed: 2 } });
  const sessions = new Set<NetplaySession>();
  const add = (s: NetplaySession): NetplaySession => { sessions.add(s); return s; };
  const run = (ms: number): void => { for (let t = 0; t < ms; t += FRAME) { clock.t += FRAME; for (const s of sessions) s.update(BODY); } };
  /** Run until `done` or `ms`; returns how long it took (Infinity when it never happened). */
  const until = (done: () => boolean, ms: number): number => {
    const start = clock.t;
    while (clock.t - start < ms) { if (done()) return clock.t - start; run(FRAME); }
    return done() ? clock.t - start : Number.POSITIVE_INFINITY;
  };
  const close = (s: NetplaySession): void => { s.close(); sessions.delete(s); };
  /** A page on a given relay seat (a reloaded tab that kept its seat): its end is returned so a test can drop it without a goodbye. */
  const onSeat = (role: 'host' | 'guest', id: string) => {
    const transport = room.end(id);
    const session = add(role === 'host'
      ? createNetplaySession({ ...common, role, transport, look: { candleSeed: 1 }, world: { seed: 9, walls: false } })
      : createNetplaySession({ ...common, role, transport, look: { candleSeed: 2 } }));
    return { session, drop: () => { transport.close(); sessions.delete(session); } };
  };
  return { clock, room, host: () => add(host()), hostIn: (seed: number) => add(host({ seed, walls: false })), guest: () => add(guest()), onSeat, run, until, close };
}
const both = (a: NetplaySession, b: NetplaySession) => () => a.status() === 'connected' && b.status() === 'connected';

describe('the host leaves and comes back (should-fix 4)', () => {
  it('host reloads once: the guest pairs with the new page by itself, in the same world', () => {
    const h = harness();
    const host = h.host(), guest = h.guest();
    expect(h.until(both(host, guest), 3000)).toBeLessThan(3000);
    h.close(host); // pagehide sends bye
    h.run(500);
    expect(guest.status()).toBe('left');
    const host2 = h.host();
    expect(h.until(both(host2, guest), 3000)).toBeLessThan(3000);
    expect(guest.world()).toEqual({ seed: 9, walls: false });
  });

  it('host reloads several times in a row', () => {
    const h = harness();
    let host = h.host();
    const guest = h.guest();
    h.until(both(host, guest), 3000);
    for (let i = 0; i < 4; i++) {
      h.close(host);
      h.run(200 + i * 300);
      host = h.host();
      expect(h.until(both(host, guest), 4000), `reload ${i}`).toBeLessThan(4000);
    }
  });

  it('both reload: the new pages pair', () => {
    const h = harness();
    const host = h.host(), guest = h.guest();
    h.until(both(host, guest), 3000);
    h.close(host); h.close(guest);
    const host2 = h.host(), guest2 = h.guest();
    expect(h.until(both(host2, guest2), 3000)).toBeLessThan(3000);
  });

  it('host closes its link for a minute and returns: they meet again within a few seconds', () => {
    const h = harness();
    const host = h.host(), guest = h.guest();
    h.until(both(host, guest), 3000);
    h.close(host);
    h.run(60_000);
    expect(guest.status()).toBe('left');
    const host2 = h.host();
    expect(h.until(both(host2, guest), 5000)).toBeLessThan(5000);
  });

  it('a host back in another climb is not joined: the guest is told', () => {
    const h = harness();
    const host = h.host(), guest = h.guest();
    h.until(both(host, guest), 3000);
    h.close(host);
    h.run(500);
    const other = h.hostIn(1234);
    h.run(3000);
    expect(other.status()).not.toBe('connected');
    expect(guest.status()).toBe('left');
    expect(guest.otherWorld()).toBe(true);
    expect(netplayStatusKey(guest, guest.status(), 0, N)).toBe('netplay.otherWorld');
  });
});

describe('a reload that keeps its relay seat (QA round 2, should-fix 2)', () => {
  for (const who of ['host', 'guest'] as const) {
    it(`the ${who} reloads 10 times in 20 s on the same seat (some without a goodbye): re-paired within seconds, never refused`, () => {
      const h = harness();
      let page = h.onSeat(who, `${who}seat`);
      const other = who === 'host' ? h.onSeat('guest', 'otherseat').session : h.onSeat('host', 'otherseat').session;
      expect(h.until(both(page.session, other), 3000)).toBeLessThan(3000);
      let refused = false;
      for (let i = 0; i < 10; i++) {
        if (i % 2 === 0) page.session.close(); else page.drop();
        page = h.onSeat(who, `${who}seat`);
        for (let t = 0; t < 2000; t += 100) { h.run(100); if (other.status() === 'refused' || page.session.status() === 'refused') refused = true; }
      }
      expect(refused).toBe(false);
      expect(h.until(both(page.session, other), 5000)).toBeLessThan(5000);
      expect(other.peerId()).toBe(`${who}seat`);
    });
  }
});

describe('a relay restart gives new ids: the two know each other by their tokens (should-fix 3, game side)', () => {
  it('both get new ids at once: they pair again as the same players, quickly', () => {
    const h = harness();
    const host = h.host(), guest = h.guest();
    h.until(both(host, guest), 3000);
    const before = [host.peerPlayer(), guest.peerPlayer()];
    h.room.rename(host.peerId()!, 'newguest');
    h.room.rename(guest.peerId()!, 'newhosts');
    const took = h.until(() => host.peerId() === 'newguest' && guest.peerId() === 'newhosts' && both(host, guest)(), 6000);
    expect(took).toBeLessThan(N.silentAfterMs + 2000);
    // The same players: their identity as people did not change, so nothing about the shared world is reset.
    expect([host.peerPlayer(), guest.peerPlayer()]).toEqual(before);
  });

  it("a stranger who joins under a new id with the old guest's look but without its token is not taken for it", () => {
    const h = harness();
    const host = h.host(), guest = h.guest();
    h.until(both(host, guest), 3000);
    const stranger: Transport = h.room.end('stranger');
    stranger.send({ v: 4, from: 'stranger', to: '*', msg: { type: 'join', build: 'b1', look: { candleSeed: 2 }, token: 'notthetoken1' } });
    h.run(500);
    expect(host.peerId()).not.toBe('stranger');
    expect(both(host, guest)()).toBe(true);
  });
});

describe('a guest nobody answers, and a broken link (should-fix 5)', () => {
  it('a guest alone in a room: the line says no one is hosting it (at once when the room is known empty)', () => {
    const h = harness();
    const guest = h.guest();
    h.run(500);
    expect(guest.status()).toBe('waiting');
    expect(netplayStatusKey(guest, 'waiting', 500, N)).toBe('netplay.noHost');
  });

  it("without the relay's count, the line changes after noHostAfterMs", () => {
    const view = { role: 'guest' as const, link: () => ({ state: 'open' as const, trouble: null, others: null }), otherWorld: () => false,
      refusedReason: () => null, peerId: () => null, resumed: () => false };
    expect(netplayStatusKey(view, 'waiting', 1000, N)).toBe('netplay.waiting');
    expect(netplayStatusKey(view, 'waiting', N.noHostAfterMs, N)).toBe('netplay.noHost');
  });

  it('?mp=join with no room, or an invalid one, is reported (and plain solo play is not)', () => {
    expect(netplaySwitchProblem('?mp=join')).toBe('missing-room');
    expect(netplaySwitchProblem('?mp=join&room=a%2Fb')).toBe('bad-room');
    expect(netplaySwitchProblem(`?mp=join&room=${'x'.repeat(40)}`)).toBe('bad-room');
    expect(netplaySwitchProblem('?mp=host&room=')).toBe('bad-room');
    expect(netplaySwitchProblem('?mp=host')).toBeNull();
    expect(netplaySwitchProblem('?mp=join&room=K7QXMB')).toBeNull();
    expect(netplaySwitchProblem('')).toBeNull();
    expect(netplaySwitchProblem('?seed=4')).toBeNull();
  });
});
