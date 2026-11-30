/**
 * The relay against real WebSocket clients on a local port: rooms, identity stamping, joins and leaves, every
 * limit, the origin check, coming back as the same player, and shutdown.
 */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, describe, it } from 'node:test';
import { DEFAULT_CONFIG, readConfig } from '../src/config.ts';
import { CLOSE } from '../src/wire.ts';
import { client, pause, relayFor, seated } from './helpers.ts';

const relays: { close(): Promise<void> }[] = [];
after(async () => { for (const r of relays) await r.close(); });
async function start(changes = {}) { const out = await relayFor(changes); relays.push(out.relay); return out; }

describe('rooms and identity', () => {
  it('hands each message to the other player, stamped with the sender id the relay gave it', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'ROOM1');
    const b = await seated(relay.port(), 'ROOM1');
    assert.notEqual(a.id, b.id);
    assert.match(a.id, /^[a-z0-9]{8}$/);
    await a.waitFor((m) => m.t === 'joined' && m.id === b.id);
    // The message claims to come from someone else: the relay's stamp says who really sent it.
    a.send({ v: 3, from: b.id, to: '*', msg: { type: 'bye' } });
    const got = await b.waitFor((m) => m.t === 'msg');
    assert.equal(got.from, a.id);
    assert.deepEqual(got.data, { v: 3, from: b.id, to: '*', msg: { type: 'bye' } });
    // A sender never hears its own message.
    await pause(50);
    assert.equal(a.heard.filter((m) => m.t === 'msg').length, 0);
  });

  it('keeps rooms apart', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'AAA');
    const b = await seated(relay.port(), 'BBB');
    a.send({ n: 1 });
    await pause(80);
    assert.equal(b.heard.filter((m) => m.t === 'msg').length, 0);
  });

  it('closes a sender whose message is not one JSON object, so it cannot add a second "from"', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'INJ');
    const b = await seated(relay.port(), 'INJ');
    a.send('1,"from":"' + b.id + '"');
    assert.equal((await a.closed).code, CLOSE.badMessage);
    assert.equal(b.heard.filter((m) => m.t === 'msg').length, 0);
  });

  it('tells the room when a player leaves', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'LEAVE');
    const b = await seated(relay.port(), 'LEAVE');
    b.ws.close();
    await a.waitFor((m) => m.t === 'left' && m.id === b.id);
  });

  it('refuses a third player with "room full", and a reloaded player (new seat) gets in once the old one is gone', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'FULL');
    const b = await seated(relay.port(), 'FULL');
    const c = client(relay.port(), 'FULL');
    await c.opened;
    c.send({ t: 'hi' });
    const closed = await c.closed;
    assert.equal(closed.code, CLOSE.roomFull);
    assert.equal(closed.reason, 'room full');
    b.ws.close();
    await a.waitFor((m) => m.t === 'left');
    const d = await seated(relay.port(), 'FULL');
    assert.notEqual(d.id, b.id);
  });

  it('takes more players when RELAY_MAX_PLAYERS allows it', async () => {
    const { relay } = await start({ maxPlayers: 3 });
    const a = await seated(relay.port(), 'THREE');
    await seated(relay.port(), 'THREE');
    const c = await seated(relay.port(), 'THREE');
    c.send({ hi: 1 });
    const got = await a.waitFor((m) => m.t === 'msg');
    assert.equal(got.from, c.id);
  });
});

