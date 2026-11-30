/**
 * A test harness like netplay-sim.ts, but each side has its own frame times (a slow or uneven machine), and each
 * frame is stepped the way the endless scene steps it: Phaser's delta smoothing (an average of the last 10 deltas, a
 * delta over 200 ms replaced by the last sane one), at most 8 physics steps a frame (time beyond is dropped and the
 * world clock told, `resumeNext`), and the world clock followed per step. A side can pause. Ported from QA's probe
 * (final round, simvar.mts). Not a test file itself; the netplay tests import it.
 */
import { GAME_CONFIG as G } from '../../config/game.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import type { PlatformData } from '../../shared/contracts/content';
import { createMemoryLink, type LinkConditions } from '../netplay/memory-transport';
import { createNetplaySession } from '../netplay/session';
import { createWorldTimeFollower, type WorldTimeFollower } from '../netplay/shared-clock';
import { createVersusClient, type VersusClient } from '../netplay/versus-client';
import { NO_CRUMBLE, type CrumbleState } from '../player/crumble';
import { createPlayer } from '../player/movement';
import type { PlatformBox, PlayerInput, PlayerState } from '../player/types';
import { stepWorld } from '../player/world-step';
import { platformsAt } from '../world/environment';
import type { SimLedge } from './netplay-sim';

export const STEP_MS = 1000 / G.stepHz;
/** The scene's cap (endless-scene.ts `MAX_STEPS_PER_FRAME`). */
const MAX_STEPS_PER_FRAME = 8;
const IDLE: PlayerInput = { left: false, right: false, jump: false };

export interface FrameSide {
  client: VersusClient;
  state: PlayerState;
  crumble: CrumbleState;
  worldMs: number;
  platforms: PlatformBox[];
  paused: boolean;
  /** Frames on which the world clock was told time was dropped, and frames run. */
  dropped: number;
  frames: number;
  /** The shared time of this side's latest step. */
  lastStepShared: number;
  input: (s: FrameSide) => PlayerInput;
  frameMs: () => number;
  nextAt: number;
  lastAt: number;
  history: number[];
  historyAt: number;
  clock: WorldTimeFollower;
  accumulatorMs: number;
  stepped: boolean;
}

export function createFrameSim(ledges: readonly SimLedge[], start: { host: { x: number; y: number }; guest: { x: number; y: number } },
  conditions: Partial<LinkConditions>, seed: number, frames: { host: () => number; guest: () => number }) {
  let t = 0;
  const now = (): number => t;
  const link = createMemoryLink(now, conditions, seed);
  const world: PlatformData[] = ledges.map((ledge) => ({ ...ledge, type: ledge.type ?? 'static' }));
  const common = { config: N, gravityY: G.gravityY, now, build: 'frames' };
  const hostSession = createNetplaySession({ ...common, role: 'host', transport: link.a, look: { candleSeed: 1 }, world: { seed: 42, walls: false } });
  const guestSession = createNetplaySession({ ...common, role: 'guest', transport: link.b, look: { candleSeed: 2 } });
  const side = (client: VersusClient, at: { x: number; y: number }, frameMs: () => number): FrameSide => ({
    client, state: { ...createPlayer(at.x, at.y), jumpLatch: false }, crumble: NO_CRUMBLE, worldMs: 0, platforms: platformsAt(world, 0),
    paused: false, dropped: 0, frames: 0, lastStepShared: 0, input: () => IDLE, frameMs, nextAt: 0, lastAt: 0,
    history: Array.from({ length: 10 }, () => 1000 / 60), historyAt: 0,
    clock: createWorldTimeFollower(N.worldTimeSlewMs, N.worldTimeSnapMs, N.worldTimeResumeGapMs), accumulatorMs: 0, stepped: false,
  });
  const host = side(createVersusClient(hostSession, G), start.host, frames.host);
  const guest = side(createVersusClient(guestSession, G), start.guest, frames.guest);

  function frame(s: FrameSide): void {
    let delta = t - s.lastAt;
    s.lastAt = t;
    if (delta > 200) delta = Math.min(s.history[s.historyAt]!, 200);
    s.history[s.historyAt] = delta;
    s.historyAt = (s.historyAt + 1) % s.history.length;
    delta = s.history.reduce((a, b) => a + b, 0) / s.history.length;
    const shared = s.client.session.nowMs();
    const wanted = s.accumulatorMs + delta;
    s.accumulatorMs = s.paused ? 0 : Math.min(wanted, STEP_MS * MAX_STEPS_PER_FRAME);
    if (!s.paused && wanted > STEP_MS * MAX_STEPS_PER_FRAME) { s.clock.resumeNext(); s.dropped++; }
    s.frames++;
    s.stepped = false;
    while (s.accumulatorMs >= STEP_MS) {
      s.accumulatorMs -= STEP_MS;
      const atMs = shared - s.accumulatorMs;
      const clock = s.clock.next(s.worldMs, STEP_MS, atMs);
      s.worldMs = clock.timeMs;
      s.lastStepShared = atMs;
      s.platforms = platformsAt(world, s.worldMs, clock.deltaMs);
      const keys = s.input(s);
      const before = s.client.beforeStep(s.state, atMs);
      const out = stepWorld(before.state, s.crumble, keys, s.platforms, [], G.view.width, G, STEP_MS, before.versus);
      s.client.afterStep(out.player, keys, s.crumble, out.crumble);
      s.state = out.player;
      s.crumble = out.crumble;
      s.stepped = true;
    }
    s.client.update(s.state, { charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: s === host ? 1 : 2 });
    s.crumble = s.client.takeWorld(s.crumble).crumble;
  }

  return {
    host, guest, world, now,
    /** Where a ledge of the world is at shared time `atMs` (what the other game shows). */
    ledgeAt(id: string, atMs: number): PlatformBox { return platformsAt(world.filter((l) => l.id === id), atMs)[0]!; },
    /** Advance `ms`; `onFrame(side)` after each side's frame. */
    run(ms: number, onFrame?: (s: FrameSide) => void): void {
      const end = t + ms;
      for (;;) {
        const next = Math.min(host.nextAt, guest.nextAt);
        if (next > end) { t = end; break; }
        t = next;
        for (const s of [host, guest]) if (s.nextAt === t) { frame(s); s.nextAt = t + s.frameMs(); onFrame?.(s); }
      }
    },
  };
}
