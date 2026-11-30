/**
 * The connection between two games, as the rest of netplay/ sees it: send a message, take what has arrived (with who
 * sent it, when the connection knows), ask how the connection is, close it.
 *
 * Why an interface: phase A ships two connections that use no network (memory-transport.ts for tests,
 * broadcast-transport.ts for two windows of one browser); phase B adds the relay (websocket-transport.ts) behind the
 * same calls, and the session does not change. A transport may lose, delay or reorder messages: the session copes
 * with all three. It carries plain data only (what `structuredClone` and JSON both keep); the session checks
 * everything it takes (protocol.ts `parseEnvelope`).
 *
 * Who sent a message: the relay stamps every message with the id it gave the sender's connection, so a player can
 * never speak as another; the WebSocket transport reports that stamp as `sender`. The two local transports have no
 * such stamp (`sender` null) and the session falls back to the envelope's own `from`, as in phase A.
 */
export type TransportState = 'connecting' | 'open' | 'closed';

/** Why a network transport is not open, for the status line (null when nothing is wrong). */
export type TransportTrouble = 'reconnecting' | 'unreachable' | 'full' | 'busy';

/** One message that arrived: its data, unchecked, and the sender as the connection knows it (null: not known). */
export interface Delivery { data: unknown; sender: string | null }

export interface SendOptions {
  /**
   * A message that only matters while it is the newest of its kind (a candle's state, a ping): while it waits to be
   * sent, a newer one with the same key replaces it, and it is the first dropped when the connection is backed up.
   */
  latest?: string;
}

export interface Transport {
  /** Send one message to the other end(s). Never throws; after `close` it does nothing. */
  send(data: unknown, options?: SendOptions): void;
  /** Every message that has arrived since the last call, oldest first, unchecked. */
  receive(): Delivery[];
  state(): TransportState;
  /** What is wrong with the connection, if anything (network transports only). */
  trouble(): TransportTrouble | null;
  /** This end's id as the connection stamps it on what it sends, or null when it does not stamp. */
  selfId(): string | null;
  /** How many others are in the room as the connection knows it (the relay says), or null when it cannot know. */
  others(): number | null;
  close(): void;
}
