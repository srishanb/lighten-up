/**
 * QA final round, should-fix 2: one test per cap that a flood relies on, each failing when its line is removed (tried
 * one by one on a scratch copy; see the agent report): `theirs` trimmed to `maxRemoteWax` in wax-claims.ts, `mine`
 * trimmed the same, `localClaims` limited to the newest 1,024, the per-frame wax budget in versus-client.ts, the
 * session's unread-event cap, the knock waiting cap in contact-arbiter.ts, and no received list spread into a call.
 * The flood here is spread over many frames, so no single cap hides another.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import { createContactArbiter } from '../netplay/contact-arbiter';
import { MAX_SYNC_WAX, PROTOCOL_VERSION, parseEnvelope, envelope, type NetEvent } from '../netplay/protocol';
import { createWaxClaims } from '../netplay/wax-claims';
import { createSim, type Sim } from './netplay-sim';

const FLOOR = { id: 'floor', x: 480, y: 500, width: 960, height: 24 };
const FLOOR_Y = 488 - G.player.height / 2;
const drop = (i: number): string => `e${1000 + Math.floor(i / 50)}:wax-s${i % 50}`;

function connected(): Sim {
  const sim = createSim([FLOOR], { host: { x: 400, y: FLOOR_Y }, guest: { x: 600, y: FLOOR_Y } }, {}, 4);
  sim.run(1500);
  expect(sim.host.client.session.status()).toBe('connected');
  return sim;
}
/** Send events to the host as the guest, the way a flooding page on the same channel could. */
function asGuest(sim: Sim) {
  const guestId = sim.host.client.session.peerId()!;
  let n = 0;
  return (event: NetEvent): void => {
    sim.link.b.send({ v: PROTOCOL_VERSION, from: guestId, to: '*', msg: { type: 'event', id: `cap-${n++}`, atMs: sim.host.client.session.nowMs(), event } });
  };
}

describe('wax claims stay bounded (wax-claims.ts)', () => {
  it('the other player\'s claims never exceed maxRemoteWax, over a long flood (the oldest are forgotten)', () => {
    const claims = createWaxClaims('host', 100);
    for (let i = 0; i < 1000; i++) expect(claims.onRemote(drop(i), i, 0)).toBe('hide');
    expect(claims.size().theirs).toBe(100);
  });

  it('this player\'s own claims never exceed it either', () => {
    const claims = createWaxClaims('host', 100);
    for (let i = 0; i < 1000; i++) claims.claimLocal(drop(i), i);
    expect(claims.size().mine).toBe(100);
  });

  it('a sync lists the newest 1,024 claims, so a run with more than 1,024 pickups still sends one the other side accepts', () => {
    const claims = createWaxClaims('host');
    for (let i = 0; i < 1500; i++) claims.claimLocal(drop(i), i);
    const listed = claims.localClaims();
    expect(listed.length).toBe(MAX_SYNC_WAX);
    expect(listed[listed.length - 1]).toEqual({ id: drop(1499), atMs: 1499 });
    const parsed = parseEnvelope(JSON.parse(JSON.stringify(envelope('h', 'g', { type: 'event', id: 'x', atMs: 1, event: { kind: 'sync', run: 0, wax: listed, crumble: [] } }))));
    expect(parsed.ok).toBe(true);
  });
});

describe('a flood spread over many frames stays bounded in the game (versus-client.ts, session.ts)', () => {
  it('per frame at most maxRemoteWax wax ids are taken, however many arrive', () => {
    const sim = connected();
    const send = asGuest(sim);
    // Five full syncs in one frame: 5,120 new drop ids.
    for (let m = 0; m < 5; m++) send({ kind: 'sync', run: 0, wax: Array.from({ length: MAX_SYNC_WAX }, (_, i) => ({ id: drop(m * MAX_SYNC_WAX + i), atMs: 1 })), crumble: [] });
    const before = sim.host.hidden.size;
    sim.run(1000 / 60);
    expect(sim.host.hidden.size - before).toBeLessThanOrEqual(N.maxRemoteWax);
  });

  it('over 40 frames of floods, the remembered claims stay at maxRemoteWax and the game keeps playing', () => {
    const sim = connected();
    const send = asGuest(sim);
    let next = 0;
    for (let frame = 0; frame < 40; frame++) {
      for (let m = 0; m < 2; m++) send({ kind: 'sync', run: 0, wax: Array.from({ length: MAX_SYNC_WAX }, () => ({ id: drop(next++), atMs: 1 })), crumble: [] });
      sim.run(1000 / 60);
      expect(sim.host.client.waxClaimCounts().theirs).toBeLessThanOrEqual(N.maxRemoteWax);
    }
    expect(sim.host.client.session.status()).toBe('connected');
  });

  it('the session keeps at most maxQueuedMessages unread events', () => {
    const sim = connected();
    const send = asGuest(sim);
    for (let i = 0; i < N.maxQueuedMessages * 4; i++) send({ kind: 'shove', dir: 1 });
    // One session update without the game reading its events.
    sim.host.client.session.update({ x: 400, y: FLOOR_Y, vx: 0, vy: 0, grounded: true, platformId: 'floor', charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 });
    expect(sim.host.client.session.takeEvents().length).toBe(N.maxQueuedMessages);
  });
});

describe('knocks waiting while the candle is not stepping stay bounded (contact-arbiter.ts)', () => {
  it('at most 16 knocks wait, however many arrive during a pause', () => {
    const arbiter = createContactArbiter(G.versus!, G.player, G.walkSpeed, 1000 / G.stepHz);
    for (let i = 0; i < 10_000; i++) arbiter.receive({ kind: 'knock', dvx: 1, dvy: 1 }, i, i);
    expect(arbiter.waitingKnocks()).toBe(16);
  });
});

describe('no list that came from the other player is spread into a call', () => {
  it('netplay/ has no `...` spread of an array into a call or push (a huge list would throw)', () => {
    const dir = join(__dirname, '..', 'netplay');
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name), 'utf8');
      // `push(...x)`, `Math.max(...x)`, `.apply(`, `concat(` on received data: none anywhere in netplay/.
      expect(text, name).not.toMatch(/\.push\(\s*\.\.\.|Math\.(max|min)\(\s*\.\.\.|\.apply\(|\.concat\(/);
    }
  });
});
