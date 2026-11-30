/**
 * The relay's rooms, in memory only: who is in which room, handing each message to the others, and telling the room
 * when someone joins or leaves. No sockets here (relay.ts wires them in), so the rules can be tested on their own.
 *
 * Seats and coming back: each player gets a seat with a short id and a secret key (sent only to that player). A
 * player whose connection drops (a network change, Cloud Run's 60-minute cut) reconnects with its id and key within
 * `seatGraceMs` and gets the same seat back, so the other game sees the same player and picks up where it was.
 *
 * Nobody is ever given another player's id: an id is granted only to the connection that presents that seat's key.
 * An id the relay does not hold (after a restart, or a made-up one) gets a new id instead; the two games then know
 * each other again by a token in their own handshake (src/game/netplay/session.ts), not by the relay's id.
 *
 * A seat whose connection is gone holds no place among the players (a reloaded page can still join a room of two),
 * but it is kept for `seatGraceMs` whatever else joins and leaves. A room keeps at most `maxPlayers * 3` seats; past
 * that, a newcomer is told the room is full until an absent seat's time runs out. So someone who knows a room code can
 * fill an empty place or keep newcomers out for a while; they can never take an absent player's id or read the key.
 * When the last connection of a room goes, the room and its seats are forgotten.
 */
import { randomBytes } from 'node:crypto';
import type { RelayConfig } from './config.ts';
import { CLOSE, forwarded, type Hello } from './wire.ts';

/** One open connection, as the rooms see it. `send` returns false when the message was dropped (the budget). */
export interface Connection {
  send(text: string, droppable: boolean): boolean;
  close(code: number, reason: string): void;
}

interface Seat { id: string; key: string; live: Connection | null; leftAtMs: number }
interface Room { seats: Map<string, Seat> }

export type Admission =
  | { ok: true; id: string; key: string; peers: string[] }
  | { ok: false; code: number; reason: string };

export interface Rooms {
  /** Seat a connection in room `code` (creating the room), or say why not. */
  admit(code: string, hello: Hello, connection: Connection): Admission;
  /** Hand a game message from `id` to everyone else in the room; returns how many copies were dropped. */
  forward(code: string, id: string, text: string): number;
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

export function createRooms(config: Pick<RelayConfig, 'maxPlayers' | 'maxRooms' | 'seatGraceMs'>, now: () => number = Date.now): Rooms {
  const rooms = new Map<string, Room>();
  /** Seats kept per room, live or absent. */
  const maxSeats = config.maxPlayers * 3;

  const live = (room: Room): Seat[] => [...room.seats.values()].filter((seat) => seat.live !== null);
  const tell = (room: Room, except: string, text: string, droppable: boolean): number => {
    let dropped = 0;
    for (const seat of room.seats.values()) if (seat.id !== except && seat.live && !seat.live.send(text, droppable)) dropped++;
    return dropped;
  };
  /** Absent seats whose grace time is over are forgotten (only time frees a seat, never another connection). */
  const expire = (room: Room): void => {
    const t = now();
    for (const seat of [...room.seats.values()]) if (!seat.live && t - seat.leftAtMs > config.seatGraceMs) room.seats.delete(seat.id);
  };

  return {
    admit(code, hello, connection) {
      let room = rooms.get(code);
      if (!room) {
        if (rooms.size >= config.maxRooms) return { ok: false, code: CLOSE.busy, reason: 'relay busy' };
        room = { seats: new Map() };
      }
      expire(room);
      const wanted = hello.resume;
      const old = wanted ? room.seats.get(wanted.id) : undefined;
      // Only the holder of that seat's key gets the seat back. Anything else is a new player with a new id.
      const returning = old !== undefined && wanted !== null && old.key === wanted.key;
      const others = live(room).filter((seat) => !(returning && seat === old));
      if (others.length >= config.maxPlayers) return { ok: false, code: CLOSE.roomFull, reason: 'room full' };
      if (!returning && room.seats.size >= maxSeats) return { ok: false, code: CLOSE.roomFull, reason: 'room full' };
      rooms.set(code, room);
      let seat: Seat;
      if (returning) {
        seat = old;
        // Its old connection may not have noticed it is gone yet: the new one takes over.
        if (seat.live && seat.live !== connection) seat.live.close(CLOSE.goingAway, 'replaced by a new connection');
      } else {
        let id = newId();
        while (room.seats.has(id)) id = newId();
        seat = { id, key: newKey(), live: null, leftAtMs: 0 };
        room.seats.set(id, seat);
      }
      const wasLive = seat.live !== null;
      seat.live = connection;
      if (!wasLive) tell(room, seat.id, JSON.stringify({ t: 'joined', id: seat.id }), false);
      return { ok: true, id: seat.id, key: seat.key, peers: others.map((other) => other.id) };
    },
    forward(code, id, text) {
      const room = rooms.get(code);
      return room ? tell(room, id, forwarded(id, text), true) : 0;
    },
    leave(code, id, connection) {
      const room = rooms.get(code);
      const seat = room?.seats.get(id);
      if (!room || !seat || seat.live !== connection) return;
      seat.live = null;
      seat.leftAtMs = now();
      if (live(room).length === 0) { rooms.delete(code); return; }
      tell(room, id, JSON.stringify({ t: 'left', id }), false);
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
