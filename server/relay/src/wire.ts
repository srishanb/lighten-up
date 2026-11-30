/**
 * What the relay and a game say to each other, besides the game's own messages (which pass through unchanged).
 *
 * A game connects to `wss://<relay>/play?room=CODE` (the room is a query parameter, not part of the path, because
 * Cloud Run reserves some paths that end in "z"). Its first message is a hello:
 *   `{"t":"hi"}` for a new player, or `{"t":"hi","resume":{"id":"<id>","key":"<key>"}}` to come back as the same player.
 * The relay answers `{"t":"welcome","id","key","room","peers":[ids],"max"}`, and from then on every message the game
 * sends is a JSON object handed to the other players of the room as `{"t":"msg","from":"<sender id>","data":<it>}`.
 * `from` is set by the relay from the connection, so no player can speak as another. Players hear
 * `{"t":"joined","id"}` and `{"t":"left","id"}` as others come and go.
 *
 * A connection the relay ends gets a close code from `CLOSE` and a short reason.
 */

/** Close codes (4000-4999 are free for applications in RFC 6455). */
export const CLOSE = {
  /** The relay is shutting down (Cloud Run stops the instance, or a new version is deployed): reconnect. */
  goingAway: 1001,
  /** A message larger than `maxMessageBytes` (sent by the ws library). */
  tooBig: 1009,
  /** The room already has `maxPlayers` players. */
  roomFull: 4001,
  /** The room code is not valid. */
  badRoom: 4002,
  /** The first message was not a valid hello, or a later message was not a JSON object. */
  badMessage: 4003,
  /** No hello within `helloTimeoutMs`. */
  noHello: 4004,
  /** This instance has `maxRooms` rooms open. */
  busy: 4005,
  /** No game message for `idleMs`. */
  idle: 4006,
  /** More messages or bytes per second than the limits allow. */
  tooFast: 4008,
  /** Another connection presented this seat's key (a reload or a copied tab): this one gives the seat up. */
  replaced: 4009,
} as const;

/** Room codes: letters, digits, `-` and `_`, 1 to 32 characters, the same rule as the game (which makes 6 from an unambiguous alphabet). */
export const ROOM_CODE = /^[A-Za-z0-9_-]{1,32}$/;
/** Player ids the relay hands out: 8 lowercase letters and digits. */
export const PLAYER_ID = /^[a-z0-9]{8}$/;
/** Resume keys: 22 characters of base64url (128 random bits). */
export const RESUME_KEY = /^[A-Za-z0-9_-]{22}$/;

export interface Hello { resume: { id: string; key: string } | null }

/** The hello in a game's first message, or null when it is not one. */
export function parseHello(text: string): Hello | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.t !== 'hi') return null;
  if (record.resume === undefined) return { resume: null };
  const resume = record.resume;
  if (typeof resume !== 'object' || resume === null) return null;
  const { id, key } = resume as Record<string, unknown>;
  if (typeof id !== 'string' || typeof key !== 'string' || !PLAYER_ID.test(id) || !RESUME_KEY.test(key)) return null;
  return { resume: { id, key } };
}

/** True when the text is one JSON object (so it can be placed inside the relay's own message as it is). */
export function isJsonObject(text: string): boolean {
  if (!text.startsWith('{')) return false;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch { return false; }
}

/**
 * The relay's message carrying a game message. The text was checked by `isJsonObject`, so it is one complete JSON
 * value and cannot end the object early or add a second `from`.
 */
export const forwarded = (from: string, text: string): string => `{"t":"msg","from":"${from}","data":${text}}`;
