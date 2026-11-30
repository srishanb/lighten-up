/**
 * The one place a two-player connection is made: from the URL switch to a transport and a session.
 *
 * Why its own file: solo play must never touch the network (binding rule 3; Decision D-38 makes the two-player mode
 * the only exception). Every road to a WebSocket goes through `createNetplayTransport`, which is only reached with a
 * switch that is on; with no switch there is no transport, no session and no socket (a test pins it).
 */
import type { NetplayConfig } from '../../config/netplay.config';
import { createBroadcastTransport } from './broadcast-transport';
import { messageLimits, type WorldOptions } from './protocol';
import { createNetplaySession, type NetplaySession } from './session';
import type { NetplaySwitch } from './switch';
import type { Transport } from './transport';
import { createWebSocketTransport, type SocketFactory } from './websocket-transport';
import type { GameConfig } from '../../shared/contracts/config';

/** The transport the switch asks for, or null (no switch, or this browser lacks what the local mode needs). */
export function createNetplayTransport(choice: NetplaySwitch | null | undefined, config: NetplayConfig, socket?: SocketFactory): Transport | null {
  if (!choice) return null;
  if (choice.via === 'relay' && choice.relayUrl) {
    return createWebSocketTransport({ relayUrl: choice.relayUrl, room: choice.room, config, ...(socket ? { socket } : {}) });
  }
  return createBroadcastTransport(choice.room);
}

export interface NetplaySessionInput {
  choice: NetplaySwitch | null | undefined;
  config: NetplayConfig;
  gameConfig: GameConfig;
  /** The world fingerprint (build-id.ts). */
  build: string;
  candleSeed: number;
  /** The host's world (the guest learns it from the host). */
  world: WorldOptions;
  socket?: SocketFactory;
}

/** The session for the endless climb, or undefined in solo play (and then nothing here has run). */
export function createNetplaySessionFor(input: NetplaySessionInput): NetplaySession | undefined {
  const { choice } = input;
  if (!choice) return undefined;
  const transport = createNetplayTransport(choice, input.config, input.socket);
  if (!transport) return undefined;
  return createNetplaySession({
    role: choice.role, transport, config: input.config, gravityY: input.gameConfig.gravityY, now: () => performance.now(),
    build: input.build, look: { candleSeed: input.candleSeed },
    world: choice.role === 'host' ? input.world : undefined,
    // Every number from the other side is bounded by this game's own rules.
    limits: messageLimits(input.gameConfig),
  });
}
