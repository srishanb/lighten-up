/**
 * A bare WebSocket client over a TCP socket, for tests that need to misbehave: send pings, fragments or messages
 * after the relay has closed it, and ignore the relay's close frame. Frames are masked with a zero key (allowed).
 */
import { connect, type Socket } from 'node:net';
import { ORIGIN } from './helpers.ts';

export interface RawClient {
  socket: Socket;
  /** Bytes received after the upgrade answer. */
  received(): number;
  /** True once the relay has closed the TCP connection. */
  ended(): boolean;
  frame(opcode: number, payload: Buffer, fin?: boolean): void;
  text(value: unknown): void;
}

export function rawClient(port: number, room: string, headers: Record<string, string> = {}): Promise<RawClient> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let upgraded = false, received = 0, ended = false, buffer = '';
    socket.on('error', () => { ended = true; });
    socket.on('close', () => { ended = true; });
    const extra = Object.entries({ Origin: ORIGIN, ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    socket.write(`GET /play?room=${room} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
    const client: RawClient = {
      socket,
      received: () => received,
      ended: () => ended,
      frame(opcode, payload, fin = true) {
        const head = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length])
          : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126, payload.length >> 8, payload.length & 255]);
        if (!ended) socket.write(Buffer.concat([head, Buffer.alloc(4), payload]));
      },
      text(value) { client.frame(1, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))); },
    };
    socket.on('data', (chunk) => {
      if (upgraded) { received += chunk.length; return; }
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      if (!buffer.startsWith('HTTP/1.1 101')) { reject(new Error(buffer.split('\r\n')[0])); socket.destroy(); return; }
      upgraded = true;
      received += buffer.length - end - 4;
      resolve(client);
    });
  });
}
