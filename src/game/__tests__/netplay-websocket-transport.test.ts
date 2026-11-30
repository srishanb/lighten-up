/**
 * The relay transport (netplay/websocket-transport.ts) against a fake WebSocket and a fake clock: connecting and the
 * hello, the send queue while connecting, reconnecting with backoff and the same seat, full rooms, idle closes,
 * backpressure, the inbox cap, and that the sender is the relay's stamp, never what a message says about itself.
 */
import { describe, expect, it } from 'vitest';
import { NETPLAY_CONFIG } from '../../config/netplay.config';
import { NETPLAY_CONFIG as N } from '../../config/netplay.config';
import { createWebSocketTransport, relayRoomUrl, type Seat, type SeatStore, type SocketLike } from '../netplay/websocket-transport';

class FakeSocket implements SocketLike {
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];
  closedWith: number | null = null;
  constructor(readonly url: string) {}
  send(data: string): void { this.sent.push(data); }
  close(code = 1000): void { this.closedWith = code; this.readyState = 3; }
  /** The relay side: open, then welcome. */
  open(): void { this.readyState = 1; this.onopen?.({}); }
  welcome(id = 'aaaa1111', key = 'K'.repeat(22)): void { this.serverSends({ t: 'welcome', id, key, room: 'ROOM42', peers: [], max: 2 }); }
  serverSends(value: unknown): void { this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) }); }
  drop(code = 1006): void { this.readyState = 3; this.onclose?.({ code, reason: '' }); }
  messages(): Record<string, unknown>[] { return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>); }
}

function harness(seatStore?: SeatStore) {
  const sockets: FakeSocket[] = [];
  let t = 0;
  const timers: { at: number; run: () => void; id: number }[] = [];
  let nextId = 0;
  const transport = createWebSocketTransport({
    relayUrl: 'wss://relay.example/', room: 'ROOM42', config: NETPLAY_CONFIG,
    socket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; },
    now: () => t, random: () => 1,
    setTimer: (run, ms) => { const id = nextId++; timers.push({ at: t + ms, run, id }); return id; },
    clearTimer: (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); },
    ...(seatStore ? { seatStore } : {}),
  });
  const advance = (ms: number): void => {
    t += ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const due = timers[0];
      if (!due || due.at > t) break;
      timers.shift();
      due.run();
    }
  };
  const last = (): FakeSocket => sockets[sockets.length - 1]!;
  return { transport, sockets, advance, last, timers };
}

describe('relay transport: connecting', () => {
  it('opens the room address, says hello, and is open only once welcomed', () => {
    const h = harness();
    expect(h.last().url).toBe('wss://relay.example/play?room=ROOM42');
    expect(relayRoomUrl('ws://localhost:3035', 'a b')).toBe('ws://localhost:3035/play?room=a%20b');
    expect(h.transport.state()).toBe('connecting');
    h.last().open();
    expect(h.last().messages()).toEqual([{ t: 'hi' }]);
    expect(h.transport.state()).toBe('connecting');
    h.last().welcome();
    expect(h.transport.state()).toBe('open');
    expect(h.transport.selfId()).toBe('aaaa1111');
    expect(h.transport.trouble()).toBeNull();
  });

  it('queues while connecting: the newest state replaces older ones (taking its place last), events all wait, all go on welcome', () => {
    const h = harness();
    h.transport.send({ s: 1 }, { latest: 'state' });
    h.transport.send({ e: 1 });
    h.transport.send({ s: 2 }, { latest: 'state' });
    h.transport.send({ e: 2 });
    h.last().open();
    h.last().welcome();
    expect(h.last().messages()).toEqual([{ t: 'hi' }, { e: 1 }, { s: 2 }, { e: 2 }]);
  });

  it('keeps at most maxSendQueue messages waiting (the oldest go)', () => {
    const h = harness();
    for (let i = 0; i < NETPLAY_CONFIG.maxSendQueue + 30; i++) h.transport.send({ i });
    h.last().open();
    h.last().welcome();
    const sent = h.last().messages().slice(1);
    expect(sent.length).toBe(NETPLAY_CONFIG.maxSendQueue);
    expect(sent[0]).toEqual({ i: 30 });
  });

  it('drops a message larger than maxMessageBytes, and data JSON cannot carry', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    h.transport.send({ pad: 'x'.repeat(NETPLAY_CONFIG.maxMessageBytes) });
    const loop: Record<string, unknown> = {}; loop.self = loop;
    expect(() => h.transport.send(loop)).not.toThrow();
    h.transport.send(1n as unknown);
    expect(h.last().sent.length).toBe(1);
  });

  it('says the relay cannot be reached when the first connection fails for unreachableAfterMs, and keeps trying', () => {
    const h = harness();
    h.last().drop();
    expect(h.transport.trouble()).toBeNull();
    expect(h.transport.state()).toBe('connecting');
    let tries = 1;
    for (let ms = 0; ms < NETPLAY_CONFIG.unreachableAfterMs + 1000; ms += 100) {
      h.advance(100);
      if (h.sockets.length > tries) { tries = h.sockets.length; h.last().drop(); }
    }
    expect(h.transport.trouble()).toBe('unreachable');
    expect(h.sockets.length).toBeGreaterThan(3);
    h.advance(NETPLAY_CONFIG.reconnectMaxMs);
    h.last().open(); h.last().welcome();
    expect(h.transport.trouble()).toBeNull();
    expect(h.transport.state()).toBe('open');
  });
});

