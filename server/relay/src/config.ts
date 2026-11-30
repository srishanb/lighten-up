/**
 * Every limit of the relay in one place, with its unit and why it has its value. Each can be changed by an
 * environment variable (set with `gcloud run deploy --set-env-vars`), and a value out of its range falls back to the
 * default, so a typo can never switch a limit off.
 *
 * Sized for a hobby relay: ten rooms of two. A game sends its candle 20 times a second, a ping a second and a few
 * events: a few KB a second per player (measured; docs/RELAY_DEPLOY.md). The largest message the game's own parser
 * accepts is a `sync` of about 89 KB (1,024 wax ids and 256 crumbling ledges); the largest honest one about 58 KB.
 *
 * What bounds the owner's bill is `egressBytesPerSecond`: everything the relay sends, all connections together, frames
 * and pings included, each counted with `WIRE_OVERHEAD_BYTES` for the network's own headers. `worstCase` turns it
 * into bytes and dollars per hour; the relay prints it when it starts.
 */

export interface RelayConfig {
  /** Players in one room. 2 for the two-player climb; up to 8 if a climb for more is ever built. */
  maxPlayers: number;
  /** Rooms open at once on this instance. */
  maxRooms: number;
  /** WebSocket connections at once on this instance (keep Cloud Run's `--concurrency` at least this high). */
  maxConnections: number;
  /** Connections at once from one client address, so one machine cannot take every seat. */
  maxConnectionsPerAddress: number;
  /** Largest message accepted (bytes). A larger one closes the connection (code 1009). */
  maxMessageBytes: number;
  /** Frames a connection may send (messages, pings, pongs): refilled this many per second, at most `messageBurst` held. */
  messagesPerSecond: number;
  messageBurst: number;
  /** Bytes a connection may send, counted as they arrive on its socket (frame headers too): per second, and the burst. */
  bytesPerSecond: number;
  byteBurst: number;
  /**
   * Everything the relay sends, all connections together (bytes per second, and the burst). When it is spent,
   * forwarded game messages are dropped and counted; honest players are never closed for it.
   */
  egressBytesPerSecond: number;
  egressBurst: number;
  /** A connection that sends no game message for this long (ms) is closed (code 4006); the game reconnects when it next sends. */
  idleMs: number;
  /** A connection must say hello within this long (ms) after it opens. */
  helloTimeoutMs: number;
  /** The relay pings every connection this often (ms); one that has not answered the last ping by then is dropped. */
  heartbeatMs: number;
  /** A player who drops keeps its seat (id and key) for this long (ms), whatever else joins and leaves. */
  seatGraceMs: number;
  /** Where the client's address comes from: the last `X-Forwarded-For` entry (Cloud Run), or the socket (local runs). */
  clientAddress: 'forwarded-last' | 'socket';
  /** Page origins allowed to connect (exact, like `https://lightenup.srishan.work`). */
  origins: string[];
  /** Also allow `http://localhost:<any port>` and `http://127.0.0.1:<any port>` (development only). */
  allowLocalhost: boolean;
  /** Allow a connection that sends no Origin header (scripts and tests; browsers always send one). Off in production. */
  allowNoOrigin: boolean;
}

/** Bytes the network adds to each frame the relay sends (WebSocket header, TLS record, TCP/IP), counted in the budget. */
export const WIRE_OVERHEAD_BYTES = 80;
/** Bytes counted for each answer to an upgrade request (the 101, 403, 404, 429 or 503 response and its headers). */
export const UPGRADE_ANSWER_BYTES = 300;
/** Bytes counted for each plain HTTP answer (`/health` or a 404, headers included; a real one is about 130). */
export const HTTP_ANSWER_BYTES = 300;

/** The deployed game's pages: the Vercel preview of the game-only branch and the owner's domain. */
export const DEFAULT_ORIGINS = ['https://lighten-up-git-game-only-srishan.vercel.app', 'https://lightenup.srishan.work'];

export const DEFAULT_CONFIG: RelayConfig = {
  maxPlayers: 2,
  maxRooms: 10, // a hobby relay: ten pairs at once (the lead's call; the owner may raise it)
  maxConnections: 20,
  maxConnectionsPerAddress: 4, // two laptops behind one home router, each mid-reconnect, still fit
  maxMessageBytes: 96 * 1024, // the parser's largest accepted message is 89,406 bytes
  messagesPerSecond: 40, // honest play: about 23 frames a second (20 states, a ping, events, acks, pongs)
  messageBurst: 120, // a reconnect flushes up to 64 queued messages and resends events at once
  bytesPerSecond: 16 * 1024, // honest play: about 4 to 6 KB/s, so about 3x headroom
  byteBurst: 192 * 1024, // two copies of the largest message the parser accepts
  egressBytesPerSecond: 256 * 1024, // ten pairs of honest play: about 94 KB/s with overhead (QA, measured), so over 2x headroom
  egressBurst: 2 * 1024 * 1024, // after a relay restart all twenty players resend a large sync at once
  idleMs: 5 * 60_000, // a page left in a background tab stops sending; it reconnects when it comes back
  helloTimeoutMs: 10_000,
  heartbeatMs: 20_000,
  seatGraceMs: 120_000, // two minutes to come back as the same player after a dropped connection
  clientAddress: 'forwarded-last',
  origins: DEFAULT_ORIGINS,
  allowLocalhost: false,
  allowNoOrigin: false,
};

type NumberKey = Exclude<keyof RelayConfig, 'origins' | 'allowLocalhost' | 'allowNoOrigin' | 'clientAddress'>;

