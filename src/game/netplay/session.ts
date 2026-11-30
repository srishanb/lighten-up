/**
 * One player's side of a two-player climb: the handshake, the shared clock, sending this candle, rebuilding the
 * other candle, and the reliable events. The scene calls `update` once a frame and reads the rest.
 *
 * Handshake (every message in it is repeated until the next step is seen, so a lost one only costs time):
 *   1. The guest sends `join` (its build and candle look) every `joinEveryMs` until the handshake is done.
 *   2. The host takes the first guest whose build matches and answers `hello` (the world, its build and look),
 *      again to every repeated `join` and every `joinEveryMs` on its own until `welcome` arrives. A guest of another
 *      build or protocol gets `refuse{version}`. A second guest gets `refuse{full}` and keeps asking: it takes the
 *      place of a guest that has not been heard for `replaceSilentGuestMs` (a reload whose `bye` was lost).
 *   3. The guest checks the host's build and answers every `hello` with `welcome`; it also starts its clock pings.
 *   4. The host is connected on `welcome` and starts sending states; the guest is connected on the host's first
 *      state. So both are connected, or both still waiting. A guest that has the world but no state after
 *      `handshakeTimeoutMs` gives up (`refused`, reason `timeout`); a host forgets a guest that never welcomed it in
 *      that time and waits for another.
 * Afterwards: states at `sendHz` (the guest only once its clock is set), pings from the guest, events resent until
 * acknowledged. `bye` makes the status `left` for good. Silence for `silentAfterMs` makes it `left` too, but when the
 * same player is heard again the session picks up (`resumed`): the other candle fades back in at its new place,
 * and `connectionId()` changes, so the game re-agrees on wax and crumbling ledges.
 * Nothing here opens a network connection: it only talks to the `Transport` it is given.
 */
import type { NetplayConfig } from '../../config/netplay.config';
import { createRemoteCandle, type ShownCandle } from './remote-candle';
import { createReliableEvents } from './reliable-events';
import { createSharedClock } from './shared-clock';
import type { Transport, TransportState, TransportTrouble } from './transport';
import { ackChunks, envelope, parseEnvelope, roundBodyForWire, roundTimeForWire, type BodyState, type CandleLook, type Message, type MessageLimits, type NetEvent, type RefuseReason,
  type Role, type WorldOptions } from './protocol';

export type SessionStatus = 'waiting' | 'connected' | 'left' | 'refused';

export interface SessionOptions {
  role: Role;
  transport: Transport;
  config: NetplayConfig;
  /** Gravity (px/s^2), for guessing the other candle ahead in the air. */
  gravityY: number;
  /** Local clock in ms (performance.now in the game; a test clock in tests). */
  now: () => number;
  /** The world fingerprint (build-id.ts); both sides must match. */
  build: string;
  /** This player's candle look. */
  look: CandleLook;
  /** The host's world. Required for the host; the guest learns it from `hello`. */
  world?: WorldOptions;
  /** This end's id on a shared channel. Random by default. */
  peerId?: string;
  /** This page's player token, sent in `join` and `hello` so the other game knows it again under a new relay id. Random by default. */
  token?: string;
  /** Bounds for every received number (protocol.ts `messageLimits` of the local game config). The game's own by default. */
  limits?: MessageLimits;
}

export interface ReceivedEvent { id: string; atMs: number; event: NetEvent }

