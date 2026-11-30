/**
 * The second QA round's findings on the relay, one test each: the relay-wide outbound budget (a flood through many
 * connections never makes it send more; honest play at full capacity loses nothing), the per-address cap, every
 * inbound frame counted (pings, fragments), seats that cannot be taken, and a closed sender that is not forwarded.
 */
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { after, describe, it } from 'node:test';
import { DEFAULT_CONFIG, RANGES, readConfig, worstCase, WIRE_OVERHEAD_BYTES } from '../src/config.ts';
import { CLOSE_GRACE_MS, clientAddress } from '../src/relay.ts';
import { CLOSE } from '../src/wire.ts';
import { client, pause, relayFor, seated, type TestClient } from './helpers.ts';
import { rawClient } from './raw-client.ts';

const relays: { close(): Promise<void> }[] = [];
after(async () => { for (const r of relays) await r.close(); });
async function start(changes = {}) { const out = await relayFor(changes); relays.push(out.relay); return out; }

/** Payload bytes a client has heard (what the relay sent it, without frame headers). */
function hearing(c: TestClient): () => number {
  let bytes = 0;
  c.ws.on('message', (data) => { bytes += Buffer.byteLength(String(data)); });
  return () => bytes;
}

describe('the relay-wide outbound budget (hold 1)', () => {
  it('a flood through many connections never makes the relay send more than the budget, over any window', async () => {
    const rate = 20 * 1024, burst = 20 * 1024;
    const { relay } = await start({ egressBytesPerSecond: rate, egressBurst: burst, maxRooms: 6, maxConnections: 12 });
    const players: TestClient[] = [];
    for (let r = 0; r < 6; r++) { players.push(await seated(relay.port(), `FLOOD${r}`)); players.push(await seated(relay.port(), `FLOOD${r}`)); }
    const heard = players.map(hearing);
    const total = (): number => heard.reduce((sum, h) => sum + h(), 0);
    const pad = 'x'.repeat(1000);
    const t0 = Date.now();
    const base = total();
    const flood = setInterval(() => { for (const p of players) p.send({ pad }); }, 66); // 15 KB/s each, within its own limits
    let worst = 0;
    for (let i = 0; i < 12; i++) {
      await pause(250);
      const seconds = (Date.now() - t0) / 1000;
      const allowed = burst + rate * seconds;
      worst = Math.max(worst, (total() - base) / allowed);
    }
    clearInterval(flood);
    // Offered: 12 x 15 KB/s = 180 KB/s. Sent: never above burst + rate x time (the counted overhead makes it lower still).
    assert.ok(worst <= 1, `sent ${worst.toFixed(2)} of the allowance`);
    assert.ok(relay.stats().dropped > 100, `dropped ${relay.stats().dropped}`);
    for (const p of players) assert.equal(p.ws.readyState, p.ws.OPEN, 'honest-rate senders are never closed for the budget');
  });

  it('honest play at full default capacity (10 rooms of 2) fits: nothing dropped, every message arrives', async () => {
    const { relay } = await start({ ...DEFAULT_CONFIG, maxConnectionsPerAddress: 100 }); // twenty players, as if from twenty machines
    const players: TestClient[] = [];
    for (let r = 0; r < DEFAULT_CONFIG.maxRooms; r++) { players.push(await seated(relay.port(), `HONEST${r}`)); players.push(await seated(relay.port(), `HONEST${r}`)); }
    const got = players.map(() => 0);
    players.forEach((p, i) => p.ws.on('message', (data) => { if (String(data).startsWith('{"t":"msg"')) got[i]!++; }));
    const state = { v: 4, from: 'abcdefgh', to: 'ijklmnop', msg: { type: 'state', s: 123456, t: 1234567.89, b: [123.45, -12345.67, 220, -456.78, 5, 'e12:s3', 0.5, 1, 0.876, 4294967295, 3] } };
    const sync = { v: 4, from: 'abcdefgh', to: '*', msg: { type: 'event', id: 'x', atMs: 1, event: { kind: 'sync', pad: 'x'.repeat(58_000) } } };
    let sent = 0;
    // Everyone sends a full sync at once (a reconnect), then 20 states, a ping and two acks a second, for 4 s.
    for (const p of players) { p.send(sync); sent++; }
    for (let tick = 0; tick < 80; tick++) {
      for (const p of players) { p.send(state); sent++; if (tick % 20 === 0) { p.send({ v: 4, msg: { type: 'ping', t0: 1 } }); sent++; } if (tick % 10 === 0) { p.send({ v: 4, msg: { type: 'ack', ids: ['a:1', 'a:2'] } }); sent++; } }
      await pause(50);
    }
    await pause(300);
    assert.equal(relay.stats().dropped, 0);
    assert.equal(got.reduce((a, b) => a + b, 0), sent, 'each message reached the other player of its room');
  });

  it('states the worst case: bytes and dollars per hour and per day from the budget', () => {
    const worst = worstCase(DEFAULT_CONFIG);
    assert.equal(worst.bytesPerHour, 256 * 1024 * 3600 + 2 * 1024 * 1024);
    assert.ok(Math.abs(worst.gibPerHour - 0.8809) < 0.001);
    assert.ok(Math.abs(worst.gibPerDay - 21.094) < 0.01);
    // 0.88 GiB x $0.12 + 3600 s x (1 vCPU x $0.000018 + 0.25 GiB x $0.000002) = $0.106 + $0.0666
    assert.equal(worst.dollarsPerHour.northAmerica, 0.17);
    assert.equal(worst.dollarsPerHour.worst, 0.27);
    assert.equal(worst.dollarsPerDay.northAmerica, 4.13);
    assert.equal(worst.dollarsPerDay.worst, 6.45);
  });

  it('an upgrade is not even answered while the budget is spent', async () => {
    const { relay } = await start({ egressBytesPerSecond: 1024, egressBurst: 1024 });
    for (let i = 0; i < 6; i++) client(relay.port(), 'SPENT');
    await pause(200);
    assert.ok(relay.stats().unanswered >= 2, `unanswered ${relay.stats().unanswered}`);
    assert.ok(relay.stats().egressBytes <= 1024 + 3 * 300 + 6 * (2 + WIRE_OVERHEAD_BYTES), `counted ${relay.stats().egressBytes}`);
  });
});

