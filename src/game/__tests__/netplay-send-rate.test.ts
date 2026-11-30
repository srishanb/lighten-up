/**
 * QA round 2, note 9: at an exact 60 fps three frames add up to a hair under 50 ms, so states went out at 16.7 Hz,
 * not the configured 20. Now they go at `sendHz` (give or take a frame's slack) at 60, 120 and 144 fps.
 */
import { describe, expect, it } from 'vitest';
import { GAME_CONFIG as G } from '../../config/game.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import { createMemoryLink } from '../netplay/memory-transport';
import type { BodyState } from '../netplay/protocol';
import { createNetplaySession } from '../netplay/session';

const BODY: BodyState = { x: 100, y: 100, vx: 0, vy: 0, grounded: true, platformId: null, charging: false, charge01: 0, aim: 0, fuel01: 1, out: false, candleSeed: 1, run: 0 };

describe('states go out at sendHz', () => {
  for (const fps of [60, 120, 144]) {
    it(`at ${fps} fps the host sends about ${N.sendHz} states a second`, () => {
      const clock = { t: 0 };
      const link = createMemoryLink(() => clock.t);
      const common = { config: N, gravityY: G.gravityY, now: () => clock.t, build: 'b' };
      const host = createNetplaySession({ ...common, role: 'host', transport: link.a, look: { candleSeed: 1 }, world: { seed: 1, walls: false } });
      const guest = createNetplaySession({ ...common, role: 'guest', transport: link.b, look: { candleSeed: 2 } });
      const frames = (seconds: number): void => { for (let i = 0; i < seconds * fps; i++) { clock.t += 1000 / fps; host.update(BODY); guest.update(BODY); } };
      frames(2);
      expect(host.status()).toBe('connected');
      const before = host.stats().sentStates;
      frames(10);
      const hz = (host.stats().sentStates - before) / 10;
      expect(hz).toBeGreaterThanOrEqual(N.sendHz - 0.2);
      expect(hz).toBeLessThanOrEqual(N.sendHz * 1.05);
    });
  }
});