export interface NetplaySession {
  role: Role;
  status(): SessionStatus;
  /** Why it is refused; `full` while a guest keeps asking a full room. */
  refusedReason(): RefuseReason | null;
  /** The world to build: the host's own; the guest's once `hello` arrived (null before). */
  world(): WorldOptions | null;
  /** The other player's candle look, once known. */
  remoteLook(): CandleLook | null;
  /** The shared time (ms). */
  nowMs(): number;
  /**
   * Once a frame: read what arrived, answer, send this candle's state when it is due, resend events. `localAtMs` is
   * the shared time the state is for (its last physics step); now by default.
   */
  update(local: BodyState, localAtMs?: number): void;
  /** Where to show the other candle at shared time `atMs` (null before its first state or once it has left). */
  remote(atMs: number): ShownCandle | null;
  /** 1 while the other player is here (fading in after a resume), fading to 0 once they left. */
  remoteAlpha(): number;
  /** Changes on every connection, the first and every resume after a silence: the game re-agrees the world then. */
  connectionId(): number;
  /** True while the current connection is a resume after a silence. */
  resumed(): boolean;
  /** The other end's id, or null; a new id means a new player (a reload). */
  peerId(): string | null;
  /**
   * The other player as a person: its token when it sent one, else its id. Unlike `peerId` it stays the same when the
   * relay gives the same player a new id (a relay restart), and changes for a new page (a reload).
   */
  peerPlayer(): string | null;
  /** Send an event reliably, stamped `atMs` (shared time, now by default); returns its id. */
  sendEvent(event: NetEvent, atMs?: number): string;
  /** Events that arrived since the last call, each once. */
  takeEvents(): ReceivedEvent[];
  /** True while a guest hears a host of this room whose world is not this game's (a host that started another climb). */
  otherWorld(): boolean;
  /** How the connection is (connecting, open, closed) and what is wrong with it, for the status line. */
  link(): { state: TransportState; trouble: TransportTrouble | null; others: number | null };
  /** Counters for tests and the dev readout. */
  stats(): { sentStates: number; receivedStates: number; pendingEvents: number; delayMs: number; rttMs: number | null };
  /** Say goodbye and close the transport. */
  close(): void;
}

const randomId = (): string => Math.random().toString(36).slice(2, 10);
/** A player token: 16 lowercase letters and digits from the browser's crypto (Math.random only without it). */
function randomToken(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes); else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (const byte of bytes) out += 'abcdefghijklmnopqrstuvwxyz0123456789'[byte % 36];
  return out;
}
/** A guest whose host has gone quiet keeps asking for it, quickly at first, then every few seconds, for this long (ms). */
const ASK_QUICKLY_MS = 10_000;
const ASK_SLOWLY_EVERY_MS = 3000;
const STOP_ASKING_MS = 10 * 60_000;
/** The first few pings go out quickly so the clock is right within a second of meeting. */
const QUICK_PINGS = 5;
const QUICK_PING_MS = 150;

