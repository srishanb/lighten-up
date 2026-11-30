/**
 * QA final round, should-fix 1: on a slow machine (frames of about 67 to 108 ms) the scene's 8-step cap dropped world
 * time every frame without the resume rule firing, so moving ledges sat up to 95 px from where the other game showed
 * them until the one-second snap. Now a frame whose steps were capped sets the world time to the shared clock.
 * Checked at steady and uneven frame times of 50 to 150 ms: the slow side's moving ledge stays within a few px of the
 * shared-clock position, moves without jumps against its real motion, and the candle on it is never dropped.
 */
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { createFrameSim, type FrameSide } from './netplay-sim-frames';
import type { SimLedge } from './netplay-sim';

const H = G.player.height;
const FLOOR: SimLedge = { id: 'floor', x: 480, y: 1010, width: 960, height: 20 };
const mover = (periodMs: number): SimLedge => ({ id: 'm', x: 300, y: 800, width: 70, height: 16, type: 'moving', motion: { axis: 'x', distance: 60, periodMs } });
const ON_MOVER = { x: 300, y: 800 - 8 - H / 2 - 2 };

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (Math.imul(a, 1103515245) + 12345) >>> 0; return a / 4294967296; };
}

function slowGuest(frameMs: number, uneven: boolean, trial: number) {
  const random = seeded(100 + trial);
  const period = 3400 + trial * 700;
  const sim = createFrameSim([FLOOR, mover(period)], { host: { x: 700, y: 1000 - H / 2 }, guest: ON_MOVER },
    { delayMs: 40, jitterMs: 20, loss01: 0.03 }, 11 + trial, { host: () => 1000 / 60, guest: () => (uneven ? frameMs * (0.6 + 0.8 * random()) : frameMs) });
  sim.run(3000);
  expect(sim.guest.state.platformId).toBe('m');
  let maxOff = 0, maxJerk = 0, dropped = 0;
  let previous: { x: number; atMs: number } | null = null;
  sim.run(8000, (s: FrameSide) => {
    if (s !== sim.guest || !s.stepped) return;
    const placed = s.platforms.find((p) => p.id === 'm')!;
    const shared = sim.ledgeAt('m', s.lastStepShared);
    maxOff = Math.max(maxOff, Math.abs(placed.x - shared.x));
    if (previous) maxJerk = Math.max(maxJerk, Math.abs((placed.x - previous.x) - (shared.x - sim.ledgeAt('m', previous.atMs).x)));
    previous = { x: placed.x, atMs: s.lastStepShared };
    if (s.state.platformId !== 'm') dropped++;
  });
  return { maxOff, maxJerk, dropped, droppedFrames: sim.guest.dropped / sim.guest.frames };
}

describe('a slow machine keeps moving ledges where the other game shows them', () => {
  for (const frameMs of [50, 60, 70, 80, 90, 100, 108, 120, 150]) {
    for (const uneven of [false, true]) {
      it(`guest frames of ${frameMs} ms${uneven ? ' (+-40%)' : ''}: within a few px, no jumps, never dropped`, () => {
        for (let trial = 0; trial < 2; trial++) {
          const r = slowGuest(frameMs, uneven, trial);
          expect(r.maxOff).toBeLessThan(4);
          expect(r.maxJerk).toBeLessThan(4);
          expect(r.dropped).toBe(0);
        }
      });
    }
  }

  it('a frame fast enough for its steps never counts as dropped time (60 fps and 30 fps)', () => {
    for (const frameMs of [1000 / 60, 1000 / 30]) {
      const sim = createFrameSim([FLOOR, mover(4000)], { host: { x: 700, y: 1000 - H / 2 }, guest: ON_MOVER }, {}, 1, { host: () => 1000 / 60, guest: () => frameMs });
      sim.run(5000);
      expect(sim.guest.dropped).toBe(0);
    }
  });
});
