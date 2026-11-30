/**
 * The messages two games exchange in the two-player climb, and the check every received message goes through.
 *
 * Why a check: a message comes from another window or (in phase B) another machine, so it can be anything. Each
 * one is parsed into a typed message or dropped; nothing else in netplay/ ever reads raw data. Every message is
 * plain data (numbers, strings, booleans, arrays, plain objects) so it survives `structuredClone` and JSON alike.
 * Every envelope carries the protocol version: a game that does not speak this version is refused politely.
 *
 * Bounds: every number that arrives is read through one table (`messageLimits`), keyed by where it sits in the
 * message (`state.body.x`, `event.knock.dvx`, ...). A number that is not finite drops the message; a finite one is
 * clamped to the same limits the local rules use (a knock to `versus.knock.maxImpulse`, a position to the world, a
 * speed to the fastest a candle can go). A list longer than its limit drops the message. The protocol test walks a
 * sample of every message and fails if a number has no row in the table, so a new field cannot skip the check.
 */
import { ENDLESS_CONFIG } from '../../config/endless.config';
import { GAME_CONFIG } from '../../config/game.config';
import type { GameConfig } from '../../shared/contracts/config';

/**
 * Bump when a message changes shape or meaning. Two games with different versions do not play together.
 * 2: bounded fields, the `sync` event, handshake resends, a knock stamped with its contact time.
 * 3: phase B (the relay): a sender is who the relay says, a hello is ignored past the handshake, states are rounded.
 * 4: a player token in `join` and `hello` (the two games know each other again after the relay gives new ids), and a
 *    state sent as a short array (`toWire`): field names were about 45% of a state's bytes.
 */
export const PROTOCOL_VERSION = 4;

export type Role = 'host' | 'guest';

/** What makes the world: the same values give the same climb on both sides. */
export interface WorldOptions {
  seed: number;
  /** The wall prototype (`?walls=1`) changes the chunks, so it is part of the world. */
  walls: boolean;
}

/** How a player's candle looks to the other player. */
export interface CandleLook { candleSeed: number }

/** One player's candle at one moment: enough to draw it and to make it a solid body. */
export interface BodyState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  grounded: boolean;
  platformId: string | null;
  charging: boolean;
  /** 0..1 of a full charge, for the drawing. */
  charge01: number;
  /** Direction held (-1, 0, 1), for the drawing. */
  aim: -1 | 0 | 1;
  fuel01: number;
  /** True once its flame has gone out (its run is over). */
  out: boolean;
  candleSeed: number;
  /** Standing on a head: how far right of that head's centre (px), so the other side draws it on the real head. */
  rideOffsetX?: number;
  /** Which run of this player it is (each restart adds one). */
  run: number;
}

/** What outlives one message: the drops this player took in its run, and the crumbling ledges it has running. */
export interface WorldSync {
  run: number;
  /** Drops this player took in this run, with the shared time it took each. */
  wax: { id: string; atMs: number }[];
  /** Crumbling ledges this player's game has running, with the shared time each started. */
  crumble: { id: string; startedMs: number }[];
}

/**
 * Things that happen once, sent reliably (resent until acknowledged) and applied once. A knock's event time is
 * the shared time of the contact. `sync` goes out after every (re)connection.
 */
export type NetEvent =
  | { kind: 'shove'; dir: -1 | 1 }
  | { kind: 'knock'; dvx: number; dvy: number }
  | { kind: 'crumble'; ledgeId: string }
  | { kind: 'wax'; dropId: string; run: number }
  | { kind: 'run_reset'; run: number }
  | ({ kind: 'sync' } & WorldSync);

/** Why two games do not play together: another version, a full room, or a handshake that never finished. */
export type RefuseReason = 'version' | 'full' | 'timeout';

export type Message =
  /** `token`: this page's random player token, so the other game can tell the same player under a new relay id. */
  | { type: 'join'; build: string; look: CandleLook; token?: string }
  | { type: 'hello'; build: string; world: WorldOptions; look: CandleLook; token?: string }
  | { type: 'welcome'; look: CandleLook }
  | { type: 'refuse'; reason: 'version' | 'full' }
  | { type: 'ping'; t0: number }
  | { type: 'pong'; t0: number; hostMs: number }
  | { type: 'state'; seq: number; atMs: number; body: BodyState }
  | { type: 'event'; id: string; atMs: number; event: NetEvent }
  | { type: 'ack'; ids: string[] }
  | { type: 'bye' };

