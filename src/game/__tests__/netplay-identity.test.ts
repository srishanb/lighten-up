/**
 * Phase B identity: through the relay, a message's sender is the relay's stamp, never the envelope's `from`. A third
 * party in the room (another connection) that writes the host's or the guest's id into its messages is heard as
 * itself, so QA's spoofed `bye`, `hello` and `join` (round 1 note 15, round 2 note 8) do nothing. Shown on an
 * in-process room that stamps senders like the relay does; the end-to-end test does the same through the real relay.
 * The same spoofs on an unstamped channel (BroadcastChannel) are shown for contrast: there the envelope decides.
 */
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import { envelope, type BodyState, type Message } from '../netplay/protocol';
import { createNetplaySession, type NetplaySession } from '../netplay/session';
import type { Delivery, Transport } from '../netplay/transport';

/** A room of in-process ends; `stamp` delivers each message with its sender's id, as the relay does. */
function createRoom(stamp: boolean) {
  const inboxes = new Map<string, Delivery[]>();
  const end = (id: string): Transport => {
    inboxes.set(id, []);
    return {
      send(data) {
        const copy: unknown = JSON.parse(JSON.stringify(data));
        for (const [other, inbox] of inboxes) if (other !== id) inbox.push({ data: copy, sender: stamp ? id : null });
      },
      receive() { const taken = inboxes.get(id)!; inboxes.set(id, []); return taken; },
      state: () => 'open',
      trouble: () => null,
      selfId: () => (stamp ? id : null),
      others: () => null,
      close() { inboxes.delete(id); },
    };
  };
  return { end };
}

const BODY: BodyState = { x: 100, y: 100, vx: 0, vy: 0, grounded: true, platformId: null, charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 };

function pair(stamp: boolean) {
  const clock = { t: 0 };
  const room = createRoom(stamp);
  const common = { config: N, gravityY: G.gravityY, now: () => clock.t, build: 'b1' };
  // Under the relay the ids are the relay's; on the unstamped channel they are the sessions' own (the same strings here).
  const host = createNetplaySession({ ...common, role: 'host', transport: room.end('hosthost'), look: { candleSeed: 1 }, world: { seed: 9, walls: false }, peerId: 'hosthost' });
  const guest = createNetplaySession({ ...common, role: 'guest', transport: room.end('guestgst'), look: { candleSeed: 2 }, peerId: 'guestgst' });
  const evil = room.end('evilevil');
  const evilHeard: Message[] = [];
  const frames = (n: number, also?: () => void): void => {
    for (let i = 0; i < n; i++) {
      clock.t += 1000 / 60; also?.(); host.update(BODY); guest.update(BODY);
      for (const { data } of evil.receive()) evilHeard.push((data as { msg: Message }).msg);
    }
  };
  frames(120);
  evilHeard.length = 0;
  return { host, guest, evil, frames, evilHeard };
}

const say = (evil: Transport, from: string, to: string, msg: Message): void => evil.send(envelope(from, to, msg));
const statuses = (host: NetplaySession, guest: NetplaySession): string => `${host.status()}/${guest.status()}`;

describe('through the relay a player can only speak as itself', () => {
  it('connects as before, and each side knows the other by its relay id', () => {
    const { host, guest } = pair(true);
    expect(statuses(host, guest)).toBe('connected/connected');
    expect(host.peerId()).toBe('guestgst');
    expect(guest.peerId()).toBe('hosthost');
  });

  it('a spoofed bye "from the guest" does not end the session', () => {
    const { host, guest, evil, frames } = pair(true);
    for (let i = 0; i < 3; i++) say(evil, 'guestgst', 'hosthost', { type: 'bye' });
    say(evil, 'hosthost', 'guestgst', { type: 'bye' });
    frames(30);
    expect(statuses(host, guest)).toBe('connected/connected');
  });

  it('a spoofed hello "from the host" with another build does not turn the guest away', () => {
    const { host, guest, evil, frames } = pair(true);
    say(evil, 'hosthost', 'guestgst', { type: 'hello', build: 'other', world: { seed: 1, walls: true }, look: { candleSeed: 5 } });
    say(evil, 'hosthost', '*', { type: 'hello', build: 'other', world: { seed: 1, walls: true }, look: { candleSeed: 5 } });
    frames(30);
    expect(statuses(host, guest)).toBe('connected/connected');
    expect(guest.refusedReason()).toBeNull();
    expect(guest.world()).toEqual({ seed: 9, walls: false });
  });

  it('a spoofed join "from the guest" is a third player asking, and is told the room is full', () => {
    const { host, guest, evil, frames, evilHeard } = pair(true);
    frames(60, () => {
      say(evil, 'guestgst', '*', { type: 'join', build: 'b1', look: { candleSeed: 7 } });
    });
    const refusedToEvil = evilHeard.filter((m) => m.type === 'refuse' && m.reason === 'full').length;
    expect(statuses(host, guest)).toBe('connected/connected');
    expect(host.peerId()).toBe('guestgst');
    expect(host.remoteLook()).toEqual({ candleSeed: 2 });
    // Its answers went to its own id; the real guest was never addressed with a refusal.
    expect(guest.refusedReason()).toBeNull();
    expect(refusedToEvil).toBeGreaterThan(0);
  });

  it('a spoofed state "from the host" does not move the host candle on the guest side', () => {
    const { host, guest, evil, frames } = pair(true);
    const before = guest.remote(guest.nowMs())?.body.x;
    frames(30, () => say(evil, 'hosthost', 'guestgst', { type: 'state', seq: 1e6, atMs: guest.nowMs(), body: { ...BODY, x: 300 } }));
    expect(guest.remote(guest.nowMs())?.body.x).toBe(before);
    expect(statuses(host, guest)).toBe('connected/connected');
  });
});

describe('for contrast: on an unstamped channel (BroadcastChannel) the envelope decides, as in phase A', () => {
  it('a spoofed bye from the guest id ends the host side', () => {
    const { host, evil, frames } = pair(false);
    say(evil, 'guestgst', 'hosthost', { type: 'bye' });
    frames(5);
    expect(host.status()).toBe('left');
  });
});