describe('coming back as the same player', () => {
  it('gives the same id back to a reconnect with the right key; the other player hears it leave and join', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'BACK');
    const b = await seated(relay.port(), 'BACK');
    b.ws.close();
    await a.waitFor((m) => m.t === 'left');
    const b2 = await seated(relay.port(), 'BACK', { id: b.id, key: b.key });
    assert.equal(b2.id, b.id);
    await a.waitFor((m) => m.t === 'joined' && m.id === b.id);
    b2.send({ n: 2 });
    assert.equal((await a.waitFor((m) => m.t === 'msg')).from, b.id);
  });

  it('gives a new id to a reconnect with the wrong key, so a player cannot take another seat', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'WRONG');
    const b = await seated(relay.port(), 'WRONG');
    b.ws.close();
    await a.waitFor((m) => m.t === 'left');
    const thief = await seated(relay.port(), 'WRONG', { id: b.id, key: 'A'.repeat(22) });
    assert.notEqual(thief.id, b.id);
  });

  it('a new connection with the right key replaces one that has not noticed it is gone; the room hears no leave', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'SWAP');
    const b = await seated(relay.port(), 'SWAP');
    const b2 = await seated(relay.port(), 'SWAP', { id: b.id, key: b.key });
    assert.equal(b2.id, b.id);
    assert.equal((await b.closed).code, CLOSE.goingAway);
    await pause(50);
    assert.equal(a.heard.filter((m) => m.t === 'left').length, 0);
    assert.equal(relay.counts().players, 2);
  });

  it('after a relay restart nobody gets an old id back: the relay knows no seat, so both get new ids (the games re-pair by their own token)', async () => {
    const first = await relayFor();
    const port = first.relay.port();
    const a = await seated(port, 'RESTART');
    const b = await seated(port, 'RESTART');
    await first.relay.close();
    assert.equal((await a.closed).code, CLOSE.goingAway);
    assert.equal((await b.closed).code, CLOSE.goingAway);
    const second = await relayFor();
    relays.push(second.relay);
    const a2 = await seated(second.relay.port(), 'RESTART', { id: a.id, key: a.key });
    const b2 = await seated(second.relay.port(), 'RESTART', { id: b.id, key: b.key });
    assert.notEqual(a2.id, a.id);
    assert.notEqual(b2.id, b.id);
    a2.send({ n: 3 });
    assert.equal((await b2.waitFor((m) => m.t === 'msg')).from, a2.id);
  });
});

describe('limits', () => {
  it('closes a sender of a message larger than the limit (1009) and keeps an honest large one', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'BIG');
    const b = await seated(relay.port(), 'BIG');
    a.send({ pad: 'x'.repeat(DEFAULT_CONFIG.maxMessageBytes - 100) });
    await b.waitFor((m) => m.t === 'msg');
    a.send({ pad: 'x'.repeat(DEFAULT_CONFIG.maxMessageBytes + 1) });
    assert.equal((await a.closed).code, CLOSE.tooBig);
  });

  it('closes a sender of too many messages a second (4008), and an honest 20 a second passes', async () => {
    const { relay } = await start({ messagesPerSecond: 40, messageBurst: 40 });
    const a = await seated(relay.port(), 'FAST');
    const b = await seated(relay.port(), 'FAST');
    for (let i = 0; i < 10; i++) { a.send({ i }); await pause(50); }
    await b.waitFor((m) => m.t === 'msg' && (m.data as { i: number }).i === 9);
    for (let i = 0; i < 200; i++) a.send({ i });
    const closed = await a.closed;
    assert.equal(closed.code, CLOSE.tooFast);
  });

  it('closes a sender of too many bytes a second (4008)', async () => {
    const { relay } = await start({ bytesPerSecond: 2048, byteBurst: 4096 });
    const a = await seated(relay.port(), 'BYTES');
    for (let i = 0; i < 10; i++) a.send({ pad: 'x'.repeat(1000) });
    assert.equal((await a.closed).code, CLOSE.tooFast);
  });

  it('closes a connection with no hello (4004) or a bad one (4003), and a binary message (4003)', async () => {
    const { relay } = await start({ helloTimeoutMs: 150 });
    const quiet = client(relay.port(), 'HELLO');
    assert.equal((await quiet.closed).code, CLOSE.noHello);
    const bad = client(relay.port(), 'HELLO');
    await bad.opened;
    bad.send({ t: 'hi', resume: { id: '../x', key: 'k' } });
    assert.equal((await bad.closed).code, CLOSE.badMessage);
    const binary = await seated(relay.port(), 'HELLO');
    binary.ws.send(Buffer.from([1, 2, 3]));
    assert.equal((await binary.closed).code, CLOSE.badMessage);
  });

  it('closes an idle connection (4006) and drops one that stops answering pings', async () => {
    const { relay } = await start({ idleMs: 1000, heartbeatMs: 200 });
    const a = await seated(relay.port(), 'IDLE');
    const t0 = Date.now();
    assert.equal((await a.closed).code, CLOSE.idle);
    assert.ok(Date.now() - t0 >= 900);
    const b = await seated(relay.port(), 'IDLE');
    // Stop answering pings: the ws client answers automatically, so pause its socket's reading.
    b.ws.pause();
    const t1 = Date.now();
    await new Promise<void>((resolve) => { const check = setInterval(() => { if (relay.counts().connections === 0) { clearInterval(check); resolve(); } }, 50); });
    assert.ok(Date.now() - t1 < 1000);
  });

  it('refuses a new room past maxRooms (4005) and a connection past maxConnections (HTTP 503)', async () => {
    const { relay } = await start({ maxRooms: 1 });
    await seated(relay.port(), 'RM1');
    const c = client(relay.port(), 'RM2');
    await c.opened;
    c.send({ t: 'hi' });
    assert.equal((await c.closed).code, CLOSE.busy);
    const small = await start({ maxConnections: 2 });
    await seated(small.relay.port(), 'RM1');
    await seated(small.relay.port(), 'RM1');
    const over = client(small.relay.port(), 'RM1');
    assert.equal(await over.refused, 503);
  });

  it('refuses a room code that is not valid, and any other path (HTTP 404)', async () => {
    const { relay } = await start();
    assert.equal(await client(relay.port(), 'a b').refused, 404);
    assert.equal(await client(relay.port(), 'x'.repeat(33)).refused, 404);
    assert.equal(await client(relay.port(), 'OK1', { path: '/room/OK1' }).refused, 404);
  });
});

