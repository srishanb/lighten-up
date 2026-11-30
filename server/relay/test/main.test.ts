/**
 * The relay as Cloud Run runs it: `node src/main.ts` with PORT set; SIGTERM closes rooms politely and exits 0.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { it } from 'node:test';
import { CLOSE } from '../src/wire.ts';
import { seated } from './helpers.ts';

const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = createServer().listen(0, () => { const address = probe.address(); probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0)); });
});

it('listens on PORT and closes rooms with 1001 on SIGTERM, then exits 0', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/main.ts'], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  await new Promise<void>((resolve) => child.stdout.on('data', (chunk: Buffer) => { out += String(chunk); if (out.includes('relay listening')) resolve(); }));
  assert.match(out, new RegExp(`"port":${port}`));
  const a = await seated(port, 'TERM1');
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  assert.equal((await a.closed).code, CLOSE.goingAway);
  assert.equal(await exited, 0);
  assert.match(out, /relay stopped/);
});