/** What goes over a transport: who sent it, to whom (`*` before the two have met), and the message. */
export interface Envelope { v: number; from: string; to: string; msg: Message }

/** A parsed envelope, or why it was dropped. A wrong version still says who sent it, so it can be refused. */
export type Parsed = { ok: true; envelope: Envelope } | { ok: false; reason: 'malformed' } | { ok: false; reason: 'version'; from: string; type: string };

/** Every bounded field: numbers by their place in a message, list lengths with a `#`. */
export const LIMITED_FIELDS = [
  'join.look.candleSeed', 'hello.look.candleSeed', 'hello.world.seed', 'welcome.look.candleSeed',
  'ping.t0', 'pong.t0', 'pong.hostMs',
  'state.seq', 'state.atMs', 'state.body.x', 'state.body.y', 'state.body.vx', 'state.body.vy', 'state.body.charge01',
  'state.body.fuel01', 'state.body.candleSeed', 'state.body.rideOffsetX', 'state.body.run', 'state.body.aim',
  'event.atMs', 'event.shove.dir', 'event.knock.dvx', 'event.knock.dvy', 'event.wax.run', 'event.run_reset.run',
  'event.sync.run', 'event.sync.wax.atMs', 'event.sync.crumble.startedMs',
  'event.wax.dropId.chunk', 'event.sync.wax.id.chunk',
  'ack.ids#', 'event.sync.wax#', 'event.sync.crumble#',
] as const;
export type LimitedField = (typeof LIMITED_FIELDS)[number];

/** A field's bounds: a number is clamped into [min, max] (and made whole when `int`); a list longer than `max` is dropped. */
export interface Limit { min: number; max: number; int?: boolean }
export type MessageLimits = Record<LimitedField, Limit>;

/** Largest shared or local time accepted (ms): about 30 years of `performance.now`. */
const MAX_TIME_MS = 1e12;
/** Highest a candle can be (px, y grows downward): far above the sky, as the endless climb has no top. */
const MIN_Y = -1e9;
const UINT32: Limit = { min: 0, max: 4294967295, int: true };

/** The bounds for a game with this config: the same numbers its own rules use. */
export function messageLimits(game: GameConfig): MessageLimits {
  const half = game.player.width / 2;
  const impulse = game.versus?.knock.maxImpulse ?? 0;
  const fastest = Math.max(game.walkSpeed, game.jump.maxSpeed, game.falling?.speedX ?? 0, game.ledgeKinds?.bounce.maxLaunchSpeed ?? 0);
  const time: Limit = { min: 0, max: MAX_TIME_MS };
  const run: Limit = { min: 0, max: 1e9, int: true };
  const chunk: Limit = { min: 0, max: Math.floor(-MIN_Y / ENDLESS_CONFIG.chunkHeightPx), int: true };
  return {
    'join.look.candleSeed': UINT32, 'hello.look.candleSeed': UINT32, 'hello.world.seed': UINT32, 'welcome.look.candleSeed': UINT32,
    'ping.t0': time, 'pong.t0': time, 'pong.hostMs': time,
    'state.seq': { min: 0, max: 2 ** 31, int: true },
    'state.atMs': time,
    // Inside the world's side edges, as clampToWalls keeps a candle; from far above the sky down to well below the ground.
    'state.body.x': { min: half, max: game.view.width - half },
    'state.body.y': { min: MIN_Y, max: 1e6 },
    // The fastest a candle moves on its own, plus one knock. Falls are unbounded in height, so a fall's speed is
    // allowed up to what a 100,000 px fall reaches.
    'state.body.vx': { min: -(fastest + impulse), max: fastest + impulse },
    'state.body.vy': { min: -(fastest + impulse), max: Math.sqrt(2 * game.gravityY * 100_000) },
    'state.body.charge01': { min: 0, max: 1 }, 'state.body.fuel01': { min: 0, max: 1 },
    'state.body.candleSeed': UINT32,
    'state.body.rideOffsetX': { min: -game.player.width, max: game.player.width },
    'state.body.run': run,
    // Directions: whole numbers from -1 to 1 (a shove has no 0).
    'state.body.aim': { min: -1, max: 1, int: true }, 'event.shove.dir': { min: -1, max: 1, int: true },
    'event.atMs': time,
    'event.knock.dvx': { min: -impulse, max: impulse }, 'event.knock.dvy': { min: -impulse, max: impulse },
    'event.wax.run': run, 'event.run_reset.run': run, 'event.sync.run': run,
    'event.sync.wax.atMs': time, 'event.sync.crumble.startedMs': time,
    // A drop's chunk: from the ground up to as high as `state.body.y` reaches (the world is endless, so nothing nearer is known).
    'event.wax.dropId.chunk': chunk, 'event.sync.wax.id.chunk': chunk,
    'ack.ids#': { min: 0, max: 256 }, 'event.sync.wax#': { min: 0, max: MAX_SYNC_WAX }, 'event.sync.crumble#': { min: 0, max: 256 },
  };
}

