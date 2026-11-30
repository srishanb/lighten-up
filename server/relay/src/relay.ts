/**
 * The relay: an HTTP server with a health path and a WebSocket room server on `/play?room=CODE`.
 *
 * On the upgrade request it checks, in order: the relay-wide outbound budget, the page's origin, the room code, the
 * connection cap and the per-address cap. Then a hello within `helloTimeoutMs`. Every frame a connection sends (game
 * messages, pings, pongs, fragments) counts against its two buckets: frames per second, and bytes per second counted
 * as they arrive on its socket. A flooder is closed; from that moment nothing it sends is forwarded, and it is cut
 * after `CLOSE_GRACE_MS` if it does not close. Every message is handed to the room's other players with the sender's
 * id stamped by the relay (rooms.ts, wire.ts).
 *
 * The outbound budget: everything the relay sends, together, goes through one token bucket (`egressBytesPerSecond`),
 * each frame counted with `WIRE_OVERHEAD_BYTES`. Forwarded game messages are dropped when it is spent (states come
 * again 20 times a second; the game resends reliable events until they are acknowledged). The relay's own small
 * messages (welcome, joined, left, pings) are charged even when it is spent, and an upgrade request is not answered
 * at all while it is. So the relay never sends more than the budget allows, whatever clients do.
 *
 * What it keeps: rooms and per-address connection counts in memory, nothing on disk. What it logs: counts only (rooms,
 * players, connections, distinct addresses, dropped messages) and the worst case at start, never a message, a room
 * code, an id or an address.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { HTTP_ANSWER_BYTES, UPGRADE_ANSWER_BYTES, WIRE_OVERHEAD_BYTES, worstCase, type RelayConfig } from './config.ts';
import { originAllowed } from './origin.ts';
import { createRooms, type Connection } from './rooms.ts';
import { createTokenBucket, type TokenBucket } from './token-bucket.ts';
import { CLOSE, ROOM_CODE, isJsonObject, parseHello } from './wire.ts';

/** A player that has not read this many bytes yet is behind: new messages to it are dropped (the game resends what matters). */
const MAX_BUFFERED_BYTES = 256 * 1024;
/** How long shutdown waits for connections to close politely before cutting them (ms). Cloud Run allows 10 s. */
const SHUTDOWN_GRACE_MS = 3000;
/** Plain HTTP: the largest request headers accepted (bytes), and how long a request may take to arrive (ms). */
const MAX_HEADER_BYTES = 8 * 1024;
const HEADERS_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A connection the relay closed is cut this long after (ms) if it has not finished closing. */
export const CLOSE_GRACE_MS = 1000;

export interface RelayStats {
  /** Bytes the relay has counted as sent, with the per-frame overhead (everything goes through the budget). */
  egressBytes: number;
  /** Forwarded copies dropped because the budget was spent. */
  dropped: number;
  /** Upgrade requests left unanswered because the budget was spent. */
  unanswered: number;
}

export interface Relay {
  /** The port it listens on (useful when started on port 0 in tests). */
  port(): number;
  /** Counts for tests and the log. */
  counts(): { rooms: number; players: number; connections: number; addresses: number };
  stats(): RelayStats;
  /** Close every room politely (code 1001) and stop listening. */
  close(): Promise<void>;
}

export type Log = (message: string, fields?: Record<string, number>) => void;

/** One line of JSON per entry, which Cloud Logging reads as a structured entry. */
export const consoleLog: Log = (message, fields = {}) => console.log(JSON.stringify({ severity: 'INFO', message, ...fields }));

/** The client's address: the last X-Forwarded-For entry (appended by Google's front end; a client cannot write it), or the socket's. */
export function clientAddress(request: IncomingMessage, mode: RelayConfig['clientAddress']): string {
  const socketAddress = request.socket.remoteAddress ?? 'unknown';
  if (mode === 'socket') return socketAddress;
  const header = request.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[header.length - 1] : header;
  const last = value?.split(',').map((part) => part.trim()).filter((part) => part !== '').pop();
  return last ?? socketAddress;
}

