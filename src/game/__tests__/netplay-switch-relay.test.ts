/**
 * Phase B's switch and the solo guard: room codes, which connection `?mp=` picks (relay, BroadcastChannel, the
 * development override), the join link, and that solo play never reaches a WebSocket (binding rule 3, D-38).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GAME_CONFIG } from '../../config/game.config';
import { NETPLAY_CONFIG } from '../../config/netplay.config';
import { createNetplaySessionFor, createNetplayTransport } from '../netplay/connect';
import { ROOM_ALPHABET, makeRoomCode } from '../netplay/room-code';
import { readNetplaySwitch } from '../netplay/switch';

const RELAY = 'wss://relay.example.run.app';
const PAGE = 'https://lightenup.srishan.work/';

describe('room codes', () => {
  it('six characters from an alphabet with no vowels and no look-alikes', () => {
    expect(ROOM_ALPHABET).not.toMatch(/[AEIOU01IL]/);
    let n = 0;
    const code = makeRoomCode(() => n++);
    expect(code).toBe('BCDFGH');
    for (let i = 0; i < 200; i++) expect(makeRoomCode((k) => Math.floor(Math.random() * k))).toMatch(/^[BCDFGHJKMNPQRSTVWXZ2-9]{6}$/);
    expect(makeRoomCode(() => 999)).toBe('999999');
  });
});

describe('which connection the switch picks', () => {
  it('the relay when an address is configured, with a join link to send', () => {
    const choice = readNetplaySwitch('?mp=host', { relayUrl: RELAY, pageUrl: PAGE, randomInt: () => 0 });
    expect(choice).toEqual({ role: 'host', room: 'BBBBBB', via: 'relay', relayUrl: RELAY, joinUrl: `${PAGE}?mp=join&room=BBBBBB`, roomMade: true });
  });

  it('BroadcastChannel with &local=1, or when no relay is configured (today: nothing breaks before the deploy)', () => {
    expect(readNetplaySwitch('?mp=host&room=K7&local=1', { relayUrl: RELAY, pageUrl: PAGE })).toMatchObject({ via: 'local', relayUrl: null, joinUrl: `${PAGE}?mp=join&room=K7&local=1` });
    expect(readNetplaySwitch('?mp=join&room=K7', { relayUrl: '', pageUrl: PAGE })).toMatchObject({ via: 'local' });
    expect(readNetplaySwitch('?mp=join&room=K7')).toMatchObject({ via: 'local' });
    expect(NETPLAY_CONFIG.relayUrl).toBe('');
  });

  it('?relay= works in development builds only, and only for wss:// or a local ws:// address', () => {
    expect(readNetplaySwitch('?mp=host&room=K7&relay=ws://localhost:3035', { dev: true, pageUrl: PAGE }))
      .toMatchObject({ via: 'relay', relayUrl: 'ws://localhost:3035', joinUrl: `${PAGE}?mp=join&room=K7&relay=ws%3A%2F%2Flocalhost%3A3035` });
    expect(readNetplaySwitch('?mp=host&room=K7&relay=ws://localhost:3035', { dev: false })).toMatchObject({ via: 'local' });
    expect(readNetplaySwitch('?mp=host&room=K7&relay=ws://evil.example:80', { dev: true })).toMatchObject({ via: 'local' });
    expect(readNetplaySwitch('?mp=host&room=K7&relay=https://evil.example', { dev: true, relayUrl: RELAY })).toMatchObject({ relayUrl: RELAY });
    // A configured address must be wss:// (a plain ws:// one is ignored, so a typo never sends play in the clear).
    expect(readNetplaySwitch('?mp=host&room=K7', { relayUrl: 'ws://relay.example' })).toMatchObject({ via: 'local' });
  });
});

describe('solo play never touches the network', () => {
  const realWebSocket = globalThis.WebSocket;
  afterEach(() => { globalThis.WebSocket = realWebSocket; });

  it('without ?mp= there is no switch, no transport, no session, and no WebSocket is constructed', () => {
    let constructed = 0;
    globalThis.WebSocket = class { constructor() { constructed++; } } as unknown as typeof WebSocket;
    let factoryCalls = 0;
    const socket = () => { factoryCalls++; throw new Error('a socket was opened in solo play'); };
    for (const search of ['', '?seed=4', '?walls=1', '?mp=', '?mp=solo&room=x', '?relay=wss://relay.example']) {
      const choice = readNetplaySwitch(search, { dev: true, relayUrl: RELAY });
      expect(choice).toBeNull();
      expect(createNetplayTransport(choice, NETPLAY_CONFIG, socket)).toBeNull();
      expect(createNetplaySessionFor({ choice, config: NETPLAY_CONFIG, gameConfig: GAME_CONFIG, build: 'b', candleSeed: 1, world: { seed: 1, walls: false }, socket })).toBeUndefined();
    }
    expect(factoryCalls).toBe(0);
    expect(constructed).toBe(0);
  });

  it('with ?mp= and a relay, the transport is the only thing that opens a socket', () => {
    const opened: string[] = [];
    const socket = (url: string) => { opened.push(url); return { readyState: 0, bufferedAmount: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }; };
    const choice = readNetplaySwitch('?mp=join&room=ABC123', { relayUrl: RELAY });
    const session = createNetplaySessionFor({ choice, config: NETPLAY_CONFIG, gameConfig: GAME_CONFIG, build: 'b', candleSeed: 1, world: { seed: 1, walls: false }, socket });
    expect(opened).toEqual([`${RELAY}/play?room=ABC123`]);
    session?.close();
  });

  /** Every source file under src/, without tests. */
  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (name !== '__tests__') out.push(...sources(path)); }
      else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(path);
    }
    return out;
  }

  it('only websocket-transport.ts names WebSocket; only connect.ts makes it; only the game entry calls connect.ts', () => {
    const root = join(__dirname, '..', '..');
    // Code only: comments may name things freely.
    const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
    const files = sources(root).map((path) => ({ path: path.slice(root.length + 1).replace(/\\/g, '/'), text: code(readFileSync(path, 'utf8')) }));
    const naming = (pattern: RegExp) => files.filter((f) => pattern.test(f.text)).map((f) => f.path).sort();
    expect(naming(/\bWebSocket\b/)).toEqual(['game/netplay/websocket-transport.ts']);
    expect(naming(/\bnew WebSocket\(|\bEventSource\b|\bRTCPeerConnection\b|\bsendBeacon\b/)).toEqual(['game/netplay/websocket-transport.ts']);
    expect(naming(/\bcreateWebSocketTransport\(/)).toEqual(['game/netplay/connect.ts', 'game/netplay/websocket-transport.ts']);
    expect(naming(/\bcreateNetplaySessionFor\(|\bcreateNetplayTransport\(/)).toEqual(['game/index.ts', 'game/netplay/connect.ts']);
    // The game entry reaches it only behind the switch.
    const entry = files.find((f) => f.path === 'game/index.ts')!.text;
    const body = entry.slice(entry.indexOf('function createSession'), entry.indexOf('createNetplaySessionFor('));
    expect(body).toMatch(/if \(!endless\?\.netplay\) return undefined;/);
  });

  it('the page asks the browser to connect nowhere ahead of time', () => {
    const html = readFileSync(join(__dirname, '..', '..', '..', 'index.html'), 'utf8');
    expect(html).not.toMatch(/preconnect|dns-prefetch|wss?:\/\//);
  });
});
