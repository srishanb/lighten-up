/**
 * The two-player climb's connection tuning (Decision D-38, behind `?mp=`). Owner: game lane.
 *
 * Why one file: how often a game sends its candle, how far in the past the other candle is shown and how long
 * a silent player is waited for are trade-offs to tune by feel, with no code edit. None of these numbers changes
 * how a candle moves: the rules of two candles meeting are in `game.config.ts` `versus`.
 */
export interface NetplayConfig {
  /**
   * The most times a second a game sends its own candle's state (Hz). A state goes on the first frame at least
   * `1000 / sendHz` ms after the last, so the real rate depends on the frame rate: at an exact 60 fps three frames fall a
   * hair under 50 ms, so states go every third or fourth frame, about 17 a second (measured); real frame times jitter.
   */
  sendHz: number;
  /**
   * The other candle is shown this far in the past (ms) at least, plus the measured travel time of its updates and
   * their spread, so there are almost always two updates to blend between.
   */
  playbackDelayMs: number;
  /** The longest playback delay (ms), however slow the connection: past it the candle is guessed ahead instead. */
  maxPlaybackDelayMs: number;
  /** When updates are late, the candle is guessed ahead from its last speed for at most this long (ms), then waits. */
  maxExtrapolateMs: number;
  /** A new update that moves the shown candle is blended in over about this time (ms), not jumped to. */
  correctionTauMs: number;
  /** A correction larger than this (px) is a jump: the shown candle moves there at once (a restart, a teleport). */
  snapPx: number;
  /** How often the guest measures the round trip to the host to agree on a clock (ms), after a quick first few. */
  pingEveryMs: number;
  /** An important event (knock, wax, crumbling ledge) is sent again this often (ms) until the other game confirms it. */
  resendMs: number;
  /** ...and given up after this long (ms). */
  giveUpMs: number;
  /**
   * A large event is resent no faster than this many bytes a second (and given up only after three such gaps): half of
   * what the relay lets one player send (16 KiB/s), so copies of a 65 KB `sync` on a slow link never get the sender
   * closed. Small events (a few hundred bytes) still go every `resendMs`.
   */
  resendBytesPerSecond: number;
  /** A guest asks to join this often (ms) until the host answers. */
  joinEveryMs: number;
  /**
   * Nothing heard from the other player for this long (ms): they have left, and their candle fades out. If they are
   * heard again (a tab brought back), the session picks up and their candle fades back in.
   */
  silentAfterMs: number;
  /** A new guest takes the place of one not heard for this long (ms): a reload whose goodbye was lost. */
  replaceSilentGuestMs: number;
  /** A handshake not finished in this long (ms) is given up: the guest says so, the host waits for another guest. */
  handshakeTimeoutMs: number;
  /** How long the other candle takes to fade out (ms). */
  fadeMs: number;
  /** The guest's candle starts this far right of the host's (px), so the two never start inside each other. */
  guestSpawnOffsetPx: number;
  /**
   * Moving ledges follow the shared clock: the world time is nudged toward it by at most this much per physics step
   * (ms), and set to it at once when it is further off than `worldTimeSnapMs` (the start of a run, a pause).
   */
  worldTimeSlewMs: number;
  worldTimeSnapMs: number;
  /**
   * When this game's physics steps are more than this far apart in shared time (ms), it was not stepping (a pause, a hidden
   * tab, a long hitch): the world time is set to the shared clock at once instead of nudged, even below `worldTimeSnapMs`.
   * Steps stay one step (8.3 ms) apart within and across ordinary frames, so this fires on pauses and hitches only. A
   * frame too slow for the scene's 8-step cap (about 67 ms or more) drops time and sets the clock the same way
   * (`WorldTimeFollower.resumeNext`), so a slow machine never falls behind.
   */
  worldTimeResumeGapMs: number;
  /** How long the status line shows "connected" and "the other player left" (ms). Waiting shows until it ends. */
  connectedNoticeMs: number;
  leftNoticeMs: number;
  /**
   * How many drops the other player has taken, at most, that this game remembers (ids). The oldest is forgotten past
   * it. Far above what a real climb collects, so an honest claim is never lost, and the same for every list below:
   * a message from the other window is untrusted, so nothing it feeds may grow without limit.
   */
  maxRemoteWax: number;
  /** Crumbling ledges the other player may have running here at once (a ledge that is no ledge here is dropped by the next step). */
  maxCrumbling: number;
  /** Messages kept unread for the next frame (the newest); a window that is not drawing cannot pile up more. */
  maxQueuedMessages: number;
  /**
   * The relay's address for two laptops (server/relay, docs/RELAY_DEPLOY.md), like `wss://lighten-up-relay-xxxx.run.app`.
   * Empty until the owner deploys it: then `?mp=` falls back to two windows of one browser (BroadcastChannel). It is an
   * address, not a secret. In development builds `?relay=ws://localhost:3035` overrides it.
   */
  relayUrl: string;
  /** Messages waiting to go while the relay connection is (re)opening; the oldest is dropped past it. */
  maxSendQueue: number;
  /** Largest message sent or accepted (bytes): the relay's own limit (server/relay/src/config.ts). */
  maxMessageBytes: number;
  /** Bytes the browser may hold unsent before states and pings are dropped (the newest will follow). */
  maxBufferedBytes: number;
  /** After a dropped connection the relay is tried again after this long (ms), doubling each time up to `reconnectMaxMs`. */
  reconnectMinMs: number;
  reconnectMaxMs: number;
  /** A first connection still not made after this long (ms) is reported as "cannot reach the relay" (it keeps trying). */
  unreachableAfterMs: number;
  /** A full room or a busy relay is asked again this often (ms). */
  fullRetryMs: number;
  /**
   * Alone this long (ms) in a relay room this game shared before, it reconnects (then twice as long each time): Cloud
   * Run may briefly run two instances, and the two players may have landed in different rooms of the same code.
   */
  aloneReconnectMs: number;
  /** A guest that has heard no host this long (ms) says nobody seems to host the room (the relay says so at once). */
  noHostAfterMs: number;
}

