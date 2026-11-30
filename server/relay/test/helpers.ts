/**
 * Test helpers: start a relay on a free port, and a small client that records what it hears and how it was closed.
 */
import WebSocket from 'ws';
import { DEFAULT_CONFIG, type RelayConfig } from '../src/config.ts';
import { startRelay, type Relay } from '../src/relay.ts';

export const ORIGIN = 'https://lightenup.srishan.work';

/** A relay on a free port with the given changes to the default limits; its log lines are collected. */
export async function relayFor(changes: Partial<RelayConfig> = {}): Promise<{ relay: Relay; logs: string[] }> {
  const logs: string[] = [];
  const relay = await startRelay({ ...DEFAULT_CONFIG, maxConnectionsPerAddress: 100, ...changes }, 0, (message, fields) => logs.push(JSON.stringify({ message, ...fields })));
  return { relay, logs };
}

export interface TestClient {
  ws: WebSocket;
  /** Every message heard, parsed. */
  heard: Record<string, unknown>[];
  opened: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
  /** Refused before opening: the HTTP status of the upgrade's answer. */
  refused: Promise<number>;
  send(value: unknown): void;
  /** Wait until a heard message passes `test` (or fail after `ms`). */
  waitFor(test: (m: Record<string, unknown>) => boolean, ms?: number): Promise<Record<string, unknown>>;
}

export function client(port: number, room: string, options: { origin?: string | null; path?: string } = {}): TestClient {
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? '/play'}?room=${encodeURIComponent(room)}`, origin === null ? {} : { origin });
  const heard: Record<string, unknown>[] = [];
  const listeners: (() => void)[] = [];
  ws.on('message', (data) => { heard.push(JSON.parse(String(data)) as Record<string, unknown>); for (const l of [...listeners]) l(); });
  ws.on('error', () => { /* reported through close or refused */ });
  const opened = new Promise<void>((resolve) => ws.once('open', () => resolve()));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: String(reason) })));
  const refused = new Promise<number>((resolve) => ws.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); ws.terminate(); }));
  return {
    ws, heard, opened, closed, refused,
    send(value) { ws.send(typeof value === 'string' ? value : JSON.stringify(value)); },
    waitFor(test, ms = 2000) {
      return new Promise((resolve, reject) => {
        const check = (): boolean => {
          const found = heard.find(test);
          if (found) { resolve(found); return true; }
          return false;
        };
        if (check()) return;
        const timer = setTimeout(() => reject(new Error(`timed out; heard ${JSON.stringify(heard)}`)), ms);
        const listener = (): void => { if (check()) { clearTimeout(timer); listeners.splice(listeners.indexOf(listener), 1); } };
        listeners.push(listener);
      });
    },
  };
}

/** A client that has said hello and been welcomed: its id and resume key. */
export async function seated(port: number, room: string, resume?: { id: string; key: string }): Promise<TestClient & { id: string; key: string }> {
  const c = client(port, room);
  await c.opened;
  c.send(resume ? { t: 'hi', resume } : { t: 'hi' });
  const welcome = await c.waitFor((m) => m.t === 'welcome');
  return Object.assign(c, { id: String(welcome.id), key: String(welcome.key) });
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