describe('relay transport: a reload keeps its seat (QA round 2, should-fix 2)', () => {
  const memoryStore = (): SeatStore & { value: Seat | null } => {
    const store = { value: null as Seat | null, load: () => store.value, save: (seat: Seat | null) => { store.value = seat; } };
    return store;
  };

  it('the seat the relay gives is kept, and the next page of the tab asks for it in its first hello', () => {
    const store = memoryStore();
    const page1 = harness(store);
    page1.last().open(); page1.last().welcome('aaaa1111', 'S'.repeat(22));
    expect(store.value).toEqual({ id: 'aaaa1111', key: 'S'.repeat(22) });
    page1.transport.close();
    const page2 = harness(store);
    page2.last().open();
    expect(page2.last().messages()[0]).toEqual({ t: 'hi', resume: { id: 'aaaa1111', key: 'S'.repeat(22) } });
  });

  it('a stored seat that does not have the relay\'s shape is ignored', () => {
    const store = memoryStore();
    store.value = { id: 'NOT AN ID', key: 'short' };
    const page = harness(store);
    page.last().open();
    expect(page.last().messages()[0]).toEqual({ t: 'hi' });
  });

  it('when another page takes the seat (4009, a copied tab), this one forgets it and comes back as a new seat', () => {
    const store = memoryStore();
    const page = harness(store);
    page.last().open(); page.last().welcome('aaaa1111', 'S'.repeat(22));
    page.last().drop(4009);
    expect(store.value).toBeNull();
    page.advance(NETPLAY_CONFIG.reconnectMinMs);
    page.last().open();
    expect(page.last().messages()[0]).toEqual({ t: 'hi' });
  });
});