export const NETPLAY_CONFIG: NetplayConfig = {
  sendHz: 20, // 50 ms between updates: smooth enough with blending, small enough for any connection
  playbackDelayMs: 100, // two updates' worth: one lost update still leaves two to blend between
  maxPlaybackDelayMs: 450,
  maxExtrapolateMs: 150,
  correctionTauMs: 90,
  snapPx: 120,
  pingEveryMs: 1000,
  resendMs: 120,
  giveUpMs: 8000,
  resendBytesPerSecond: 8 * 1024,
  joinEveryMs: 400,
  silentAfterMs: 4000,
  replaceSilentGuestMs: 1500, // 30 missed updates: a live guest is never replaced, a reloaded one waits a moment
  handshakeTimeoutMs: 15000,
  fadeMs: 1000,
  guestSpawnOffsetPx: 48,
  worldTimeSlewMs: 0.5, // 0.5 ms per 8.3 ms step: a moving ledge drifts back into line without a visible jerk
  worldTimeSnapMs: 1000,
  worldTimeResumeGapMs: 50, // six missed steps: a pause or a hitch, and setting the clock then is what the nudge was after
  connectedNoticeMs: 4000,
  leftNoticeMs: 6000,
  maxRemoteWax: 4096,
  maxCrumbling: 128,
  maxQueuedMessages: 256,
  relayUrl: '',
  maxSendQueue: 64, // a second of states and pings and a few events; a state waiting longer is replaced anyway
  maxMessageBytes: 96 * 1024, // the largest message the parser accepts is 89,406 bytes (a full `sync`)
  maxBufferedBytes: 64 * 1024, // about 8 seconds of honest play waiting to leave: the link is backed up
  reconnectMinMs: 500,
  reconnectMaxMs: 8000,
  unreachableAfterMs: 8000,
  fullRetryMs: 3000,
  aloneReconnectMs: 15_000,
  noHostAfterMs: 6000,
};
