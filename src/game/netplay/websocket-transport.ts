/**
 * The transport through our relay (server/relay, Decision D-38b): the browser's own `WebSocket`, no library.
 *
 * Connecting: it opens `<relay>/play?room=CODE`, says hello, and is `open` once the relay welcomes it with an id (the
 * id the relay stamps on everything this end sends) and a key. Until then, and while reconnecting, what the game sends
 * waits in a small queue: a newer message with the same `latest` key (a state, a ping) replaces the waiting one, and
 * past `maxSendQueue` the oldest is dropped; reliable events are resent by the session anyway.
 *
 * Reconnecting: a connection that ends without `close()` (Cloud Run cuts every WebSocket at its request timeout, at
 * most 60 minutes; a network change; a relay restart) is opened again after a delay that doubles from
 * `reconnectMinMs` to `reconnectMaxMs`, with jitter so two players do not retry in step. The hello then carries the id
 * and key, so the relay gives this end the same id back and the other game sees the same player: the session picks up
 * through its usual resume path (a silence, then the same player heard again). A full room or a busy relay is retried
 * every `fullRetryMs`; an idle close (the tab sent nothing for minutes) reconnects when the game next sends.
 *
 * Received messages: kept to the newest `maxQueuedMessages` (as the BroadcastChannel transport does), each with the
 * relay's stamp as its sender. Nothing here throws into the game. Solo play never creates this transport.
 */
import type { NetplayConfig } from '../../config/netplay.config';
import type { Delivery, SendOptions, Transport, TransportState, TransportTrouble } from './transport';

/** The parts of the browser's WebSocket this transport uses (a test passes a fake). */
export interface SocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type SocketFactory = (url: string) => SocketLike;

/** The relay's close codes this transport acts on (server/relay/src/wire.ts). */
const CLOSE_ROOM_FULL = 4001, CLOSE_BAD_ROOM = 4002, CLOSE_BUSY = 4005, CLOSE_IDLE = 4006, CLOSE_REPLACED = 4009;
/** WebSocket.OPEN. */
const OPEN = 1;
/** The relay's ids: 8 lowercase letters and digits. */
const RELAY_ID = /^[a-z0-9]{8}$/;

export type RelayTransportConfig = Pick<NetplayConfig, 'maxQueuedMessages' | 'maxSendQueue' | 'maxMessageBytes' | 'maxBufferedBytes'
  | 'reconnectMinMs' | 'reconnectMaxMs' | 'unreachableAfterMs' | 'fullRetryMs' | 'aloneReconnectMs'>;
/** The longest wait between reconnects while alone in a room this end shared before (ms). */
const ALONE_RECONNECT_MAX_MS = 5 * 60_000;

export interface WebSocketTransportOptions {
  /** The relay's address, `wss://...` (or `ws://localhost:...` in development). */
  relayUrl: string;
  room: string;
  config: RelayTransportConfig;
  /** Makes a socket; the browser's `WebSocket` by default. */
  socket?: SocketFactory;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Keeps the seat across reloads of the same tab (optional). */
  seatStore?: SeatStore;
}

interface Queued { text: string; latest?: string }

/** A seat the relay gave this page: its id and its key. */
export interface Seat { id: string; key: string }
/**
 * Where a page keeps its seat for the life of its tab, so a reload comes back as the same seat instead of a new one
 * (five quick reloads used to fill the room with absent seats for two minutes). The game passes the tab's
 * `sessionStorage` (connect.ts); tests pass nothing.
 */
export interface SeatStore { load(): Seat | null; save(seat: Seat | null): void }

/** The address to open: the relay's base address with `/play?room=CODE`. */
export function relayRoomUrl(relayUrl: string, room: string): string {
  return `${relayUrl.replace(/\/+$/, '')}/play?room=${encodeURIComponent(room)}`;
}

