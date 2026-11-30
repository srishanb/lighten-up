/**
 * A test room of in-process ends that behaves like the relay: every message goes to every other end, stamped with
 * the sender's id; an end knows how many others are in the room; an end can be closed (a page closed or reloaded),
 * and every id can be changed at once (a relay restart gives new ids). Not a test file itself.
 */
import type { Delivery, Transport } from '../netplay/transport';

export interface TestRoom {
  /** A new end with this id (like a new connection). */
  end(id: string): Transport;
  /** Give the end `from` the id `to` (the relay restarted and handed out new ids). */
  rename(from: string, to: string): void;
}

export function createTestRoom(): TestRoom {
  const inboxes = new Map<string, Delivery[]>();
  const ids = new Map<string, { current: string }>();
  return {
    end(id) {
      const me = { current: id };
      ids.set(id, me);
      inboxes.set(id, []);
      let open = true;
      return {
        send(data) {
          if (!open) return;
          const copy: unknown = JSON.parse(JSON.stringify(data));
          for (const [other, inbox] of inboxes) if (other !== me.current) inbox.push({ data: copy, sender: me.current });
        },
        receive() { const taken = inboxes.get(me.current) ?? []; inboxes.set(me.current, []); return open ? taken : []; },
        state: () => (open ? 'open' : 'closed'),
        trouble: () => null,
        selfId: () => me.current,
        others: () => inboxes.size - 1,
        close() { open = false; inboxes.delete(me.current); ids.delete(me.current); },
      };
    },
    rename(from, to) {
      const me = ids.get(from);
      if (!me) return;
      ids.delete(from); ids.set(to, me);
      inboxes.set(to, inboxes.get(from) ?? []); inboxes.delete(from);
      me.current = to;
    },
  };
}
