/**
 * QA final round, should-fix 3: three ways a received value could still reach the game around the limits table.
 *   L4  a string field turned into a number with `Number(...)` (or parseInt, parseFloat, a unary +) outside the parser;
 *   L5  a nested optional object whose numbers no sample has (closed by `DeepRequired` samples in netplay-qa-round);
 *   L6  a field read off the raw message in session.ts instead of the parsed one.
 * Now: the parser returns a frozen envelope built field by field, and nothing in netplay/ outside protocol.ts and
 * the transports touches what arrived. These scans fail if any of the three comes back.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, envelope, parseEnvelope } from '../netplay/protocol';

const DIR = join(__dirname, '..', 'netplay');
/** Code only: comments may name anything. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const files = readdirSync(DIR).filter((name) => name.endsWith('.ts')).map((name) => ({ name, text: code(readFileSync(join(DIR, name), 'utf8')) }));
/** The files that hold what arrived before it is checked: the parser and the transports. */
const RAW_HANDLERS = new Set(['protocol.ts', 'websocket-transport.ts', 'broadcast-transport.ts', 'memory-transport.ts']);

describe('received values reach the game only through the parser', () => {
  it('L4: no string is turned into a number anywhere in netplay/ outside the parser', () => {
    const allowed = new Set(['protocol.ts', 'room-code.ts']); // room-code: the browser's random words, not received data
    for (const { name, text } of files) {
      if (allowed.has(name)) continue;
      expect(text, name).not.toMatch(/\bNumber\(|\bparseInt\(|\bparseFloat\(|(^|[=(,:?!&|]\s*)\+\s*[A-Za-z_$(]/m);
    }
  });

  it('L6: session.ts never reads what arrived except to hand it to parseEnvelope', () => {
    const session = files.find((f) => f.name === 'session.ts')!.text;
    const reads = session.match(/\.data\b/g) ?? [];
    expect(reads.length).toBe(1);
    expect(session).toMatch(/parseEnvelope\(delivery\.data,/);
    expect(session).not.toMatch(/\braw\b/);
  });

  it('no other file in netplay/ reads a delivery\'s data or the transport\'s receive()', () => {
    for (const { name, text } of files) {
      if (RAW_HANDLERS.has(name) || name === 'session.ts') continue;
      expect(text, name).not.toMatch(/\.receive\(\)|\.data\b|parseEnvelope\(/);
    }
  });

  it('what the parser returns is frozen all the way down, and is a fresh copy, not the raw object', () => {
    const raw = JSON.parse(JSON.stringify(envelope('a', 'b', { type: 'event', id: 'x', atMs: 1, event: { kind: 'sync', run: 0, wax: [{ id: 'e1:wax-p0', atMs: 1 }], crumble: [] } }))) as Record<string, unknown>;
    const parsed = parseEnvelope(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.envelope.msg).not.toBe(raw.msg);
    expect(Object.isFrozen(parsed.envelope)).toBe(true);
    expect(Object.isFrozen(parsed.envelope.msg)).toBe(true);
    const event = parsed.envelope.msg.type === 'event' ? parsed.envelope.msg.event : null;
    expect(event?.kind === 'sync' && Object.isFrozen(event.wax[0])).toBe(true);
    expect(() => { (parsed.envelope as { v: number }).v = PROTOCOL_VERSION + 1; }).toThrow(TypeError);
  });
});