describe('connections per client address (hold 1)', () => {
  it('one address gets at most maxConnectionsPerAddress connections (HTTP 429), others still get in', async () => {
    const { relay } = await start({ maxConnectionsPerAddress: 4, clientAddress: 'forwarded-last' });
    const as = (address: string) => ({ 'X-Forwarded-For': `9.9.9.9, ${address}` });
    for (let i = 0; i < 4; i++) await rawClient(relay.port(), `ADDR${i}`, as('203.0.113.7'));
    await assert.rejects(rawClient(relay.port(), 'ADDR9', as('203.0.113.7')), /429/);
    // A client that writes other addresses in front changes nothing: only the last entry (Google's) counts.
    await assert.rejects(rawClient(relay.port(), 'ADDR9', { 'X-Forwarded-For': '1.1.1.1, 2.2.2.2, 203.0.113.7' }), /429/);
    await rawClient(relay.port(), 'ADDR9', as('203.0.113.8'));
    assert.equal(relay.counts().addresses, 2);
  });

  it('reads the last X-Forwarded-For entry, or the socket address', () => {
    const request = (xff: string | undefined) => ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress: '127.0.0.1' } }) as unknown as IncomingMessage;
    assert.equal(clientAddress(request('1.2.3.4, 5.6.7.8'), 'forwarded-last'), '5.6.7.8');
    assert.equal(clientAddress(request(undefined), 'forwarded-last'), '127.0.0.1');
    assert.equal(clientAddress(request('1.2.3.4'), 'socket'), '127.0.0.1');
  });
});

describe('every inbound frame counts (should-fix 2)', () => {
  it('a ping flood is closed (4008), and the relay answers none of the pings', async () => {
    const { relay } = await start();
    const raw = await rawClient(relay.port(), 'PINGS');
    for (let i = 0; i < 400; i++) raw.frame(9, Buffer.from('ping-ping-ping-ping'));
    await pause(CLOSE_GRACE_MS + 300);
    assert.ok(raw.ended(), 'cut');
    assert.ok(raw.received() < 64, `the relay sent ${raw.received()} bytes back (a close frame only)`);
  });

  it('a flood of fragments that never ends a message is closed by the byte count', async () => {
    const { relay } = await start();
    const raw = await rawClient(relay.port(), 'FRAGS');
    raw.text({ t: 'hi' });
    await pause(50);
    raw.frame(1, Buffer.alloc(1000, 120), false);
    for (let i = 0; i < 400; i++) raw.frame(0, Buffer.alloc(1000, 120), false);
    await pause(CLOSE_GRACE_MS + 300);
    assert.ok(raw.ended());
  });
});

