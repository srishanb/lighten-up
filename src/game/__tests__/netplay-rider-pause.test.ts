/**
 * QA final round, note 6: a rider on the head of a candle that stands on a moving ledge fell off in 2 or 3 of 6
 * trials when the carrier paused for 0.7 to 1 s. On resume the carrier's ledge is set to the shared clock at once and
 * carries it there in one step; on the rider's screen the head then moves faster than one step may carry a rider.
 * Now a head moved by its own ledge (same ledge, same run, standing at both steps) is carried at most the usual
 * limit a step until caught up, so the rider stays on. A real teleport (a restart, a snap) still carries nobody.
 */
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { teleportPlayer } from '../player/movement';
import { headId } from '../player/versus';
import { createFrameSim } from './netplay-sim-frames';
import type { SimLedge } from './netplay-sim';

const H = G.player.height;
const FLOOR: SimLedge = { id: 'floor', x: 480, y: 1010, width: 960, height: 20 };
const mover = (periodMs: number): SimLedge => ({ id: 'm', x: 300, y: 800, width: 90, height: 16, type: 'moving', motion: { axis: 'x', distance: 60, periodMs } });

function riderStays(pauseMs: number, trial: number): boolean | null {
  const sim = createFrameSim([FLOOR, mover(3400 + trial * 400)], { host: { x: 300, y: 792 - H / 2 - 2 }, guest: { x: 700, y: 1000 - H / 2 } },
    { delayMs: 40, jitterMs: 20, loss01: 0.03 }, 31 + trial, { host: () => 1000 / 60, guest: () => 1000 / 60 });
  sim.run(2500);
  // The guest is dropped onto the host's head, and rides it while the host stands on the moving ledge.
  sim.guest.state = { ...teleportPlayer(sim.host.state.x, sim.host.state.y - H - 6), jumpLatch: false };
  sim.run(1500);
  if (sim.guest.state.platformId !== headId('host') || sim.host.state.platformId !== 'm') return null;
  sim.host.paused = true;
  sim.run(pauseMs);
  sim.host.paused = false;
  let stayed = true;
  sim.run(6000, (s) => { if (s === sim.guest && s.state.platformId !== headId('host')) stayed = false; });
  return stayed;
}

describe('a rider stays on a head whose candle stands on a moving ledge and pauses', () => {
  for (const pauseMs of [300, 600, 700, 800, 900, 990]) {
    it(`carrier paused ${pauseMs} ms: the rider stays on in every trial`, () => {
      const results = [0, 1, 2, 3, 4, 5].map((trial) => riderStays(pauseMs, trial));
      expect(results.filter((r) => r !== null).length).toBe(6);
      expect(results.every((r) => r === true)).toBe(true);
    });
  }
});