export function createNetplaySession(options: SessionOptions): NetplaySession {
  const { role, transport, config, now } = options;
  if (role === 'host' && !options.world) throw new Error('a host session needs its world');
  const me = options.peerId ?? `${role}-${randomId()}`;
  const clock = createSharedClock(role, now);
  const remoteCandle = createRemoteCandle(config, options.gravityY);
  const events = createReliableEvents(`${me}:`, config.resendMs, config.giveUpMs, config.resendBytesPerSecond);
  let status: SessionStatus = 'waiting';
  let refused: RefuseReason | null = null;
  let world: WorldOptions | null = options.world ?? null;
  let peer: string | null = null;
  /** The handshake with `peer` is done (host: welcome seen; guest: a host state seen). */
  let confirmed = false;
  let handshakeFromMs = 0;
  let leftByBye = false;
  let remoteLook: CandleLook | null = null;
  let lastHeardMs = now();
  let leftAtMs: number | null = null;
  let connectedAtMs = 0;
  let connections = 0;
  let isResumed = false;
  let lastJoinMs = Number.NEGATIVE_INFINITY, lastHelloMs = Number.NEGATIVE_INFINITY, lastStateMs = Number.NEGATIVE_INFINITY;
  let lastPingMs = Number.NEGATIVE_INFINITY;
  let pings = 0, seq = 0, sentStates = 0, receivedStates = 0;
  let inbox: ReceivedEvent[] = [];
  const token = options.token ?? randomToken();
  /** The other player's token, from its `join` or `hello`. */
  let peerToken: string | null = null;
  let otherWorld = false;

  /** This end as the other side knows it: the connection's stamp when it has one (the relay), else `me`. */
  const self = (): string => transport.selfId() ?? me;
  /** States, pings and handshake repeats only matter while newest: a newer one replaces one still waiting to go. */
  const LATEST: Partial<Record<Message['type'], string>> = { state: 'state', ping: 'ping', join: 'join', hello: 'hello' };
  const post = (to: string, msg: Message): void => {
    const latest = LATEST[msg.type];
    transport.send(envelope(self(), to, msg), latest ? { latest } : undefined);
  };
  const hello = (to: string): void => { lastHelloMs = now(); post(to, { type: 'hello', build: options.build, world: world!, look: options.look, token }); };
  const connect = (resuming: boolean): void => {
    status = 'connected';
    confirmed = true;
    isResumed = resuming;
    leftAtMs = null;
    connectedAtMs = now();
    connections++;
    // A resumed candle starts at its new place: nothing is blended (or carried) across the gap.
    if (resuming) remoteCandle.clear();
  };
  const leave = (byBye: boolean): void => {
    if (status !== 'connected') return;
    status = 'left';
    leftByBye = byBye;
    leftAtMs = now();
    events.clearOutbox();
    // A host takes a new guest after one said goodbye; after a silence it keeps the guest, which may come back.
    if (role === 'host' && byBye) { peer = null; confirmed = false; }
  };
  const refuse = (reason: RefuseReason): void => { status = 'refused'; refused = reason; };
  /** The host takes `from` as its guest (a first guest, or one replacing a silent or departed one). */
  const takeGuest = (from: string, look: CandleLook, theirToken: string | null, newPage = false): void => {
    peerToken = theirToken;
    if (peer !== from || newPage) { remoteCandle.clear(); confirmed = false; events.clearOutbox(); if (status === 'connected' || status === 'left') status = 'waiting'; }
    peer = from;
    remoteLook = look;
    refused = null;
    handshakeFromMs = now();
    lastHeardMs = now();
    hello(from);
  };

  const sameWorld = (other: WorldOptions): boolean => world !== null && world.seed === other.seed && world.walls === other.walls;
  /** A guest starts the handshake again with a new host page in the same room and world (the host reloaded or came back). */
  const newHost = (from: string): void => {
    status = 'waiting';
    confirmed = false;
    leftByBye = false;
    leftAtMs = null;
    isResumed = false;
    handshakeFromMs = now();
    pings = 0;
    remoteCandle.clear();
    events.clearOutbox();
    peer = from;
  };

  function handle(from: string, msg: Message): void {
    if (role === 'host' && msg.type === 'join') {
      if (msg.build !== options.build) { post(from, { type: 'refuse', reason: 'version' }); return; }
      // The same relay seat with another token: a new page of that tab (it reloaded and kept its seat). A new guest.
      if (peer === from && peerToken !== null && msg.token !== undefined && msg.token !== peerToken) { takeGuest(from, msg.look, msg.token, true); return; }
      if (peer === from) { lastHeardMs = now(); if (!confirmed) hello(from); return; }
      // The same guest under a new relay id (the relay restarted, or it landed on another instance): it presents its
      // token. Only once the id it had has gone quiet: every page in the room hears the token, so a page replaying it
      // while the real guest is still sending is someone else (QA round 2, finding 3).
      if (peer !== null && peerToken !== null && msg.token === peerToken && now() - lastHeardMs > config.replaceSilentGuestMs) {
        peer = from; lastHeardMs = now(); hello(from); return;
      }
      const silent = now() - lastHeardMs > config.replaceSilentGuestMs;
      if (peer !== null && status !== 'left' && !silent) { post(from, { type: 'refuse', reason: 'full' }); return; }
      takeGuest(from, msg.look, msg.token ?? null);
      return;
    }
    if (role === 'guest' && msg.type === 'hello') {
      if (status === 'refused') return;
      const sameHost = peerToken !== null && msg.token === peerToken;
      // The same host under a new relay id: carry on with it, but only once its old id has gone quiet (a page replaying
      // the token while the real host is still sending is someone else).
      const hostQuiet = now() - lastHeardMs > config.replaceSilentGuestMs;
      if (peer !== null && peer !== from && sameHost && hostQuiet) peer = from;
      // The same relay seat with another token is a new page of the host's tab (it reloaded and kept its seat).
      else if (peer !== null && (peer !== from || (status === 'left' && leftByBye) || (peerToken !== null && msg.token !== undefined && msg.token !== peerToken))) {
        // Another host page in this room: only once ours has gone (it said goodbye, or went quiet), and only with the
        // same world; then the handshake starts again with it (the host reloaded, or closed and reopened its link).
        const gone = status === 'left' || now() - lastHeardMs > config.replaceSilentGuestMs;
        if (!gone) return;
        if (!sameWorld(msg.world)) { otherWorld = true; return; }
        newHost(from);
      }
      // Once past the handshake a hello only repeats it: a different build then is not this host, and is ignored.
      if (msg.build !== options.build) { if (status !== 'waiting') return; post(from, { type: 'refuse', reason: 'version' }); refuse('version'); return; }
      if (peer === null) handshakeFromMs = now();
      peer = from;
      peerToken = msg.token ?? null;
      otherWorld = false;
      if (world === null) world = msg.world;
      remoteLook = msg.look;
      refused = null;
      lastHeardMs = now();
      post(from, { type: 'welcome', look: options.look });
      return;
    }
    if (msg.type === 'refuse' && status === 'waiting') {
      // A full room may free up (a silent guest is replaced): keep asking. Another version is final.
      if (msg.reason === 'full') refused = 'full'; else refuse(msg.reason);
      return;
    }
    if (from !== peer) return;
    lastHeardMs = now();
    // The same player is heard again after a silence: pick up where it was.
    if (status === 'left' && !leftByBye && msg.type !== 'bye') connect(true);
    switch (msg.type) {
      case 'welcome': remoteLook = msg.look; if (role === 'host' && status === 'waiting') connect(false); break;
      case 'ping': if (role === 'host') post(from, { type: 'pong', t0: msg.t0, hostMs: clock.nowMs() }); break;
      case 'pong': clock.onPong(msg.t0, msg.hostMs); break;
      case 'state':
        if (role === 'guest' && status === 'waiting') connect(false);
        receivedStates++;
        remoteCandle.push(msg.body, msg.atMs, clock.nowMs());
        break;
      case 'event': if (events.accept(msg.id)) {
          inbox.push({ id: msg.id, atMs: msg.atMs, event: msg.event });
          // Read once a frame; if it is not, the newest are kept (each was acknowledged, but a flood must not pile up).
          if (inbox.length > config.maxQueuedMessages) inbox.shift();
        }
        break;
      case 'ack': events.onAck(msg.ids); break;
      case 'bye': leave(true); break;
      default: break;
    }
  }

  return {
    role,
    status: () => status,
    refusedReason: () => refused,
    world: () => world,
    remoteLook: () => remoteLook,
    nowMs: () => clock.nowMs(),
    update(local, localAtMs) {
      if (transport.state() === 'closed') return;
      const myId = self();
      for (const delivery of transport.receive()) {
        // Only the parser reads what arrived; this loop sees its typed, frozen result and the connection's stamp.
        const parsed = parseEnvelope(delivery.data, options.limits);
        if (parsed.ok) {
          // Who sent it: the relay's stamp when there is one (no player can speak as another), else the envelope's `from`.
          const from = delivery.sender ?? parsed.envelope.from;
          if (from === myId || (parsed.envelope.to !== '*' && parsed.envelope.to !== myId)) continue;
          handle(from, parsed.envelope.msg);
        } else if (parsed.reason === 'version' && status === 'waiting' && (parsed.type === 'join' || parsed.type === 'hello')) {
          // Another protocol version: say so, politely, and (as a guest) stop asking.
          post(delivery.sender ?? parsed.from, { type: 'refuse', reason: 'version' });
          if (role === 'guest') refuse('version');
        } else if (parsed.reason === 'version' && parsed.type === 'refuse' && role === 'guest' && status === 'waiting') refuse('version');
      }
      const t = now();
      if (status === 'refused') return;
      if (role === 'guest') {
        // Asking: while waiting, and whenever the host has gone quiet or left (it may come back under a new relay id or
        // as a new page): quickly at first, then every few seconds, then not at all after ten minutes.
        const quietMs = t - lastHeardMs;
        const asking = status === 'waiting' || (peer !== null && quietMs > config.replaceSilentGuestMs && quietMs < STOP_ASKING_MS) || (status === 'left' && quietMs < STOP_ASKING_MS);
        const every = status === 'waiting' || quietMs < ASK_QUICKLY_MS ? config.joinEveryMs : ASK_SLOWLY_EVERY_MS;
        if (asking && t - lastJoinMs >= every) { lastJoinMs = t; post('*', { type: 'join', build: options.build, look: options.look, token }); }
        if (status === 'waiting' && peer !== null && t - handshakeFromMs > config.handshakeTimeoutMs) { refuse('timeout'); return; }
      }
      if (role === 'host' && status === 'waiting' && peer !== null) {
        if (t - handshakeFromMs > config.handshakeTimeoutMs) { peer = null; remoteLook = null; }
        else if (t - lastHelloMs >= config.joinEveryMs) hello(peer);
      }
      if (status === 'connected' && t - lastHeardMs > config.silentAfterMs) leave(false);
      if (peer === null) return;
      // The guest sets its clock as soon as it knows the host, so its first states are stamped right.
      if (role === 'guest' && status !== 'left' && t - lastPingMs >= (pings < QUICK_PINGS ? QUICK_PING_MS : config.pingEveryMs)) {
        lastPingMs = t; pings++;
        post(peer, { type: 'ping', t0: clock.localMs() });
      }
      // After a silence this side keeps sending its candle, so the other side can pick up again when it hears it.
      const silentLeft = status === 'left' && !leftByBye;
      if (status !== 'connected' && !silentLeft) return;
      // At most `sendHz`: a state goes on the first frame at least 1000 / sendHz after the last (16.7 to 20 Hz at 60 fps).
      if (t - lastStateMs >= 1000 / config.sendHz && clock.synced()) {
        lastStateMs = t;
        sentStates++;
        post(peer, { type: 'state', seq: ++seq, atMs: roundTimeForWire(Math.min(localAtMs ?? Number.POSITIVE_INFINITY, clock.nowMs())), body: roundBodyForWire(local) });
      }
      if (silentLeft) return;
      for (const message of events.due(t)) post(peer, message);
      for (const ids of ackChunks(events.takeAcks())) post(peer, { type: 'ack', ids });
    },
    remote(atMs) { return status === 'connected' || status === 'left' ? remoteCandle.at(atMs) : null; },
    remoteAlpha() {
      const fade = Math.max(1, config.fadeMs);
      if (status === 'connected') return isResumed ? Math.min(1, (now() - connectedAtMs) / fade) : 1;
      if (status === 'left' && leftAtMs !== null) return Math.max(0, 1 - (now() - leftAtMs) / fade);
      return 0;
    },
    connectionId: () => connections,
    resumed: () => status === 'connected' && isResumed,
    peerId: () => peer,
    peerPlayer: () => (peer === null ? null : peerToken ?? peer),
    sendEvent(event, atMs) {
      const message = events.send(event, atMs ?? clock.nowMs(), now());
      if (status === 'connected' && peer !== null) post(peer, message);
      return message.id;
    },
    takeEvents() { const taken = inbox; inbox = []; return taken; },
    otherWorld: () => otherWorld,
    link: () => ({ state: transport.state(), trouble: transport.trouble(), others: transport.others() }),
    stats: () => ({ sentStates, receivedStates, pendingEvents: events.pending(), delayMs: remoteCandle.delayMs(), rttMs: clock.rttMs() }),
    close() {
      if (peer !== null && transport.state() === 'open') for (let i = 0; i < 3; i++) post(peer, { type: 'bye' });
      status = status === 'connected' ? 'left' : status;
      transport.close();
    },
  };
}