describe('a closed sender is not forwarded and is cut promptly (should-fix 7)', () => {
  it('after a 4003 nothing it keeps sending reaches the room, and it is cut within the grace time', async () => {
    const { relay } = await start();
    const peer = await seated(relay.port(), 'SHUT');
    const raw = await rawClient(relay.port(), 'SHUT');
    raw.text({ t: 'hi' });
    await peer.waitFor((m) => m.t === 'joined');
    raw.frame(2, Buffer.from([1, 2, 3])); // binary: 4003
    for (let i = 0; i < 20; i++) { raw.text({ after: i }); await pause(20); }
    await pause(CLOSE_GRACE_MS);
    assert.equal(peer.heard.filter((m) => m.t === 'msg').length, 0);
    assert.ok(raw.ended());
  });
});

describe('seats cannot be taken (should-fix 3)', () => {
  it('an id the relay does not hold is never granted, whatever key comes with it', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'MADEUP', { id: 'abcdefgh', key: 'K'.repeat(22) });
    assert.notEqual(a.id, 'abcdefgh');
  });

  it('churn while b is away never frees b\'s seat; nobody else gets b\'s id; b comes back with its key', async () => {
    const { relay } = await start();
    const a = await seated(relay.port(), 'CHURN');
    const b = await seated(relay.port(), 'CHURN');
    b.ws.close();
    await a.waitFor((m) => m.t === 'left');
    let refused = 0;
    for (let i = 0; i < 12; i++) {
      const c = client(relay.port(), 'CHURN');
      await c.opened;
      c.send({ t: 'hi', resume: { id: b.id, key: 'W'.repeat(22) } });
      const first = await Promise.race([c.waitFor((m) => m.t === 'welcome').then((w) => ({ id: String(w.id) })), c.closed.then((x) => ({ code: x.code }))]);
      if ('id' in first) { assert.notEqual(first.id, b.id); c.ws.close(); await c.closed; await a.waitFor((m) => m.t === 'left' && m.id === first.id); }
      else { assert.equal(first.code, CLOSE.roomFull); refused++; }
    }
    // Seats are capped at 6 per room: once full, newcomers wait for an absent seat's grace time, b's seat stays.
    assert.ok(refused > 0);
    const b2 = await seated(relay.port(), 'CHURN', { id: b.id, key: b.key });
    assert.equal(b2.id, b.id);
  });

  it('an absent seat is forgotten after seatGraceMs (then its holder gets a new id)', async () => {
    const { relay } = await start({ seatGraceMs: 1000 });
    const a = await seated(relay.port(), 'GRACE');
    const b = await seated(relay.port(), 'GRACE');
    b.ws.close();
    await a.waitFor((m) => m.t === 'left');
    await pause(1200);
    const b2 = await seated(relay.port(), 'GRACE', { id: b.id, key: b.key });
    assert.notEqual(b2.id, b.id);
  });
});

describe('settings', () => {
  it('reads the new limits from the environment, within their ranges', () => {
    const config = readConfig({ RELAY_EGRESS_BYTES_PER_SECOND: '65536', RELAY_MAX_CONNECTIONS_PER_ADDRESS: '0', RELAY_SEAT_GRACE_MS: '30000', RELAY_CLIENT_ADDRESS: 'socket' });
    assert.equal(config.egressBytesPerSecond, 65536);
    assert.equal(config.maxConnectionsPerAddress, DEFAULT_CONFIG.maxConnectionsPerAddress);
    assert.equal(config.seatGraceMs, 30000);
    assert.equal(config.clientAddress, 'socket');
    assert.equal(readConfig({ RELAY_EGRESS_BYTES_PER_SECOND: String(RANGES.egressBytesPerSecond[1] + 1) }).egressBytesPerSecond, DEFAULT_CONFIG.egressBytesPerSecond);
    assert.equal(readConfig({}).clientAddress, 'forwarded-last');
    assert.deepEqual([DEFAULT_CONFIG.maxRooms, DEFAULT_CONFIG.maxConnections], [10, 20]);
  });
});