/** Most drops one `sync` lists (and so the most of this player's claims it sends: the newest). */
export const MAX_SYNC_WAX = 1024;

const DEFAULT_LIMITS = messageLimits(GAME_CONFIG);

const MAX_ID = 64;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown, max = MAX_ID): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const bool = (value: unknown): value is boolean => typeof value === 'boolean';

/** Read every number through its row of the table; null drops the message. */
function reader(limits: MessageLimits) {
  return {
    num(value: unknown, field: LimitedField): number | null {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      const limit = limits[field];
      const clamped = Math.max(limit.min, Math.min(limit.max, value));
      return limit.int ? Math.floor(clamped) : clamped;
    },
    list(value: unknown, field: LimitedField): unknown[] | null {
      return Array.isArray(value) && value.length <= limits[field].max ? value : null;
    },
  };
}
type Reader = ReturnType<typeof reader>;

/**
 * A wax drop id the generator can make: `e<chunk>:wax-<where>` (endless-wax ids, generator.ts). Anything else names no
 * drop of this world, and a chunk beyond the table's limit is beyond any climb, so the message is refused. A drop in
 * a chunk this game has not built yet is still accepted (the other player may be far above), so honest claims stand.
 */
const WAX_ID = /^e(\d{1,9}):wax-[a-z]{1,8}\d{0,6}$/;
function waxId(r: Reader, value: unknown, field: LimitedField): string | null {
  if (!str(value)) return null;
  const match = WAX_ID.exec(value);
  if (!match) return null;
  const chunk = Number(match[1]);
  return r.num(chunk, field) === chunk ? value : null;
}

const look = (r: Reader, value: unknown, field: LimitedField): CandleLook | null => {
  const seed = isObject(value) ? r.num(value.candleSeed, field) : null;
  return seed === null ? null : { candleSeed: seed };
};

function world(r: Reader, value: unknown): WorldOptions | null {
  if (!isObject(value) || !bool(value.walls)) return null;
  const seed = r.num(value.seed, 'hello.world.seed');
  return seed === null ? null : { seed, walls: value.walls };
}

/** The flags of a state on the wire: bit 0 grounded, bit 1 charging, bit 2 out. */
const FLAG_GROUNDED = 1, FLAG_CHARGING = 2, FLAG_OUT = 4;

/**
 * A state's body as sent: `[x, y, vx, vy, flags, platformId, charge01, aim, fuel01, candleSeed, run]`, plus
 * `rideOffsetX` at the end while riding. Every number in it is read through its row of the table, as before.
 */
function body(r: Reader, value: unknown): BodyState | null {
  if (!Array.isArray(value) || (value.length !== 11 && value.length !== 12)) return null;
  const [rawX, rawY, rawVx, rawVy, flags, platformId, rawCharge, rawAim, rawFuel, rawSeed, rawRun, rawRide] = value as unknown[];
  if (!Number.isInteger(flags) || (flags as number) < 0 || (flags as number) > 7 || !(platformId === null || str(platformId))) return null;
  const f = flags as number;
  const aim = r.num(rawAim, 'state.body.aim');
  if (aim === null) return null;
  const x = r.num(rawX, 'state.body.x'), y = r.num(rawY, 'state.body.y');
  const vx = r.num(rawVx, 'state.body.vx'), vy = r.num(rawVy, 'state.body.vy');
  const charge01 = r.num(rawCharge, 'state.body.charge01'), fuel01 = r.num(rawFuel, 'state.body.fuel01');
  const candleSeed = r.num(rawSeed, 'state.body.candleSeed'), run = r.num(rawRun, 'state.body.run');
  if (x === null || y === null || vx === null || vy === null || charge01 === null || fuel01 === null || candleSeed === null || run === null) return null;
  let rideOffsetX: number | undefined;
  if (value.length === 12) {
    const offset = r.num(rawRide, 'state.body.rideOffsetX');
    if (offset === null) return null;
    rideOffsetX = offset;
  }
  return { x, y, vx, vy, grounded: (f & FLAG_GROUNDED) !== 0, platformId: platformId as string | null, charging: (f & FLAG_CHARGING) !== 0, charge01,
    aim: aim as -1 | 0 | 1, fuel01, out: (f & FLAG_OUT) !== 0, candleSeed, run, ...(rideOffsetX !== undefined ? { rideOffsetX } : {}) };
}