/** Hard bounds for each number: an environment value outside them is ignored. */
export const RANGES: Record<NumberKey, [number, number]> = {
  maxPlayers: [2, 8],
  maxRooms: [1, 1000],
  maxConnections: [2, 2000],
  maxConnectionsPerAddress: [1, 100],
  maxMessageBytes: [1024, 1024 * 1024],
  messagesPerSecond: [1, 1000],
  messageBurst: [1, 10_000],
  bytesPerSecond: [1024, 1024 * 1024],
  byteBurst: [1024, 16 * 1024 * 1024],
  egressBytesPerSecond: [1024, 64 * 1024 * 1024],
  egressBurst: [1024, 256 * 1024 * 1024],
  idleMs: [1_000, 3_600_000],
  helloTimeoutMs: [100, 60_000],
  heartbeatMs: [100, 600_000],
  seatGraceMs: [1_000, 3_600_000],
};

/** The environment variable for each number. */
export const ENV_NAMES: Record<NumberKey, string> = {
  maxPlayers: 'RELAY_MAX_PLAYERS',
  maxRooms: 'RELAY_MAX_ROOMS',
  maxConnections: 'RELAY_MAX_CONNECTIONS',
  maxConnectionsPerAddress: 'RELAY_MAX_CONNECTIONS_PER_ADDRESS',
  maxMessageBytes: 'RELAY_MAX_MESSAGE_BYTES',
  messagesPerSecond: 'RELAY_MESSAGES_PER_SECOND',
  messageBurst: 'RELAY_MESSAGE_BURST',
  bytesPerSecond: 'RELAY_BYTES_PER_SECOND',
  byteBurst: 'RELAY_BYTE_BURST',
  egressBytesPerSecond: 'RELAY_EGRESS_BYTES_PER_SECOND',
  egressBurst: 'RELAY_EGRESS_BURST',
  idleMs: 'RELAY_IDLE_MS',
  helloTimeoutMs: 'RELAY_HELLO_TIMEOUT_MS',
  heartbeatMs: 'RELAY_HEARTBEAT_MS',
  seatGraceMs: 'RELAY_SEAT_GRACE_MS',
};

/** A whole number from the environment, or the default when absent or out of range. */
function whole(text: string | undefined, fallback: number, [min, max]: [number, number]): number {
  if (text === undefined || !/^\d{1,12}$/.test(text.trim())) return fallback;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : fallback;
}

/**
 * The configuration from environment variables (Cloud Run passes them in):
 * `RELAY_ORIGINS` (comma-separated exact origins), `RELAY_DEV=1` (allow localhost), `RELAY_ALLOW_NO_ORIGIN=1`
 * (tests only), `RELAY_CLIENT_ADDRESS=socket` (local runs), and one variable per number (see `ENV_NAMES`).
 */
export function readConfig(env: Record<string, string | undefined>): RelayConfig {
  const config: RelayConfig = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(RANGES) as NumberKey[]) config[key] = whole(env[ENV_NAMES[key]], DEFAULT_CONFIG[key], RANGES[key]);
  const origins = (env.RELAY_ORIGINS ?? '').split(',').map((o) => o.trim()).filter((o) => /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(o));
  if (origins.length > 0) config.origins = origins;
  config.allowLocalhost = env.RELAY_DEV === '1';
  config.allowNoOrigin = env.RELAY_ALLOW_NO_ORIGIN === '1';
  config.clientAddress = env.RELAY_CLIENT_ADDRESS === 'socket' ? 'socket' : 'forwarded-last';
  return config;
}

/** Google's published prices used for the worst case, read on 30 Nov 2026 (docs/RELAY_DEPLOY.md links them). */
export const PRICES = {
  /** Premium Tier internet data transfer out, per GiB, to North America (and Europe), 1 GiB to 1 TiB a month. */
  egressPerGiBNorthAmerica: 0.12,
  /** The dearest destination on the same table (China, excluding Hong Kong). */
  egressPerGiBWorst: 0.23,
  /** Cloud Run instance-based billing, Tier 1 region: per vCPU-second and per GiB-second. */
  vcpuSecond: 0.000018,
  gibSecond: 0.000002,
} as const;

export interface WorstCase {
  /** The most the relay can send (bytes, with the counted network overhead) in an hour and in a day. */
  bytesPerHour: number;
  gibPerHour: number;
  gibPerDay: number;
  /** Dollars, before any free allowance: egress at the North America and the dearest price, plus one instance running. */
  dollarsPerHour: { northAmerica: number; worst: number };
  dollarsPerDay: { northAmerica: number; worst: number };
}

/** The most these settings let the relay send, and what that costs, for one instance of `vcpu` and `memoryGiB`. */
export function worstCase(config: Pick<RelayConfig, 'egressBytesPerSecond' | 'egressBurst'>, vcpu = 1, memoryGiB = 0.25): WorstCase {
  const bytesPerHour = config.egressBytesPerSecond * 3600 + config.egressBurst;
  const bytesPerDay = config.egressBytesPerSecond * 86_400 + config.egressBurst;
  const instancePerSecond = vcpu * PRICES.vcpuSecond + memoryGiB * PRICES.gibSecond;
  const cost = (bytes: number, seconds: number, price: number): number => Math.round(((bytes / 2 ** 30) * price + seconds * instancePerSecond) * 100) / 100;
  return {
    bytesPerHour, gibPerHour: bytesPerHour / 2 ** 30, gibPerDay: bytesPerDay / 2 ** 30,
    dollarsPerHour: { northAmerica: cost(bytesPerHour, 3600, PRICES.egressPerGiBNorthAmerica), worst: cost(bytesPerHour, 3600, PRICES.egressPerGiBWorst) },
    dollarsPerDay: { northAmerica: cost(bytesPerDay, 86_400, PRICES.egressPerGiBNorthAmerica), worst: cost(bytesPerDay, 86_400, PRICES.egressPerGiBWorst) },
  };
}