describe('relay transport: reconnecting', () => {
  it('after an unexpected close it says reconnecting, waits with backoff, and asks for the same seat', () => {
    const h = harness();
    h.last().open(); h.last().welcome('bbbb2222', 'S'.repeat(22));
    h.last().drop(1006);
    expect(h.transport.trouble()).toBe('reconnecting');
    expect(h.transport.state()).toBe('connecting');
    expect(h.sockets.length).toBe(1);
    h.advance(NETPLAY_CONFIG.reconnectMinMs - 1);
    expect(h.sockets.length).toBe(1);
    h.advance(1);
    expect(h.sockets.length).toBe(2);
    h.last().open();
    expect(h.last().messages()[0]).toEqual({ t: 'hi', resume: { id: 'bbbb2222', key: 'S'.repeat(22) } });
    h.last().welcome('bbbb2222', 'S'.repeat(22));
    expect(h.transport.trouble()).toBeNull();
  });

  it('doubles the wait up to reconnectMaxMs while the relay stays away, then starts over once back', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    const gaps: number[] = [];
    let t = 0;
    h.last().drop();
    for (let i = 0; i < 6; i++) {
      const before = h.sockets.length;
      let waited = 0;
      while (h.sockets.length === before) { h.advance(10); waited += 10; }
      gaps.push(waited); t += waited;
      h.last().drop();
    }
    expect(gaps).toEqual([500, 1000, 2000, 4000, 8000, 8000]);
    let waited = 0;
    const before = h.sockets.length;
    while (h.sockets.length === before) { h.advance(10); waited += 10; }
    h.last().open(); h.last().welcome();
    h.last().drop();
    waited = 0;
    const again = h.sockets.length;
    while (h.sockets.length === again) { h.advance(10); waited += 10; }
    expect(waited).toBe(500);
  });

  it('jitters the wait between half and all of it', () => {
    const sockets: FakeSocket[] = [];
    const delays: number[] = [];
    const transport = createWebSocketTransport({ relayUrl: 'wss://r.example', room: 'ROOM42', config: NETPLAY_CONFIG,
      socket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; }, random: () => 0, now: () => 0,
      setTimer: (_run, ms) => { delays.push(ms); return 0; }, clearTimer: () => undefined });
    sockets[0]!.open(); sockets[0]!.welcome(); sockets[0]!.drop();
    expect(delays).toEqual([NETPLAY_CONFIG.reconnectMinMs / 2]);
    transport.close();
  });

  it('an error with no close event after it (Node 22 after a failed connection) still leads to a retry, once', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    const first = h.last();
    first.onerror?.({});
    first.drop(1006); // a close that does come later is ignored
    expect(h.transport.trouble()).toBe('reconnecting');
    h.advance(NETPLAY_CONFIG.reconnectMinMs);
    expect(h.sockets.length).toBe(2);
    h.last().onerror?.({});
    h.advance(NETPLAY_CONFIG.reconnectMinMs * 2);
    expect(h.sockets.length).toBe(3);
  });

  it('a full room or a busy relay is asked again every fullRetryMs, with its own trouble', () => {
    const h = harness();
    h.last().open();
    h.last().drop(4001);
    expect(h.transport.trouble()).toBe('full');
    h.advance(NETPLAY_CONFIG.fullRetryMs);
    expect(h.sockets.length).toBe(2);
    h.last().drop(4005);
    expect(h.transport.trouble()).toBe('busy');
  });

  it('after an idle close it reconnects only when the game sends again', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    h.last().drop(4006);
    h.advance(60_000);
    expect(h.sockets.length).toBe(1);
    h.transport.send({ again: 1 }, { latest: 'state' });
    expect(h.sockets.length).toBe(2);
    h.last().open(); h.last().welcome();
    expect(h.last().messages()).toContainEqual({ again: 1 });
  });

  it('a bad room code is final', () => {
    const h = harness();
    h.last().open();
    h.last().drop(4002);
    h.advance(60_000);
    expect(h.sockets.length).toBe(1);
    expect(h.transport.state()).toBe('closed');
    expect(h.transport.trouble()).toBe('unreachable');
  });

  it('close() ends it for good: no reconnect, nothing kept, sends ignored', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    h.transport.close();
    expect(h.sockets[0]!.closedWith).toBe(1000);
    h.sockets[0]!.drop(1000);
    h.advance(60_000);
    expect(h.sockets.length).toBe(1);
    h.transport.send({ x: 1 });
    expect(h.transport.state()).toBe('closed');
  });

  it('a factory that throws (a bad address) never throws into the game', () => {
    const transport = createWebSocketTransport({ relayUrl: 'nope', room: 'ROOM42', config: NETPLAY_CONFIG, socket: () => { throw new SyntaxError('bad url'); } });
    expect(transport.state()).toBe('closed');
    expect(transport.trouble()).toBe('unreachable');
    expect(() => transport.send({ a: 1 })).not.toThrow();
  });
});