/** The stored seat, if it has the relay's shape (anything else is ignored). */
function readSeat(store: SeatStore | undefined): Seat | null {
  const seat = store?.load() ?? null;
  return seat && RELAY_ID.test(seat.id) && /^[A-Za-z0-9_-]{22}$/.test(seat.key) ? seat : null;
}

const browserSocket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;

export function createWebSocketTransport(options: WebSocketTransportOptions): Transport {
  const { config } = options;
  const makeSocket = options.socket ?? browserSocket;
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const url = relayRoomUrl(options.relayUrl, options.room);

  let socket: SocketLike | null = null;
  let welcomed = false;
  let closedByGame = false;
  let finished = false;
  let everOpen = false;
  let idle = false;
  let trouble: TransportTrouble | null = null;
  let seat: Seat | null = readSeat(options.seatStore);
  let attempts = 0;
  let firstTryMs = now();
  let timer: unknown = null;
  let inbox: Delivery[] = [];
  let queue: Queued[] = [];
  /** The other players in the room, as the relay says (welcome, joined, left). */
  const others = new Set<string>();
  let hadOthers = false;
  let aloneTimer: unknown = null;
  let aloneTries = 0;

  const enqueue = (item: Queued): void => {
    if (item.latest !== undefined) queue = queue.filter((q) => q.latest !== item.latest);
    queue.push(item);
    while (queue.length > config.maxSendQueue) queue.shift();
  };
  const write = (item: Queued): void => {
    // Backed up (a slow network): drop what only matters while newest; keep the rest.
    if (socket === null || (item.latest !== undefined && socket.bufferedAmount > config.maxBufferedBytes)) return;
    try { socket.send(item.text); } catch { /* the close event follows */ }
  };
  const schedule = (ms: number): void => {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => { timer = null; connect(); }, ms);
  };
  const backoff = (): number => {
    const base = Math.min(config.reconnectMaxMs, config.reconnectMinMs * 2 ** Math.min(attempts, 16));
    attempts++;
    return base * (0.5 + random() * 0.5);
  };

  function onMessage(raw: unknown): void {
    if (typeof raw !== 'string' || raw.length > config.maxMessageBytes + 256) return;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return; }
    if (typeof value !== 'object' || value === null) return;
    const m = value as Record<string, unknown>;
    if (m.t === 'msg') {
      if (!welcomed || typeof m.from !== 'string' || !RELAY_ID.test(m.from)) return;
      inbox.push({ data: m.data, sender: m.from });
      if (inbox.length > config.maxQueuedMessages) inbox.shift();
      return;
    }
    if (m.t === 'welcome' && typeof m.id === 'string' && RELAY_ID.test(m.id) && typeof m.key === 'string' && m.key.length <= 64) {
      seat = { id: m.id, key: m.key };
      options.seatStore?.save(seat);
      welcomed = true;
      others.clear();
      if (Array.isArray(m.peers)) for (const peer of m.peers.slice(0, 16)) if (typeof peer === 'string' && RELAY_ID.test(peer)) others.add(peer);
      roomChanged();
      everOpen = true;
      attempts = 0;
      trouble = null;
      const waiting = queue;
      queue = [];
      for (const item of waiting) write(item);
    }
    // Who is in the room: for the status line (nobody hosting yet) and to notice being left alone.
    if ((m.t === 'joined' || m.t === 'left') && welcomed && typeof m.id === 'string' && RELAY_ID.test(m.id) && m.id !== seat?.id) {
      if (m.t === 'joined') { if (others.size < 16) others.add(m.id); } else others.delete(m.id);
      roomChanged();
    }
  }

  /**
   * Alone in a room this end shared: Cloud Run may briefly run a second instance, and a reconnect that landed there is
   * in a different room of the same code. So after `aloneReconnectMs` alone it reconnects (as the same seat), waiting
   * twice as long each time it is still alone, up to five minutes.
   */
  function roomChanged(): void {
    if (others.size > 0) { hadOthers = true; aloneTries = 0; if (aloneTimer !== null) { clearTimer(aloneTimer); aloneTimer = null; } return; }
    if (!hadOthers || aloneTimer !== null) return;
    const wait = Math.min(ALONE_RECONNECT_MAX_MS, config.aloneReconnectMs * 2 ** Math.min(aloneTries, 16));
    aloneTimer = setTimer(() => {
      aloneTimer = null;
      if (closedByGame || finished || others.size > 0 || socket === null || !welcomed) return;
      aloneTries++;
      const old = socket;
      socket = null;
      welcomed = false;
      try { old.close(1000, 'alone'); } catch { /* already closing */ }
      connect();
    }, wait);
  }

  function onClose(code: number): void {
    socket = null;
    welcomed = false;
    others.clear();
    if (closedByGame || finished) return;
    if (code === CLOSE_BAD_ROOM) { finished = true; trouble = 'unreachable'; return; }
    if (code === CLOSE_IDLE) { idle = true; return; }
    // Another page took this seat with its key (a copy of this tab): give the seat up and come back as a new one, so the
    // two never take it from each other in turn.
    if (code === CLOSE_REPLACED) { seat = null; options.seatStore?.save(null); schedule(backoff()); return; }
    if (code === CLOSE_ROOM_FULL || code === CLOSE_BUSY) { trouble = code === CLOSE_ROOM_FULL ? 'full' : 'busy'; schedule(config.fullRetryMs); return; }
    if (everOpen) trouble = 'reconnecting';
    schedule(backoff());
  }

  function connect(): void {
    if (closedByGame || finished || socket !== null) return;
    idle = false;
    let opened: SocketLike;
    try { opened = makeSocket(url); } catch { finished = true; trouble = 'unreachable'; return; }
    socket = opened;
    opened.onopen = () => {
      try { opened.send(JSON.stringify(seat ? { t: 'hi', resume: seat } : { t: 'hi' })); } catch { /* the close event follows */ }
    };
    opened.onmessage = (event) => { if (socket === opened) onMessage(event.data); };
    // Browsers follow an error with a close event; Node 22's WebSocket does not after a failed connection (seen on
    // v22.23: only `error`, still CONNECTING). So an error counts as the close, and a later close is ignored.
    opened.onerror = () => {
      if (socket !== opened) return;
      onClose(1006); // forgets this socket first, so the close below cannot come back here
      try { opened.close(); } catch { /* not open yet */ }
    };
    opened.onclose = (event) => { if (socket === opened) onClose(event.code); };
  }

  firstTryMs = now();
  connect();

  return {
    send(data, sendOptions?: SendOptions) {
      if (closedByGame || finished) return;
      let text: string;
      try { text = JSON.stringify(data); } catch { return; }
      if (typeof text !== 'string' || text.length > config.maxMessageBytes) return;
      const item: Queued = sendOptions?.latest !== undefined ? { text, latest: sendOptions.latest } : { text };
      if (welcomed && socket !== null && socket.readyState === OPEN) { write(item); return; }
      enqueue(item);
      if (idle) connect();
    },
    receive() { const taken = inbox; inbox = []; return taken; },
    state: (): TransportState => (closedByGame || finished ? 'closed' : welcomed ? 'open' : 'connecting'),
    trouble() {
      if (closedByGame) return null;
      // A first connection that has not worked for a while: the relay is down, or a network blocks it.
      if (trouble === null && !everOpen && now() - firstTryMs >= config.unreachableAfterMs) return 'unreachable';
      return trouble;
    },
    selfId: () => seat?.id ?? null,
    others: () => (welcomed ? others.size : null),
    close() {
      if (closedByGame) return;
      closedByGame = true;
      if (timer !== null) { clearTimer(timer); timer = null; }
      if (aloneTimer !== null) { clearTimer(aloneTimer); aloneTimer = null; }
      const open = socket;
      socket = null;
      inbox = [];
      queue = [];
      try { open?.close(1000, 'bye'); } catch { /* already closing */ }
    },
  };
}
