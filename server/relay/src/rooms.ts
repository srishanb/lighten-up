/**
 * The relay's rooms, in memory only: who is in which room, handing each message to the others, and telling the room
 * when someone joins or leaves. No sockets here (relay.ts wires them in), so the rules can be tested on their own.
 *
 * Seats and coming back: each player gets a seat with a short id and a secret key (sent only to that player). A
 * player whose connection drops (a network change, Cloud Run's 60-minute cut) reconnects with its id and key and gets
 * the same seat back, so the other game sees the same player and picks up where it was. A seat whose connection is
 * gone does not hold a place: a reloaded page (a new player) can still join a room of two. After a relay restart no
 * seat is known, so a player asking for its old id gets it (ids are random and seen only by that room's players).
 * When the last connection of a room goes, the room and its seats are forgotten.
 */
import { randomBytes } from 'node:crypto';
import type { RelayConfig } from './config.ts';
import { CLOSE, forwarded, type Hello } from './wire.ts';

/** One open connection, as the rooms see it. */
export interface Connection {
  send(text: string): void;
  close(code: number, reason: string): void;
}

interface Seat { id: string; key: string; live: Connection | null }
interface Room { seats: Map<string, Seat> }

export type Admission =
  | { ok: true; id: string; key: string; peers: string[] }
  | { ok: false; code: number; reason: string };

export interface Rooms {
  /** Seat a connection in room `code` (creating the room), or say why not. */
  admit(code: string, hello: Hello, connection: Connection): Admission;
  /** Hand a game message from `id` to everyone else in the room. */
  forward(code: string, id: string, text: string): void;
  /** `connection` closed: free its seat (only if it still holds it) and tell the others. */
  leave(code: string, id: string, connection: Connection): void;
  /** Close every connection with `code` and `reason` and forget every room (shutdown). */
  closeAll(code: number, reason: string): void;
  /** Counts for the log: never names, ids or addresses. */
  counts(): { rooms: number; players: number };
}

/** Ids from 8 random lowercase letters and digits. */
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
function newId(): string {
  let id = '';
  for (const byte of randomBytes(8)) id += ID_ALPHABET[byte % ID_ALPHABET.length];
  return id;
}
const newKey = (): string => randomBytes(16).toString('base64url');

export function createRooms(config: Pick<RelayConfig, 'maxPlayers' | 'maxRooms'>): Rooms {
  const rooms = new Map<string, Room>();
  /** Seats kept per room, live or not: old seats of players who never came back are forgotten past it. */
  const maxSeats = config.maxPlayers * 4;

  const live = (room: Room): Seat[] => [...room.seats.values()].filter((seat) => seat.live !== null);
  const tell = (room: Room, except: string, text: string): void => {
    for (const seat of room.seats.values()) if (seat.id !== except && seat.live) seat.live.send(text);
  };
  const forgetOldSeats = (room: Room): void => {
    for (const seat of room.seats.values()) {
      if (room.seats.size <= maxSeats) break;
      if (!seat.live) room.seats.delete(seat.id);
    }
  };

  return {
    admit(code, hello, connection) {
      let room = rooms.get(code);
      if (!room) {
        if (rooms.size >= config.maxRooms) return { ok: false, code: CLOSE.busy, reason: 'relay busy' };
        room = { seats: new Map() };
      }
      const wanted = hello.resume;
      const old = wanted ? room.seats.get(wanted.id) : undefined;
      // The same player coming back (same id and key), or asking for an id this relay does not know (after a restart).
      const returning = wanted !== null && (old ? old.key === wanted.key : true);
      const others = live(room).filter((seat) => !(returning && seat.id === wanted!.id));
      if (others.length >= config.maxPlayers) return { ok: false, code: CLOSE.roomFull, reason: 'room full' };
      rooms.set(code, room);
      let seat: Seat;
      if (returning) {
        seat = old ?? { id: wanted!.id, key: wanted!.key, live: null };
        // Its old connection may not have noticed it is gone yet: the new one takes over.
        if (seat.live && seat.live !== connection) seat.live.close(CLOSE.goingAway, 'replaced by a new connection');
        room.seats.delete(seat.id); // re-inserted below, so the oldest seats are the ones forgotten first
      } else {
        let id = newId();
        while (room.seats.has(id)) id = newId();
        seat = { id, key: newKey(), live: null };
      }
      const wasLive = seat.live !== null;
      seat.live = connection;
      room.seats.set(seat.id, seat);
      forgetOldSeats(room);
      if (!wasLive) tell(room, seat.id, JSON.stringify({ t: 'joined', id: seat.id }));
      return { ok: true, id: seat.id, key: seat.key, peers: others.map((other) => other.id) };
    },
    forward(code, id, text) {
      const room = rooms.get(code);
      if (room) tell(room, id, forwarded(id, text));
    },
    leave(code, id, connection) {
      const room = rooms.get(code);
      const seat = room?.seats.get(id);
      if (!room || !seat || seat.live !== connection) return;
      seat.live = null;
      if (live(room).length === 0) { rooms.delete(code); return; }
      tell(room, id, JSON.stringify({ t: 'left', id }));
    },
    closeAll(code, reason) {
      for (const room of rooms.values()) for (const seat of room.seats.values()) seat.live?.close(code, reason);
      rooms.clear();
    },
    counts() {
      let players = 0;
      for (const room of rooms.values()) players += live(room).length;
      return { rooms: rooms.size, players };
    },
  };
}