function sync(r: Reader, value: Record<string, unknown>): NetEvent | null {
  const run = r.num(value.run, 'event.sync.run');
  const waxList = r.list(value.wax, 'event.sync.wax#'), crumbleList = r.list(value.crumble, 'event.sync.crumble#');
  if (run === null || !waxList || !crumbleList) return null;
  const wax: WorldSync['wax'] = [];
  for (const item of waxList) {
    if (!isObject(item)) return null;
    const id = waxId(r, item.id, 'event.sync.wax.id.chunk');
    const atMs = r.num(item.atMs, 'event.sync.wax.atMs');
    if (id === null || atMs === null) return null;
    wax.push({ id, atMs });
  }
  const crumble: WorldSync['crumble'] = [];
  for (const item of crumbleList) {
    if (!isObject(item) || !str(item.id)) return null;
    const startedMs = r.num(item.startedMs, 'event.sync.crumble.startedMs');
    if (startedMs === null) return null;
    crumble.push({ id: item.id, startedMs });
  }
  return { kind: 'sync', run, wax, crumble };
}

function netEvent(r: Reader, value: unknown): NetEvent | null {
  if (!isObject(value)) return null;
  switch (value.kind) {
    case 'shove': { const d = r.num(value.dir, 'event.shove.dir'); return d === 1 || d === -1 ? { kind: 'shove', dir: d } : null; }
    case 'knock': {
      const dvx = r.num(value.dvx, 'event.knock.dvx'), dvy = r.num(value.dvy, 'event.knock.dvy');
      return dvx === null || dvy === null ? null : { kind: 'knock', dvx, dvy };
    }
    case 'crumble': return str(value.ledgeId) ? { kind: 'crumble', ledgeId: value.ledgeId } : null;
    case 'wax': {
      const run = r.num(value.run, 'event.wax.run'), dropId = waxId(r, value.dropId, 'event.wax.dropId.chunk');
      return dropId !== null && run !== null ? { kind: 'wax', dropId, run } : null;
    }
    case 'run_reset': { const run = r.num(value.run, 'event.run_reset.run'); return run === null ? null : { kind: 'run_reset', run }; }
    case 'sync': return sync(r, value);
    default: return null;
  }
}

/** A player token: 8 to 32 lowercase letters and digits; '' when absent; null (drop the message) when malformed. */
const TOKEN = /^[a-z0-9]{8,32}$/;
const token = (value: unknown): string | null => (value === undefined ? '' : typeof value === 'string' && TOKEN.test(value) ? value : null);

function message(r: Reader, value: unknown): Message | null {
  if (!isObject(value)) return null;
  switch (value.type) {
    case 'join': {
      const l = look(r, value.look, 'join.look.candleSeed'), t = token(value.token);
      return str(value.build) && l && t !== null ? { type: 'join', build: value.build, look: l, ...(t ? { token: t } : {}) } : null;
    }
    case 'hello': {
      const l = look(r, value.look, 'hello.look.candleSeed'), w = world(r, value.world), t = token(value.token);
      return str(value.build) && l && w && t !== null ? { type: 'hello', build: value.build, world: w, look: l, ...(t ? { token: t } : {}) } : null;
    }
    case 'welcome': { const l = look(r, value.look, 'welcome.look.candleSeed'); return l ? { type: 'welcome', look: l } : null; }
    case 'refuse': return value.reason === 'version' || value.reason === 'full' ? { type: 'refuse', reason: value.reason } : null;
    case 'ping': { const t0 = r.num(value.t0, 'ping.t0'); return t0 === null ? null : { type: 'ping', t0 }; }
    case 'pong': {
      const t0 = r.num(value.t0, 'pong.t0'), hostMs = r.num(value.hostMs, 'pong.hostMs');
      return t0 === null || hostMs === null ? null : { type: 'pong', t0, hostMs };
    }
    case 's': {
      const seq = r.num(value.q, 'state.seq'), atMs = r.num(value.t, 'state.atMs'), b = body(r, value.b);
      return seq === null || atMs === null || !b ? null : { type: 'state', seq, atMs, body: b };
    }
    case 'event': {
      const atMs = r.num(value.atMs, 'event.atMs'), e = netEvent(r, value.event);
      return str(value.id) && atMs !== null && e ? { type: 'event', id: value.id, atMs, event: e } : null;
    }
    case 'ack': {
      const ids = r.list(value.ids, 'ack.ids#');
      return ids && ids.every((id) => str(id)) ? { type: 'ack', ids: ids as string[] } : null;
    }
    case 'bye': return { type: 'bye' };
    default: return null;
  }
}