describe('origins', () => {
  it('accepts the game pages, refuses other sites and a missing origin (HTTP 403)', async () => {
    const { relay } = await start();
    await seated(relay.port(), 'OR1');
    assert.equal(await client(relay.port(), 'OR1', { origin: 'https://evil.example' }).refused, 403);
    assert.equal(await client(relay.port(), 'OR1', { origin: null }).refused, 403);
    assert.equal(await client(relay.port(), 'OR1', { origin: 'http://localhost:3034' }).refused, 403);
  });

  it('accepts localhost on any port only with RELAY_DEV=1', async () => {
    const { relay } = await start(readConfig({ RELAY_DEV: '1' }));
    const c = client(relay.port(), 'OR2', { origin: 'http://localhost:3034' });
    await c.opened;
    assert.equal(await client(relay.port(), 'OR2', { origin: 'http://localhost.evil.example:80' }).refused, 403);
  });
});

describe('config', () => {
  it('reads limits from the environment and ignores values out of range', () => {
    const config = readConfig({ RELAY_MAX_PLAYERS: '4', RELAY_MAX_ROOMS: '-3', RELAY_IDLE_MS: 'abc', RELAY_ORIGINS: 'https://a.example, javascript:alert(1)' });
    assert.equal(config.maxPlayers, 4);
    assert.equal(config.maxRooms, DEFAULT_CONFIG.maxRooms);
    assert.equal(config.idleMs, DEFAULT_CONFIG.idleMs);
    assert.deepEqual(config.origins, ['https://a.example']);
    assert.equal(readConfig({ RELAY_MAX_PLAYERS: '9' }).maxPlayers, 2);
    assert.equal(readConfig({}).allowLocalhost, false);
    assert.equal(readConfig({}).allowNoOrigin, false);
  });
});

describe('health, logs and shutdown', () => {
  it('answers the health path', async () => {
    const { relay } = await start();
    const status = await new Promise<number>((resolve) => request({ host: '127.0.0.1', port: relay.port(), path: '/health' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).end());
    assert.equal(status, 200);
  });

  it('logs counts only: no room code, no id, no message content', async () => {
    const { relay, logs } = await start();
    const a = await seated(relay.port(), 'SECRETROOM');
    const b = await seated(relay.port(), 'SECRETROOM');
    a.send({ secret: 'pickle' });
    await b.waitFor((m) => m.t === 'msg');
    await relay.close();
    const text = logs.join('\n');
    for (const word of ['SECRETROOM', a.id, b.id, 'pickle', '127.0.0.1']) assert.ok(!text.includes(word), word);
    assert.match(text, /"rooms":1/);
  });

  it('closes every room politely on shutdown (1001) and frees the port', async () => {
    const { relay } = await relayFor();
    const a = await seated(relay.port(), 'BYE');
    const b = await seated(relay.port(), 'BYE');
    const t0 = Date.now();
    await relay.close();
    assert.deepEqual(await a.closed, { code: CLOSE.goingAway, reason: 'relay restarting' });
    assert.equal((await b.closed).code, CLOSE.goingAway);
    assert.ok(Date.now() - t0 < 2500, `closed in ${Date.now() - t0} ms`);
  });
});