export function startRelay(config: RelayConfig, port: number, log: Log = consoleLog, now: () => number = Date.now): Promise<Relay> {
  const rooms = createRooms(config, now);
  // autoPong off: a client's pings are counted and never answered (browsers never send them), so they cost nothing.
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes, perMessageDeflate: false, clientTracking: true, autoPong: false });
  const egress: TokenBucket = createTokenBucket(config.egressBytesPerSecond, config.egressBurst, now());
  const stats: RelayStats = { egressBytes: 0, dropped: 0, unanswered: 0 };
  const perAddress = new Map<string, number>();
  const alive = new WeakMap<WebSocket, { pong: boolean; lastMessageMs: number }>();
  let droppedSinceLog = 0;
  let closing = false;

  /** Send through the budget. A droppable message is dropped when the budget is spent; the rest is charged. */
  const out = (ws: WebSocket, text: string, droppable: boolean): boolean => {
    if (ws.readyState !== ws.OPEN || ws.bufferedAmount >= MAX_BUFFERED_BYTES) return false;
    const cost = Buffer.byteLength(text) + WIRE_OVERHEAD_BYTES;
    if (droppable) {
      if (!egress.take(cost, now())) { stats.dropped++; droppedSinceLog++; return false; }
    } else egress.charge(cost, now());
    stats.egressBytes += cost;
    ws.send(text);
    return true;
  };
  /** Charge a frame the relay sends that is not a message (a ping, a close). */
  const chargeFrame = (bytes: number): void => { egress.charge(bytes + WIRE_OVERHEAD_BYTES, now()); stats.egressBytes += bytes + WIRE_OVERHEAD_BYTES; };

  /** Answer an upgrade with an error (its bytes were taken from the budget on arrival). */
  const refuseUpgrade = (socket: Duplex, status: number, text: string): void => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  /**
   * Plain HTTP (anything that is not a WebSocket upgrade): `/health` answers `ok`, anything else 404. Every answer is
   * taken from the outbound budget before a byte is written; with the budget spent the socket is destroyed with no
   * answer. One request per connection (`Connection: close`), so nothing can be pipelined or kept alive.
   */
  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    if (!egress.take(HTTP_ANSWER_BYTES, now())) { stats.unanswered++; request.socket.destroy(); return; }
    stats.egressBytes += HTTP_ANSWER_BYTES;
    // A plain health path for people and uptime checks (not ending in "z": Cloud Run reserves some such paths).
    const health = request.method === 'GET' && request.url === '/health';
    const body = health ? 'ok' : 'not found';
    response.writeHead(health ? 200 : 404, { 'content-type': 'text/plain', 'content-length': String(body.length), connection: 'close' });
    response.end(body);
  };
  // Small headers, short timeouts: a slow or oversized request is dropped (through 'clientError', below).
  const server: Server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, answer);
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = 1;
  // Every path where Node would write on its own is taken over, so nothing leaves outside the budget: a malformed
  // request, too-large headers or a timeout (Node would answer 400, 431 or 408) is destroyed with no answer; an
  // `Expect` header (Node would answer 100 Continue or 417) is answered like any request; CONNECT is dropped.
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('checkContinue', answer);
  server.on('checkExpectation', answer);
  server.on('connect', (_request: IncomingMessage, socket: Duplex) => socket.destroy());

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    // The budget is spent: no answer at all (an answer would be more bytes out).
    if (!egress.take(UPGRADE_ANSWER_BYTES, now())) { stats.unanswered++; socket.destroy(); return; }
    stats.egressBytes += UPGRADE_ANSWER_BYTES;
    if (closing) { refuseUpgrade(socket, 503, 'Service Unavailable'); return; }
    if (!originAllowed(request.headers.origin, config)) { refuseUpgrade(socket, 403, 'Forbidden'); return; }
    const url = new URL(request.url ?? '/', 'http://relay');
    const room = url.searchParams.get('room') ?? '';
    if (url.pathname !== '/play' || !ROOM_CODE.test(room)) { refuseUpgrade(socket, 404, 'Not Found'); return; }
    if (wss.clients.size >= config.maxConnections) { refuseUpgrade(socket, 503, 'Service Unavailable'); return; }
    const address = clientAddress(request, config.clientAddress);
    if ((perAddress.get(address) ?? 0) >= config.maxConnectionsPerAddress) { refuseUpgrade(socket, 429, 'Too Many Requests'); return; }
    // Every byte this connection sends counts, frame headers, pings and fragments included, before ws reads it.
    const bytes = createTokenBucket(config.bytesPerSecond, config.byteBurst, now());
    let overBytes: (() => void) | null = null;
    const count = (chunk: Buffer): void => { if (!bytes.take(chunk.length, now())) overBytes?.(); };
    if (head.length > 0) count(head);
    socket.on('data', count);
    perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const left = (perAddress.get(address) ?? 1) - 1;
      if (left <= 0) perAddress.delete(address); else perAddress.set(address, left);
    };
    socket.once('close', release);
    wss.handleUpgrade(request, socket, head, (ws) => onConnection(ws, room, (react) => { overBytes = react; }));
  });

  function onConnection(ws: WebSocket, room: string, onOverBytes: (react: () => void) => void): void {
    const frames = createTokenBucket(config.messagesPerSecond, config.messageBurst, now());
    const state = { pong: true, lastMessageMs: now() };
    alive.set(ws, state);
    let id: string | null = null;
    let shut = false;
    /** Close it, stop listening to it at once, and cut it if it does not finish closing. */
    const close = (code: number, reason: string): void => {
      if (shut) return;
      shut = true;
      chargeFrame(2 + Buffer.byteLength(reason));
      ws.close(code, reason);
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
    };
    const connection: Connection = { send: (text, droppable) => out(ws, text, droppable), close };
    const helloTimer = setTimeout(() => { if (id === null) close(CLOSE.noHello, 'no hello'); }, config.helloTimeoutMs);
    onOverBytes(() => close(CLOSE.tooFast, 'too many bytes'));
    const frame = (): boolean => {
      if (shut) return false;
      if (!frames.take(1, now())) { close(CLOSE.tooFast, 'too many messages'); return false; }
      return true;
    };

    ws.on('pong', () => { if (frame()) state.pong = true; });
    ws.on('ping', () => { frame(); });
    ws.on('error', () => { /* the close event follows; nothing to log about a player's connection */ });
    ws.on('message', (data, isBinary) => {
      if (!frame()) return;
      if (isBinary) { close(CLOSE.badMessage, 'text only'); return; }
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
      state.lastMessageMs = now();
      if (id !== null) {
        if (!isJsonObject(text)) { close(CLOSE.badMessage, 'not a JSON object'); return; }
        rooms.forward(room, id, text);
        return;
      }
      const hello = parseHello(text);
      if (!hello) { close(CLOSE.badMessage, 'expected a hello'); return; }
      const admitted = rooms.admit(room, hello, connection);
      if (!admitted.ok) { close(admitted.code, admitted.reason); return; }
      id = admitted.id;
      clearTimeout(helloTimer);
      out(ws, JSON.stringify({ t: 'welcome', id: admitted.id, key: admitted.key, room, peers: admitted.peers, max: config.maxPlayers }), false);
    });
    ws.on('close', () => {
      shut = true;
      clearTimeout(helloTimer);
      if (id !== null) rooms.leave(room, id, connection);
    });
  }

  // Liveness and idleness: a connection that did not answer the last ping is gone; one that sends no game message is idle.
  const heartbeat = setInterval(() => {
    const t = now();
    for (const ws of wss.clients) {
      const state = alive.get(ws);
      if (!state || ws.readyState !== ws.OPEN) continue;
      if (!state.pong) { ws.terminate(); continue; }
      if (t - state.lastMessageMs > config.idleMs) { chargeFrame(6); ws.close(CLOSE.idle, 'idle'); setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref(); continue; }
      state.pong = false;
      chargeFrame(2);
      try { ws.ping(); } catch { ws.terminate(); }
    }
  }, config.heartbeatMs);

  // Counts only, once a minute when they change.
  let lastCounts = '';
  const census = setInterval(() => {
    const counts = { ...rooms.counts(), connections: wss.clients.size, addresses: perAddress.size, dropped: droppedSinceLog };
    droppedSinceLog = 0;
    const text = JSON.stringify(counts);
    if (text !== lastCounts) { lastCounts = text; log('relay counts', counts); }
  }, 60_000);
  census.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.off('error', reject);
      const address = server.address();
      const listening = typeof address === 'object' && address ? address.port : port;
      const worst = worstCase(config);
      log('relay listening', { port: listening, maxPlayers: config.maxPlayers, maxRooms: config.maxRooms, maxConnections: config.maxConnections,
        maxConnectionsPerAddress: config.maxConnectionsPerAddress, egressBytesPerSecond: config.egressBytesPerSecond,
        worstCaseGiBPerHour: Math.round(worst.gibPerHour * 1000) / 1000, worstCaseGiBPerDay: Math.round(worst.gibPerDay * 100) / 100,
        worstCaseDollarsPerHour: worst.dollarsPerHour.worst, worstCaseDollarsPerDay: worst.dollarsPerDay.worst });
      resolve({
        port: () => listening,
        counts: () => ({ ...rooms.counts(), connections: wss.clients.size, addresses: perAddress.size }),
        stats: () => ({ ...stats }),
        close() {
          if (closing) return Promise.resolve();
          closing = true;
          clearInterval(heartbeat);
          clearInterval(census);
          log('relay stopping', { ...rooms.counts(), connections: wss.clients.size });
          rooms.closeAll(CLOSE.goingAway, 'relay restarting');
          for (const ws of wss.clients) ws.close(CLOSE.goingAway, 'relay restarting');
          return new Promise<void>((done) => {
            const cut = setTimeout(() => { for (const ws of wss.clients) ws.terminate(); }, SHUTDOWN_GRACE_MS);
            server.close(() => { clearTimeout(cut); wss.close(); done(); });
            // server.close waits for open HTTP connections; WebSockets count, so it finishes once they are closed.
            server.closeIdleConnections();
          });
        },
      });
    });
  });
}
