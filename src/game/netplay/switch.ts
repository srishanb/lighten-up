/**
 * The two-player switch in the URL (production builds too). Off when `mp` is absent or not valid, and then nothing
 * about the game changes and nothing touches the network.
 *
 *   `?mp=host`                 host a climb in a new room (a code is made; the page shows the link to send)
 *   `?mp=host&room=CODE`       host in that room (a reload keeps it)
 *   `?mp=join&room=CODE`       join that room
 *   `&local=1`                 two windows of one browser (BroadcastChannel, no network), as in phase A
 *   `&relay=ws://localhost:3035`  development builds only: use this relay instead of `relayUrl`
 *
 * Which connection: the relay when an address is known (`NETPLAY_CONFIG.relayUrl`, or the development override) and
 * `local` is not set; otherwise BroadcastChannel, so nothing breaks before the relay is deployed.
 * src/main.ts reads it and passes it to createGame.
 */
import { isRoomName } from './broadcast-transport';
import type { Role } from './protocol';
import { cryptoInt, makeRoomCode } from './room-code';

export interface NetplaySwitch {
  role: Role;
  room: string;
  /** The relay (two laptops) or BroadcastChannel (two windows of one browser). */
  via: 'relay' | 'local';
  /** The relay's address when `via` is `relay`. */
  relayUrl: string | null;
  /** The link the other player opens to join this room (shown to the host while it waits). */
  joinUrl: string;
  /** True when the code was made here (the URL had none): main.ts writes it into the address bar. */
  roomMade: boolean;
}

export interface SwitchOptions {
  /** A development build: the `relay` override is read. */
  dev: boolean;
  /** The configured relay address (`NETPLAY_CONFIG.relayUrl`); empty when not deployed. */
  relayUrl: string;
  /** This page's address without its query (`location.origin + location.pathname`), for the join link. */
  pageUrl: string;
  /** A random whole number below n (the browser's crypto by default). */
  randomInt: (n: number) => number;
}

/** A relay address the game accepts: `wss://host[:port]`, and in development also `ws://localhost` or `ws://127.0.0.1`. */
const SECURE_RELAY = /^wss:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/;
const LOCAL_RELAY = /^ws:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/?$/;
export const isRelayUrl = (url: string, dev: boolean): boolean => SECURE_RELAY.test(url) || (dev && LOCAL_RELAY.test(url));

/** The switch from a query string, or null (solo play). */
export function readNetplaySwitch(search: string, options: Partial<SwitchOptions> = {}): NetplaySwitch | null {
  const { dev = false, relayUrl = '', pageUrl = '', randomInt = cryptoInt } = options;
  const query = new URLSearchParams(search);
  const mode = query.get('mp');
  if (mode !== 'host' && mode !== 'join') return null;
  const given = query.get('room');
  // A host without a room gets a new code; a guest must be given one.
  const roomMade = mode === 'host' && given === null;
  const room = roomMade ? makeRoomCode(randomInt) : given ?? '';
  if (!isRoomName(room)) return null;
  const override = dev ? query.get('relay') ?? '' : '';
  const address = override && isRelayUrl(override, dev) ? override : isRelayUrl(relayUrl, false) ? relayUrl : '';
  const via = query.get('local') === '1' || address === '' ? 'local' : 'relay';
  const join = new URLSearchParams({ mp: 'join', room });
  if (via === 'local') join.set('local', '1');
  else if (override && address === override) join.set('relay', override);
  return { role: mode === 'host' ? 'host' : 'guest', room, via, relayUrl: via === 'relay' ? address : null, joinUrl: `${pageUrl}?${join.toString()}`, roomMade };
}

/**
 * Why a two-player link cannot be used, or null: `?mp=join` with no room, or a room code that is not valid. Without
 * `mp` (solo play) or with a usable link this is null. The game then plays alone and the status line says why.
 */
export function netplaySwitchProblem(search: string): 'missing-room' | 'bad-room' | null {
  const query = new URLSearchParams(search);
  const mode = query.get('mp');
  if (mode !== 'host' && mode !== 'join') return null;
  const room = query.get('room');
  if (room === null) return mode === 'join' ? 'missing-room' : null;
  return isRoomName(room) ? null : 'bad-room';
}
