/**
 * End to end through the real relay: `server/relay` started as its own Node process on a local port, two simulated
 * games (netplay-sim.ts, the real physics and netplay code) connected by the game's relay transport over Node 22's
 * built-in WebSocket client. The scenarios run at once, each in its own room, so the file takes a few seconds:
 * handshake and states, shove, knock, head ride, wax race, crumbling ledge, a guest gone silent and back, a relay
 * restart mid-session, a third player refused, and a sender spoofing the host's id ignored.
 *
 * Skipped when the relay's dependencies are not installed (`cd server/relay && npm ci`), when this Node has no
 * WebSocket client, or when no local port can be had. The relay is started with RELAY_ALLOW_NO_ORIGIN=1 because
 * Node's WebSocket client sends no Origin header (a browser always does; the origin check has its own tests).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GAME_CONFIG } from '../../config/game.config';
import { NETPLAY_CONFIG } from '../../config/netplay.config';
import { envelope, PROTOCOL_VERSION } from '../netplay/protocol';
import type { Transport } from '../netplay/transport';
import { createWebSocketTransport, type Seat, type SeatStore } from '../netplay/websocket-transport';
import { createNetplaySession } from '../netplay/session';
import type { BodyState } from '../netplay/protocol';
import type { PlatformBox, PlayerInput } from '../player/types';
import { headId } from '../player/versus';
import { createSim, FRAME_MS, IDLE, type Sim } from './netplay-sim';

const RELAY_DIR = join(__dirname, '..', '..', '..', 'server', 'relay');
const ready = existsSync(join(RELAY_DIR, 'node_modules', 'ws')) && typeof globalThis.WebSocket === 'function';

const H = GAME_CONFIG.player.height;
const BW = GAME_CONFIG.player.width;
const FLOOR: PlatformBox = { id: 'floor', x: 480, y: 500, width: 960, height: 24 };
const FLOOR_Y = 488 - H / 2;
const CRUMBLY: PlatformBox = { id: 'c1', x: 200, y: 396, width: 80, height: 16, type: 'crumbling' };
const WORLD = [FLOOR, CRUMBLY];
const keys = (left: boolean, right: boolean, jump = false): PlayerInput => ({ left, right, jump });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

interface RelayProcess { port: number; child: ChildProcess; stop(): Promise<void> }

function startRelay(port: number, env: Record<string, string> = {}): Promise<RelayProcess> {
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: RELAY_DIR, env: { ...process.env, PORT: String(port), RELAY_ALLOW_NO_ORIGIN: '1', RELAY_MAX_CONNECTIONS_PER_ADDRESS: '100', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    child.once('exit', (code) => reject(new Error(`relay exited ${code}: ${out}`)));
    child.stdout!.on('data', (chunk: Buffer) => {
      out += String(chunk);
      if (out.includes('relay listening')) resolve({ port, child, stop: () => new Promise((done) => { child.once('exit', () => done()); child.kill('SIGTERM'); }) });
    });
    child.stderr!.on('data', (chunk: Buffer) => { out += String(chunk); });
  });
}

/** A transport with a mute switch: while muted nothing goes out and nothing comes in (a tab in the background). */
function mutable(inner: Transport): Transport & { mute(on: boolean): void } {
  let muted = false;
  return {
    send(data, options) { if (!muted) inner.send(data, options); },
    receive() { const got = inner.receive(); return muted ? [] : got; },
    state: () => inner.state(), trouble: () => inner.trouble(), selfId: () => inner.selfId(), others: () => inner.others(), close: () => inner.close(),
    mute(on) { muted = on; },
  };
}

let main: RelayProcess, spoofRelay: RelayProcess, restartRelay: RelayProcess;
let roomCount = 0;

beforeAll(async () => {
  if (!ready) return;
  [main, spoofRelay, restartRelay] = await Promise.all([
    freePort().then((p) => startRelay(p)),
    freePort().then((p) => startRelay(p, { RELAY_MAX_PLAYERS: '3' })),
    freePort().then((p) => startRelay(p)),
  ]);
}, 15_000);
afterAll(async () => { for (const relay of [main, spoofRelay, restartRelay]) await relay?.stop(); });