describe('relay transport: who is in the room (QA round 2, should-fix 5 and 6)', () => {
  it('counts the others in the room from the welcome and the joined and left notices', () => {
    const h = harness();
    expect(h.transport.others()).toBeNull();
    h.last().open();
    h.last().serverSends({ t: 'welcome', id: 'aaaa1111', key: 'K'.repeat(22), room: 'ROOM42', peers: [], max: 2 });
    expect(h.transport.others()).toBe(0);
    h.last().serverSends({ t: 'joined', id: 'bbbb2222' });
    expect(h.transport.others()).toBe(1);
    h.last().serverSends({ t: 'left', id: 'bbbb2222' });
    expect(h.transport.others()).toBe(0);
  });

  it('left alone in a room it shared, it reconnects after aloneReconnectMs (another instance may hold the other player), then less often', () => {
    const h = harness();
    h.last().open();
    h.last().serverSends({ t: 'welcome', id: 'aaaa1111', key: 'K'.repeat(22), room: 'ROOM42', peers: ['bbbb2222'], max: 2 });
    h.last().serverSends({ t: 'left', id: 'bbbb2222' });
    h.advance(N.aloneReconnectMs - 1);
    expect(h.sockets.length).toBe(1);
    h.advance(1);
    expect(h.sockets.length).toBe(2);
    expect(h.sockets[0]!.closedWith).toBe(1000);
    h.last().open();
    expect(h.last().messages()[0]).toEqual({ t: 'hi', resume: { id: 'aaaa1111', key: 'K'.repeat(22) } });
    h.last().serverSends({ t: 'welcome', id: 'aaaa1111', key: 'K'.repeat(22), room: 'ROOM42', peers: [], max: 2 });
    h.advance(N.aloneReconnectMs * 2 - 1);
    expect(h.sockets.length).toBe(2);
    h.advance(1);
    expect(h.sockets.length).toBe(3);
    // Someone is there: no more reconnecting.
    h.last().open();
    h.last().serverSends({ t: 'welcome', id: 'aaaa1111', key: 'K'.repeat(22), room: 'ROOM42', peers: ['bbbb2222'], max: 2 });
    h.advance(N.aloneReconnectMs * 10);
    expect(h.sockets.length).toBe(3);
  });

  it('never alone-reconnects in a room it has not shared (a host waiting for its first guest)', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    h.advance(N.aloneReconnectMs * 10);
    expect(h.sockets.length).toBe(1);
  });
});

describe('relay transport: receiving', () => {
  it('reports the relay stamp as the sender, whatever the message says about itself', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    h.last().serverSends({ t: 'msg', from: 'cccc3333', data: { v: 3, from: 'aaaa1111', to: '*', msg: { type: 'bye' } } });
    expect(h.transport.receive()).toEqual([{ sender: 'cccc3333', data: { v: 3, from: 'aaaa1111', to: '*', msg: { type: 'bye' } } }]);
  });

  it('ignores anything that is not a stamped message from the relay', () => {
    const h = harness();
    h.last().open();
    h.last().serverSends({ t: 'msg', from: 'cccc3333', data: { early: true } }); // before the welcome
    h.last().welcome();
    for (const junk of ['not json', '[1,2]', 'null', { t: 'msg', data: {} }, { t: 'msg', from: 'X', data: {} }, { t: 'msg', from: 'cccc3333x', data: {} },
      { t: 'joined', id: 'cccc3333' }, { t: 'left', id: 'cccc3333' }, `{"t":"msg","from":"cccc3333","data":"${'x'.repeat(NETPLAY_CONFIG.maxMessageBytes + 300)}"}`]) h.last().serverSends(junk);
    expect(h.transport.receive()).toEqual([]);
  });

  it('keeps only the newest maxQueuedMessages unread', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    for (let i = 0; i < NETPLAY_CONFIG.maxQueuedMessages * 3; i++) h.last().serverSends({ t: 'msg', from: 'cccc3333', data: { i } });
    const got = h.transport.receive();
    expect(got.length).toBe(NETPLAY_CONFIG.maxQueuedMessages);
    expect(got[got.length - 1]!.data).toEqual({ i: NETPLAY_CONFIG.maxQueuedMessages * 3 - 1 });
  });

  it('drops states and pings, never other messages, while the browser holds too much unsent', () => {
    const h = harness();
    h.last().open(); h.last().welcome();
    h.last().bufferedAmount = NETPLAY_CONFIG.maxBufferedBytes + 1;
    h.transport.send({ s: 1 }, { latest: 'state' });
    h.transport.send({ e: 1 });
    expect(h.last().messages().slice(1)).toEqual([{ e: 1 }]);
  });
});
