/**
 * The relay: an HTTP server with a health path and a WebSocket room server on `/play?room=CODE`.
 *
 * Per connection it checks, in order: the page's origin (on the upgrade request), the room code, the connection cap,
 * then a hello within `helloTimeoutMs`, and for every message its size (the ws library closes a larger one with
 * 1009), two token buckets (messages and bytes per second) and that it is one JSON object. Every message is handed
 * to the room's other players with the sender's id stamped by the relay (rooms.ts, wire.ts).
 *
 * What it keeps: rooms in memory, nothing on disk. What it logs: counts of rooms and players, never a message, a room
 * code, an id or an address.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { RelayConfig } from './config.ts';
import { originAllowed } from './origin.ts';
import { createRooms, type Connection } from './rooms.ts';
import { createTokenBucket } from './token-bucket.ts';
import { CLOSE, ROOM_CODE, isJsonObject, parseHello } from './wire.ts';

/** A player that has not read this many bytes yet is behind: new messages to it are dropped (the game resends what matters). */
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** How long shutdown waits for connections to close politely before cutting them (ms). Cloud Run allows 10 s. */
const SHUTDOWN_GRACE_MS = 3000;

export interface Relay {
  /** The port it listens on (useful when started on port 0 in tests). */
  port(): number;
  /** Counts for tests and the log. */
  counts(): { rooms: number; players: number; connections: number };
  /** Close every room politely (code 1001) and stop listening. */
  close(): Promise<void>;
}

export type Log = (message: string, fields?: Record<string, number>) => void;

/** One line of JSON per entry, which Cloud Logging reads as a structured entry. */
export const consoleLog: Log = (message, fields = {}) => console.log(JSON.stringify({ severity: 'INFO', message, ...fields }));

function refuseUpgrade(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function startRelay(config: RelayConfig, port: number, log: Log = consoleLog, now: () => number = Date.now): Promise<Relay> {
  const rooms = createRooms(config);
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes, perMessageDeflate: false, clientTracking: true });
  const alive = new WeakMap<WebSocket, { pong: boolean; lastMessageMs: number }>();
  let closing = false;

  const server: Server = createServer((request, response) => {
    // A plain health path for people and uptime checks (not ending in "z": Cloud Run reserves some such paths).
    if (request.method === 'GET' && request.url === '/health') { response.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
    response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  });

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    if (closing) { refuseUpgrade(socket, 503, 'Service Unavailable'); return; }
    if (!originAllowed(request.headers.origin, config)) { refuseUpgrade(socket, 403, 'Forbidden'); return; }
    const url = new URL(request.url ?? '/', 'http://relay');
    const room = url.searchParams.get('room') ?? '';
    if (url.pathname !== '/play' || !ROOM_CODE.test(room)) { refuseUpgrade(socket, 404, 'Not Found'); return; }
    if (wss.clients.size >= config.maxConnections) { refuseUpgrade(socket, 503, 'Service Unavailable'); return; }
    wss.handleUpgrade(request, socket, head, (ws) => onConnection(ws, room));
  });

  function onConnection(ws: WebSocket, room: string): void {
    const messages = createTokenBucket(config.messagesPerSecond, config.messageBurst, now());
    const bytes = createTokenBucket(config.bytesPerSecond, config.byteBurst, now());
    const state = { pong: true, lastMessageMs: now() };
    alive.set(ws, state);
    let id: string | null = null;
    const connection: Connection = {
      send(text) { if (ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_BUFFERED_BYTES) ws.send(text); },
      close(code, reason) { ws.close(code, reason); },
    };
    const helloTimer = setTimeout(() => { if (id === null) ws.close(CLOSE.noHello, 'no hello'); }, config.helloTimeoutMs);

    ws.on('pong', () => { state.pong = true; });
    ws.on('error', () => { /* the close event follows; nothing to log about a player's connection */ });
    ws.on('message', (data, isBinary) => {
      if (isBinary) { ws.close(CLOSE.badMessage, 'text only'); return; }
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
      const t = now();
      if (!messages.take(1, t) || !bytes.take(Buffer.byteLength(text), t)) { ws.close(CLOSE.tooFast, 'too many messages'); return; }
      state.lastMessageMs = t;
      if (id !== null) {
        if (!isJsonObject(text)) { ws.close(CLOSE.badMessage, 'not a JSON object'); return; }
        rooms.forward(room, id, text);
        return;
      }
      const hello = parseHello(text);
      if (!hello) { ws.close(CLOSE.badMessage, 'expected a hello'); return; }
      const admitted = rooms.admit(room, hello, connection);
      if (!admitted.ok) { ws.close(admitted.code, admitted.reason); return; }
      id = admitted.id;
      clearTimeout(helloTimer);
      ws.send(JSON.stringify({ t: 'welcome', id: admitted.id, key: admitted.key, room, peers: admitted.peers, max: config.maxPlayers }));
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (id !== null) rooms.leave(room, id, connection);
    });
  }

  // Liveness and idleness: a connection that did not answer the last ping is gone; one that sends no game message is idle.
  const heartbeat = setInterval(() => {
    const t = now();
    for (const ws of wss.clients) {
      const state = alive.get(ws);
      if (!state) continue;
      if (!state.pong) { ws.terminate(); continue; }
      if (t - state.lastMessageMs > config.idleMs) { ws.close(CLOSE.idle, 'idle'); continue; }
      state.pong = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }
  }, config.heartbeatMs);

  // Counts only, once a minute when they change.
  let lastCounts = '';
  const census = setInterval(() => {
    const counts = { ...rooms.counts(), connections: wss.clients.size };
    const text = JSON.stringify(counts);
    if (text !== lastCounts) { lastCounts = text; log('relay counts', counts); }
  }, 60_000);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.off('error', reject);
      const address = server.address();
      const listening = typeof address === 'object' && address ? address.port : port;
      log('relay listening', { port: listening, maxPlayers: config.maxPlayers, maxRooms: config.maxRooms, maxConnections: config.maxConnections });
      resolve({
        port: () => listening,
        counts: () => ({ ...rooms.counts(), connections: wss.clients.size }),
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