const transportTo = (port: number, room: string, seatStore?: SeatStore): Transport =>
  createWebSocketTransport({ relayUrl: `ws://127.0.0.1:${port}`, room, config: NETPLAY_CONFIG, ...(seatStore ? { seatStore } : {}) });

/** A pair of games in a fresh room of `port`'s relay, connected and settled. */
async function pairOn(port: number, start = { host: { x: 300, y: FLOOR_Y }, guest: { x: 700, y: FLOOR_Y } }) {
  const room = `E2E${++roomCount}`;
  const host = transportTo(port, room);
  const guest = mutable(transportTo(port, room));
  const sim = createSim(WORLD, start, {}, 1, { host, guest: () => guest });
  const connected = await runUntil(sim, () => sim.host.client.session.status() === 'connected' && sim.guest.client.session.status() === 'connected', 5000);
  expect(connected).toBe(true);
  await run(sim, 600);
  return { sim, room, host, guest };
}

/** Run frames in real time (one frame of game time per frame of real time, roughly). */
async function run(sim: Sim, ms: number, input?: (who: 'host' | 'guest', t: number) => PlayerInput, each?: () => void): Promise<void> {
  const end = sim.nowMs() + ms;
  while (sim.nowMs() < end) { sim.run(FRAME_MS, input, each); await sleep(FRAME_MS); }
}
async function runUntil(sim: Sim, done: () => boolean, ms: number, input?: (who: 'host' | 'guest', t: number) => PlayerInput): Promise<boolean> {
  const end = sim.nowMs() + ms;
  while (sim.nowMs() < end) { if (done()) return true; sim.run(FRAME_MS, input); await sleep(FRAME_MS); }
  return done();
}

