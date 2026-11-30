/**
 * Every limit of the relay in one place, with its unit and why it has its value. Each can be changed by an
 * environment variable (set with `gcloud run deploy --set-env-vars`), and a value out of its range falls back to the
 * default, so a typo can never switch a limit off.
 *
 * The numbers are sized for the two-player climb: a game sends its candle 20 times a second (about 380 bytes each),
 * a ping a second, and a few events; the largest message the game's own parser accepts is a `sync` of about 89 KB
 * (1,024 wax ids and 256 crumbling ledges, measured), so `maxMessageBytes` is set just above it.
 */

export interface RelayConfig {
  /** Players in one room. 2 for the two-player climb; up to 8 if a climb for more is ever built. */
  maxPlayers: number;
  /** Rooms open at once on this instance. */
  maxRooms: number;
  /** WebSocket connections at once on this instance (set Cloud Run's `--concurrency` at least this high). */
  maxConnections: number;
  /** Largest message accepted (bytes). A larger one closes the connection (code 1009). */
  maxMessageBytes: number;
  /** Token bucket for messages: refilled this many per second, holding at most `messageBurst`. */
  messagesPerSecond: number;
  messageBurst: number;
  /** Token bucket for bytes: refilled this many bytes per second, holding at most `byteBurst`. Caps the bill too. */
  bytesPerSecond: number;
  byteBurst: number;
  /** A connection that sends no game message for this long (ms) is closed (code 4006); the game reconnects when it next sends. */
  idleMs: number;
  /** A connection must say hello within this long (ms) after it opens. */
  helloTimeoutMs: number;
  /** The relay pings every connection this often (ms); one that has not answered the last ping by then is dropped. */
  heartbeatMs: number;
  /** Page origins allowed to connect (exact, like `https://lightenup.srishan.work`). */
  origins: string[];
  /** Also allow `http://localhost:<any port>` and `http://127.0.0.1:<any port>` (development only). */
  allowLocalhost: boolean;
  /** Allow a connection that sends no Origin header (scripts and tests; browsers always send one). Off in production. */
  allowNoOrigin: boolean;
}

/** The deployed game's pages: the Vercel preview of the game-only branch and the owner's domain. */
export const DEFAULT_ORIGINS = ['https://lighten-up-git-game-only-srishan.vercel.app', 'https://lightenup.srishan.work'];

export const DEFAULT_CONFIG: RelayConfig = {
  maxPlayers: 2,
  maxRooms: 100, // 200 players at two a room: far more than a game jam's audience, small enough for 256 MiB
  maxConnections: 200,
  maxMessageBytes: 96 * 1024, // the parser's largest accepted message is 89,406 bytes; the largest honest one about 58 KB
  messagesPerSecond: 100, // 20 states + 1 ping + acks + events resent every 120 ms: about 30 a second honestly
  messageBurst: 200, // a reconnect flushes a queue and resends every unacknowledged event at once
  bytesPerSecond: 128 * 1024, // honest play is about 8 KB/s; a sync resent a few times fits in the burst
  byteBurst: 512 * 1024,
  idleMs: 5 * 60_000, // a page left in a background tab stops sending; it reconnects when it comes back
  helloTimeoutMs: 10_000,
  heartbeatMs: 20_000,
  origins: DEFAULT_ORIGINS,
  allowLocalhost: false,
  allowNoOrigin: false,
};

/** Hard bounds for each number: an environment value outside them is ignored. */
const RANGES: Record<Exclude<keyof RelayConfig, 'origins' | 'allowLocalhost' | 'allowNoOrigin'>, [number, number]> = {
  maxPlayers: [2, 8],
  maxRooms: [1, 10_000],
  maxConnections: [2, 10_000],
  maxMessageBytes: [1024, 1024 * 1024],
  messagesPerSecond: [1, 10_000],
  messageBurst: [1, 100_000],
  bytesPerSecond: [1024, 100 * 1024 * 1024],
  byteBurst: [1024, 100 * 1024 * 1024],
  idleMs: [1_000, 3_600_000],
  helloTimeoutMs: [100, 60_000],
  heartbeatMs: [100, 600_000],
};

/** The environment variable for each number. */
const ENV_NAMES: Record<keyof typeof RANGES, string> = {
  maxPlayers: 'RELAY_MAX_PLAYERS',
  maxRooms: 'RELAY_MAX_ROOMS',
  maxConnections: 'RELAY_MAX_CONNECTIONS',
  maxMessageBytes: 'RELAY_MAX_MESSAGE_BYTES',
  messagesPerSecond: 'RELAY_MESSAGES_PER_SECOND',
  messageBurst: 'RELAY_MESSAGE_BURST',
  bytesPerSecond: 'RELAY_BYTES_PER_SECOND',
  byteBurst: 'RELAY_BYTE_BURST',
  idleMs: 'RELAY_IDLE_MS',
  helloTimeoutMs: 'RELAY_HELLO_TIMEOUT_MS',
  heartbeatMs: 'RELAY_HEARTBEAT_MS',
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
 * (tests only), and one variable per number (see `ENV_NAMES`).
 */
export function readConfig(env: Record<string, string | undefined>): RelayConfig {
  const config: RelayConfig = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(RANGES) as (keyof typeof RANGES)[]) config[key] = whole(env[ENV_NAMES[key]], DEFAULT_CONFIG[key], RANGES[key]);
  const origins = (env.RELAY_ORIGINS ?? '').split(',').map((o) => o.trim()).filter((o) => /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(o));
  if (origins.length > 0) config.origins = origins;
  config.allowLocalhost = env.RELAY_DEV === '1';
  config.allowNoOrigin = env.RELAY_ALLOW_NO_ORIGIN === '1';
  return config;
}
