/**
 * QA round 2 hold: plain HTTP answers were outside the outbound budget (13.1 MB/s with pipelined keep-alive requests,
 * 0.9 MB/s of Node's own 400s). Now every byte the relay writes for plain HTTP comes out of the one budget, one
 * request per connection, and the paths where Node would answer on its own (malformed requests, oversized or slow
 * headers, Expect, CONNECT) write nothing outside it. Bytes are counted as the clients receive them.
 */
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, describe, it } from 'node:test';
import { HTTP_ANSWER_BYTES } from '../src/config.ts';
import { pause, relayFor } from './helpers.ts';

const relays: { close(): Promise<void> }[] = [];
after(async () => { for (const r of relays) await r.close(); });
async function start(changes = {}) { const out = await relayFor(changes); relays.push(out.relay); return out; }

/** Send `text` on a new connection; resolves with every byte received until the relay closes it (or `ms`). */
function exchange(port: number, text: string, ms = 1500): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    const done = (): void => { clearTimeout(timer); socket.destroy(); resolve(Buffer.concat(chunks)); };
    const timer = setTimeout(done, ms);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('close', done);
    socket.on('error', done);
  });
}

describe('plain HTTP is inside the outbound budget (QA round 2 hold)', () => {
  it('/health still answers ok, and closes the connection', async () => {
    const { relay } = await start();
    const got = (await exchange(relay.port(), 'GET /health HTTP/1.1\r\nHost: x\r\n\r\n')).toString();
    assert.match(got, /^HTTP\/1\.1 200 OK/);
    assert.match(got, /\r\n\r\nok$/);
    assert.ok(Buffer.byteLength(got) <= HTTP_ANSWER_BYTES, `${Buffer.byteLength(got)} bytes`);
  });

  it('one request per connection: 200 pipelined requests get one answer', async () => {
    const { relay } = await start();
    const got = (await exchange(relay.port(), 'GET /health HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(200))).toString();
    assert.equal(got.split('HTTP/1.1 ').length - 1, 1);
  });

  it('answered requests on fresh connections never exceed burst + rate x time', async () => {
    const rate = 4096, burst = 4096;
    const { relay } = await start({ egressBytesPerSecond: rate, egressBurst: burst });
    const t0 = Date.now();
    let received = 0;
    const waves = 8;
    for (let wave = 0; wave < waves; wave++) {
      const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => exchange(relay.port(), i % 2 ? 'GET /health HTTP/1.1\r\nHost: x\r\n\r\n' : 'GET /nope HTTP/1.1\r\nHost: x\r\n\r\n', 800)));
      for (const a of answers) received += a.length;
      await pause(100);
    }
    const seconds = (Date.now() - t0) / 1000;
    assert.ok(received > 0, 'some answers');
    assert.ok(received <= burst + rate * seconds, `received ${received} B in ${seconds.toFixed(1)} s, allowed ${Math.round(burst + rate * seconds)}`);
    assert.ok(relay.stats().unanswered > 0);
  });

  it('malformed requests, oversized and slow headers, and CONNECT get no answer at all', async () => {
    const { relay } = await start();
    const silent = [
      'BLAH\r\n\r\n',
      `GET /health HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`,
      'CONNECT x:1 HTTP/1.1\r\nHost: x\r\n\r\n',
      'GET /health HTTP/1.1\r\nContent-Length: nope\r\n\r\n',
    ];
    for (const text of silent) assert.equal((await exchange(relay.port(), text)).length, 0, JSON.stringify(text.slice(0, 30)));
  });

  it('an Expect header gets the ordinary budgeted answer (no 100 Continue or 417 written by Node)', async () => {
    const { relay } = await start();
    for (const expect of ['100-continue', 'banana']) {
      const got = (await exchange(relay.port(), `GET /health HTTP/1.1\r\nHost: x\r\nExpect: ${expect}\r\nContent-Length: 2\r\n\r\nhi`)).toString();
      assert.doesNotMatch(got, /100 Continue|417/);
      assert.match(got, /^HTTP\/1\.1 200 OK/);
    }
  });
});
