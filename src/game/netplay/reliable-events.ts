/**
 * Events that must arrive exactly once: each has an id, is sent again until the other game acknowledges it, and
 * a repeat that arrives is acknowledged again but never applied twice.
 *
 * Outbox: `send` returns the message to put on the wire now and keeps it; `due` returns the ones to send again
 * (every `resendMs`, up to `giveUpMs`); an `ack` removes them. A large event (a `sync` can be 65 KB) is resent no faster
 * than `resendBytesPerSecond` allows, and waited for at least three such gaps: on a slow link its copies used to pile
 * up faster than the relay lets one player send, which closed the sender and lost the event (QA round 2). Every event's
 * gap also doubles after each copy (up to `MAX_BACKOFF_MS`, or its size gap if longer): on a slow round trip fewer
 * copies go out before the acknowledgement can arrive. Inbox: `accept` says whether an event id is new and
 * remembers it either way so it is acknowledged; `takeAcks` hands over the ids to acknowledge in one message.
 */
import type { Message, NetEvent } from './protocol';

type EventMessage = Extract<Message, { type: 'event' }>;

export interface ReliableEvents {
  /** Queue a new event stamped `atMs` (shared time); returns the message to send now. */
  send(event: NetEvent, atMs: number, localMs: number): EventMessage;
  /** Messages to send again at local time `localMs`. */
  due(localMs: number): EventMessage[];
  onAck(ids: readonly string[]): void;
  /** True the first time an id arrives; false for a repeat. The id is acknowledged in both cases. */
  accept(id: string): boolean;
  /** Ids to acknowledge now (each once per arrival). */
  takeAcks(): string[];
  /** Events still waiting for an acknowledgement. */
  pending(): number;
  /** Forget everything outgoing (the other player left). Ids already seen stay remembered. */
  clearOutbox(): void;
}

/** The longest gap between copies of a small event (ms) once it has backed off. */
const MAX_BACKOFF_MS = 1000;
/** How many seen ids are remembered (old ones are long acknowledged and never resent). */
const SEEN_LIMIT = 2048;

export function createReliableEvents(prefix: string, resendMs: number, giveUpMs: number, resendBytesPerSecond = Number.POSITIVE_INFINITY): ReliableEvents {
  let counter = 0;
  let outbox: { message: EventMessage; firstMs: number; lastMs: number; gapMs: number; sizeGapMs: number; giveUpAtMs: number }[] = [];
  const seen = new Set<string>();
  const seenOrder: string[] = [];
  let acks: string[] = [];

  return {
    send(event, atMs, localMs) {
      const message: EventMessage = { type: 'event', id: `${prefix}${++counter}`, atMs, event };
      // The gap between copies: the usual resend time, or the time this many bytes take at the resend rate.
      const sizeGapMs = (JSON.stringify(message).length * 1000) / resendBytesPerSecond;
      const gapMs = Math.max(resendMs, sizeGapMs);
      outbox.push({ message, firstMs: localMs, lastMs: localMs, gapMs, sizeGapMs, giveUpAtMs: localMs + Math.max(giveUpMs, 3 * gapMs) });
      return message;
    },
    due(localMs) {
      outbox = outbox.filter((item) => localMs < item.giveUpAtMs);
      const out: EventMessage[] = [];
      for (const item of outbox) {
        if (localMs - item.lastMs < item.gapMs) continue;
        item.lastMs = localMs;
        item.gapMs = Math.max(item.sizeGapMs, Math.min(MAX_BACKOFF_MS, item.gapMs * 2));
        out.push(item.message);
      }
      return out;
    },
    onAck(ids) { const done = new Set(ids); outbox = outbox.filter((item) => !done.has(item.message.id)); },
    accept(id) {
      // Acknowledgements are drained once a frame while connected; if they are not, the newest SEEN_LIMIT are kept.
      acks.push(id);
      if (acks.length > SEEN_LIMIT) acks = acks.slice(acks.length - SEEN_LIMIT / 2);
      if (seen.has(id)) return false;
      seen.add(id); seenOrder.push(id);
      if (seenOrder.length > SEEN_LIMIT) seen.delete(seenOrder.shift()!);
      return true;
    },
    takeAcks() { const taken = acks; acks = []; return taken; },
    pending: () => outbox.length,
    clearOutbox() { outbox = []; },
  };
}