describe.skipIf(!ready).concurrent('two games through the real relay', () => {
  it('connect, exchange states, and each knows the other by the relay id', async () => {
    const { sim, host, guest } = await pairOn(main.port);
    expect(host.selfId()).toMatch(/^[a-z0-9]{8}$/);
    expect(sim.host.client.session.peerId()).toBe(guest.selfId());
    expect(sim.guest.client.session.peerId()).toBe(host.selfId());
    const shown = sim.guest.client.session.remote(sim.guest.client.session.nowMs())!;
    expect(Math.abs(shown.body.x - sim.host.state.x)).toBeLessThan(1);
    expect(sim.host.client.session.stats().receivedStates).toBeGreaterThan(10);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a shove pushes the standing host on both screens', async () => {
    const { sim } = await pairOn(main.port, { host: { x: 450, y: FLOOR_Y }, guest: { x: 390, y: FLOOR_Y } });
    const hostStart = sim.host.state.x;
    await run(sim, 1200, (who) => (who === 'guest' ? keys(false, true) : IDLE));
    await run(sim, 600);
    expect(sim.host.state.x - hostStart).toBeGreaterThan(GAME_CONFIG.versus!.shoveSpeed01 * GAME_CONFIG.walkSpeed * 0.5);
    const shown = sim.guest.client.session.remote(sim.guest.client.session.nowMs())!;
    expect(Math.abs(shown.body.x - sim.host.state.x)).toBeLessThan(2);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a knock in the air is taken once by each candle', async () => {
    const { sim } = await pairOn(main.port, { host: { x: 400, y: FLOOR_Y }, guest: { x: 560, y: FLOOR_Y } });
    const t0 = sim.nowMs();
    await run(sim, 1500, (who, t) => {
      const local = t - t0;
      const toward = who === 'host' ? keys(false, true) : keys(true, false);
      return local < 250 ? { ...toward, jump: true } : local < 900 ? toward : IDLE;
    });
    expect(sim.host.client.knocksTaken()).toBe(1);
    expect(sim.guest.client.knocksTaken()).toBe(1);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a candle that jumps onto the other stands on its head on both screens', async () => {
    const { sim } = await pairOn(main.port, { host: { x: 480, y: FLOOR_Y }, guest: { x: 480 - BW - 1, y: FLOOR_Y } });
    const t0 = sim.nowMs();
    await run(sim, 1200, (who, t) => {
      const local = t - t0;
      if (who !== 'guest') return IDLE;
      return local < 300 ? keys(false, false, true) : local < 420 ? IDLE : local < 880 ? keys(false, true) : IDLE;
    });
    expect(sim.guest.state.platformId).toBe(headId('host'));
    expect(sim.host.client.otherBody(sim.host.client.session.nowMs(), sim.host.state)!.ridesMe).toBe(true);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a wax drop both reach for has one winner, and a crumbling ledge falls on both sides', async () => {
    const { sim } = await pairOn(main.port, { host: { x: 200, y: 300 }, guest: { x: 700, y: FLOOR_Y } });
    sim.host.client.waxTaken('e1:wax-p1');
    sim.guest.client.waxTaken('e1:wax-p1');
    let hostFell: number | null = null, guestFell: number | null = null;
    await run(sim, 1800, undefined, () => {
      if (hostFell === null && sim.host.crumble.get('c1')?.goneMs != null) hostFell = sim.host.client.session.nowMs();
      if (guestFell === null && sim.guest.crumble.get('c1')?.goneMs != null) guestFell = sim.guest.client.session.nowMs();
    });
    expect([...sim.host.revoked, ...sim.guest.revoked]).toEqual(['e1:wax-p1']);
    expect(sim.host.hidden.has('e1:wax-p1') !== sim.guest.hidden.has('e1:wax-p1')).toBe(true);
    expect(hostFell).not.toBeNull();
    expect(guestFell).not.toBeNull();
    expect(Math.abs(guestFell! - hostFell!)).toBeLessThan(40 + NETPLAY_CONFIG.resendMs);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a guest gone silent fades out on the host, and is back when heard again', async () => {
    const { sim, guest } = await pairOn(main.port);
    guest.mute(true);
    const left = await runUntil(sim, () => sim.host.client.session.status() === 'left', NETPLAY_CONFIG.silentAfterMs + 1500);
    expect(left).toBe(true);
    guest.mute(false);
    const back = await runUntil(sim, () => sim.host.client.session.status() === 'connected' && sim.host.client.session.resumed(), 3000);
    expect(back).toBe(true);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 20_000);

  it('a guest that reloads 10 times in 20 s (keeping its seat for the tab) is back and re-paired within seconds, never refused', async () => {
    const room = `E2E${++roomCount}`;
    const tab = { value: null as Seat | null };
    const store: SeatStore = { load: () => tab.value, save: (seat) => { tab.value = seat; } };
    const body: BodyState = { x: 100, y: 100, vx: 0, vy: 0, grounded: true, platformId: null, charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 };
    const common = { config: NETPLAY_CONFIG, gravityY: GAME_CONFIG.gravityY, now: () => performance.now(), build: 'b' };
    const host = createNetplaySession({ ...common, role: 'host', transport: transportTo(main.port, room), look: { candleSeed: 1 }, world: { seed: 3, walls: false } });
    let guestTransport = transportTo(main.port, room, store);
    let guest = createNetplaySession({ ...common, role: 'guest', transport: guestTransport, look: { candleSeed: 2 } });
    const frames = async (ms: number): Promise<void> => { const end = performance.now() + ms; while (performance.now() < end) { host.update(body); guest.update(body); await sleep(FRAME_MS); } };
    const paired = async (ms: number): Promise<number> => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (host.status() === 'connected' && guest.status() === 'connected') return performance.now() - t0; await frames(50); } return Number.POSITIVE_INFINITY; };
    expect(await paired(5000)).toBeLessThan(5000);
    const firstId = guestTransport.selfId();
    const troubles = new Set<string>();
    for (let i = 0; i < 10; i++) {
      if (i % 2 === 0) guest.close(); else guestTransport.close(); // half of them without a goodbye
      guestTransport = transportTo(main.port, room, store);
      guest = createNetplaySession({ ...common, role: 'guest', transport: guestTransport, look: { candleSeed: 2 } });
      for (let t = 0; t < 2000; t += 100) { await frames(100); const trouble = guestTransport.trouble(); if (trouble) troubles.add(trouble); if (guest.status() === 'refused') troubles.add('refused'); }
    }
    expect(await paired(5000)).toBeLessThan(5000);
    expect([...troubles]).toEqual([]);
    expect(guestTransport.selfId()).toBe(firstId);
    host.close(); guest.close();
  }, 40_000);

  it('a third player is refused by the relay with "room full"', async () => {
    const { sim, room } = await pairOn(main.port);
    const third = transportTo(main.port, room);
    const start = Date.now();
    while (third.trouble() !== 'full' && Date.now() - start < 3000) { sim.run(FRAME_MS); third.receive(); await sleep(FRAME_MS); }
    expect(third.trouble()).toBe('full');
    expect(third.state()).toBe('connecting');
    expect(sim.host.client.session.status()).toBe('connected');
    third.close();
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a third connection writing the host id into its messages is heard as itself: bye, hello and state do nothing', async () => {
    const { sim, room, host } = await pairOn(spoofRelay.port);
    const evil = transportTo(spoofRelay.port, room);
    await runUntil(sim, () => evil.state() === 'open', 3000);
    const hostId = host.selfId()!, guestId = sim.host.client.session.peerId()!;
    for (let i = 0; i < 5; i++) {
      evil.send(envelope(hostId, guestId, { type: 'bye' }));
      evil.send(envelope(guestId, hostId, { type: 'bye' }));
      evil.send(envelope(hostId, '*', { type: 'hello', build: 'other', world: { seed: 1, walls: true }, look: { candleSeed: 9 } }));
      evil.send(envelope(hostId, guestId, { type: 'state', seq: 1e6, atMs: 0, body: { x: 900, y: 0, vx: 0, vy: 0, grounded: true, platformId: null, charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 } }));
    }
    await run(sim, 800, undefined, () => evil.receive());
    expect(sim.host.client.session.status()).toBe('connected');
    expect(sim.guest.client.session.status()).toBe('connected');
    expect(sim.guest.client.session.refusedReason()).toBeNull();
    evil.close();
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 15_000);

  it('a relay restart mid-session: both reconnect under new ids, know each other by their tokens and carry on', async () => {
    const { sim, host, guest } = await pairOn(restartRelay.port);
    const ids = [host.selfId(), guest.selfId()];
    // A drop the host took before the restart stays taken on the guest side afterwards (the same player, not a new one).
    sim.host.client.waxTaken('e2:wax-p1');
    await run(sim, 400);
    expect(sim.guest.hidden.has('e2:wax-p1')).toBe(true);
    const port = restartRelay.port;
    let sawReconnecting = false;
    await restartRelay.stop();
    await run(sim, 300, undefined, () => { if (host.trouble() === 'reconnecting' || guest.trouble() === 'reconnecting') sawReconnecting = true; });
    restartRelay = await startRelay(port);
    const statesBefore = sim.guest.client.session.stats().receivedStates;
    const back = await runUntil(sim, () => host.state() === 'open' && guest.state() === 'open', 10_000);
    expect(back).toBe(true);
    expect(sawReconnecting).toBe(true);
    // The new relay knows no seat: new ids. The games find each other again by the tokens in their handshake.
    expect(host.selfId()).not.toBe(ids[0]);
    expect(guest.selfId()).not.toBe(ids[1]);
    const carriedOn = await runUntil(sim, () => sim.host.client.session.status() === 'connected' && sim.guest.client.session.status() === 'connected'
      && sim.guest.client.session.stats().receivedStates > statesBefore + 10, 6000);
    expect(carriedOn).toBe(true);
    const shown = sim.guest.client.session.remote(sim.guest.client.session.nowMs())!;
    expect(Math.abs(shown.body.x - sim.host.state.x)).toBeLessThan(2);
    expect(sim.host.client.session.peerId()).toBe(guest.selfId());
    expect(sim.guest.client.session.peerId()).toBe(host.selfId());
    expect(sim.guest.hidden.has('e2:wax-p1')).toBe(true);
    sim.host.client.session.close(); sim.guest.client.session.close();
  }, 25_000);
});
