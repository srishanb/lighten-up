/**
 * QA round 2, finding 3: the player token in `join` and `hello` is heard by every page in the room. A page that
 * replays it while the player it names is still sending is ignored; the token is honoured only once that player's
 * old id has gone quiet (a relay restart hands out new ids), and then it carries the same player over without a new
 * handshake. Each check fails if its path is removed from session.ts.
 */
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import { envelope, PROTOCOL_VERSION, type BodyState, type Message } from '../netplay/protocol';
import { createNetplaySession, type NetplaySession } from '../netplay/session';
import { createTestRoom } from './netplay-room';

const BODY: BodyState = { x: 100, y: 100, vx: 0, vy: 0, grounded: true, platformId: null, charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 };

function pairWithListener() {
  const clock = { t: 0 };
  const room = createTestRoom();
  const common = { config: N, gravityY: G.gravityY, now: () => clock.t, build: 'b1' };
  const host = createNetplaySession({ ...common, role: 'host', transport: room.end('hosthost'), look: { candleSeed: 1 }, world: { seed: 9, walls: false } });
  const guest = createNetplaySession({ ...common, role: 'guest', transport: room.end('guestgst'), look: { candleSeed: 2 } });
  // A third page in the room from the start: it hears every join and hello, tokens included.
  const outsider = room.end('outsider');
  const heard: { from: string; msg: Message }[] = [];
  const sessions: NetplaySession[] = [host, guest];
  const run = (ms: number, also?: () => void): void => {
    for (let t = 0; t < ms; t += 1000 / 60) {
      clock.t += 1000 / 60; also?.();
      for (const s of sessions) s.update(BODY);
      for (const d of outsider.receive()) heard.push({ from: d.sender!, msg: (d.data as { msg: Message }).msg });
    }
  };
  run(2000);
  expect(host.status()).toBe('connected');
  expect(guest.status()).toBe('connected');
  const tokenOf = (type: 'join' | 'hello'): string => {
    const m = heard.map((h) => h.msg).find((msg) => msg.type === type) as { token?: string } | undefined;
    return m!.token!;
  };
  return { clock, room, host, guest, outsider, run, tokenOf };
}

describe('a replayed token is ignored while its player is present (QA round 2, finding 3)', () => {
  it("a page replaying the host's token in a hello does not become the guest's host while the host is sending", () => {
    const p = pairWithListener();
    const token = p.tokenOf('hello');
    p.run(1500, () => p.outsider.send(envelope('outsider', '*', { type: 'hello', build: 'b1', world: { seed: 9, walls: false }, look: { candleSeed: 7 }, token })));
    expect(p.guest.peerId()).toBe('hosthost');
    expect(p.guest.status()).toBe('connected');
  });

  it("a page replaying the guest's token in a join does not become the host's guest while the guest is sending", () => {
    const p = pairWithListener();
    const token = p.tokenOf('join');
    p.run(1500, () => p.outsider.send({ v: PROTOCOL_VERSION, from: 'outsider', to: '*', msg: { type: 'join', build: 'b1', look: { candleSeed: 7 }, token } }));
    expect(p.host.peerId()).toBe('guestgst');
    expect(p.host.status()).toBe('connected');
  });
});

describe('the token carries the same player over new relay ids, with no new handshake', () => {
  it('after a relay restart (new ids for both) neither side ever goes back to waiting, and both follow the new ids', () => {
    const p = pairWithListener();
    p.room.rename('hosthost', 'newhosts');
    p.room.rename('guestgst', 'newguest');
    const seen = new Set<string>();
    p.run(N.silentAfterMs + 3000, () => { seen.add(`host:${p.host.status()}`); seen.add(`guest:${p.guest.status()}`); });
    expect(p.host.peerId()).toBe('newguest');
    expect(p.guest.peerId()).toBe('newhosts');
    expect(seen.has('host:waiting')).toBe(false);
    expect(seen.has('guest:waiting')).toBe(false);
  });
});