/** Freeze a value the parser built, all the way down: what it hands the game cannot be changed after the check. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * Check raw data from a transport against `limits` (the local game's own). Never throws. The envelope it returns is
 * built field by field from the table's reads and frozen: the only way received data reaches the game. Nothing
 * outside this file reads the raw data (a test scans netplay/ for it).
 */
export function parseEnvelope(raw: unknown, limits: MessageLimits = DEFAULT_LIMITS): Parsed {
  if (!isObject(raw) || !str(raw.from) || !str(raw.to)) return { ok: false, reason: 'malformed' };
  if (raw.v !== PROTOCOL_VERSION) {
    const type = isObject(raw.msg) && typeof raw.msg.type === 'string' ? raw.msg.type.slice(0, 16) : '';
    return { ok: false, reason: 'version', from: raw.from, type };
  }
  const msg = message(reader(limits), raw.msg);
  return msg ? { ok: true, envelope: deepFreeze({ v: PROTOCOL_VERSION, from: raw.from, to: raw.to, msg }) } : { ok: false, reason: 'malformed' };
}

/** `value` rounded to `places` decimals (a finite number stays finite; JSON then writes it short). */
const round = (value: number, places: number): number => { const k = 10 ** places; return Math.round(value * k) / k; };

/**
 * A candle's state as sent: positions and speeds to 1/100 px, fractions to 1/1000. JSON writes a double with up to 17
 * digits, so this cuts a state by about a third (measured through the relay); the other game shows the candle a
 * hundredth of a pixel off at most. Only what is sent changes: this game's own candle keeps every digit.
 */
export function roundBodyForWire(body: BodyState): BodyState {
  return { ...body, x: round(body.x, 2), y: round(body.y, 2), vx: round(body.vx, 2), vy: round(body.vy, 2), charge01: round(body.charge01, 3),
    fuel01: round(body.fuel01, 3), ...(body.rideOffsetX !== undefined ? { rideOffsetX: round(body.rideOffsetX, 2) } : {}) };
}

/** A shared time as sent: to 1/100 ms. */
export const roundTimeForWire = (ms: number): number => round(ms, 2);

/** A message as sent: the same object, except a state, which goes as `{ type: 's', q: seq, t: atMs, b: [...] }`. */
export function toWire(msg: Message): unknown {
  if (msg.type !== 'state') return msg;
  const b = msg.body;
  const flags = (b.grounded ? FLAG_GROUNDED : 0) | (b.charging ? FLAG_CHARGING : 0) | (b.out ? FLAG_OUT : 0);
  const array: unknown[] = [b.x, b.y, b.vx, b.vy, flags, b.platformId, b.charge01, b.aim, b.fuel01, b.candleSeed, b.run];
  if (b.rideOffsetX !== undefined) array.push(b.rideOffsetX);
  return { type: 's', q: msg.seq, t: msg.atMs, b: array };
}

/** A message wrapped for sending (what goes over a transport). `parseEnvelope` turns it back into an `Envelope`. */
export interface WireEnvelope { v: number; from: string; to: string; msg: unknown }

/** Wrap a message for sending. */
export const envelope = (from: string, to: string, msg: Message): WireEnvelope => ({ v: PROTOCOL_VERSION, from, to, msg: toWire(msg) });

/** Acknowledgements split into messages no longer than the receiver's list limit. */
export function ackChunks(ids: readonly string[], size = DEFAULT_LIMITS['ack.ids#'].max): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}
