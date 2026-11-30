# Lighten Up relay

A small WebSocket room server for the two-player climb (Decision D-38b). Two games join the same room; the relay
hands each message from one to the other, stamped with the sender's id, and keeps nothing once the room empties.
To put it on Google Cloud Run, follow [docs/RELAY_DEPLOY.md](../../docs/RELAY_DEPLOY.md).

It is separate from the game: its own `package.json` and lockfile, one library (`ws` 8.23.1, the standard Node
WebSocket server; Node 22 has a WebSocket client built in but no server). The code is TypeScript that Node 22.18 or
later runs directly (type stripping, on by default since v22.18.0), so there is no build step.

| File | What it does |
|---|---|
| `src/main.ts` | Starts the relay on `PORT`; SIGTERM or Ctrl+C closes every room politely (code 1001) and exits. |
| `src/relay.ts` | HTTP server: `GET /health` answers `ok`; WebSocket upgrades on `/play?room=CODE`; every check and limit. |
| `src/rooms.ts` | Rooms and seats in memory: forward, join and leave notices, coming back as the same player. |
| `src/wire.ts` | The relay's own messages, close codes, room code and id formats. |
| `src/config.ts` | Every limit, with units and reasons, and the environment variables that change them. |
| `src/origin.ts` | The page origins allowed to connect. |
| `src/token-bucket.ts` | Rate limits (messages and bytes per second). |

## Run it on your machine

```sh
cd server/relay
npm ci
RELAY_DEV=1 PORT=3035 npm start      # RELAY_DEV=1 lets http://localhost:<any port> pages connect
npm run check                         # type check and the relay's tests (about 3 s)
```

Then open the game's dev server with `?mp=host&relay=ws://localhost:3035` (the `relay` override works in
development builds only) and open the join link it shows in a second browser profile or another machine.

## How a game talks to it

1. Connect to `wss://<relay>/play?room=CODE`. The room is a query parameter, not part of the path, because Cloud Run
   reserves some paths that end in `z`. A code is 1 to 32 letters, digits, `-` or `_`.
2. Send a hello first: `{"t":"hi"}`, or `{"t":"hi","resume":{"id":"<id>","key":"<key>"}}` to come back as the same
   player after a dropped connection.
3. The relay answers `{"t":"welcome","id","key","room","peers":[...],"max"}`. Keep `id` and `key` (in memory) for
   reconnecting.
4. Every later message must be one JSON object; the others in the room receive `{"t":"msg","from":"<id>","data":<it>}`.
   `from` is set by the relay, so a player can never speak as another. They also hear `{"t":"joined","id"}` and
   `{"t":"left","id"}`.

Coming back: the relay remembers a room's seats (id and key) while anyone is connected to the room. A seat whose
connection is gone holds no place, so a reloaded page can still join. After a relay restart no seat is known, and a
player asking for its old id gets it back; both games then carry on as the same two players.

## Limits

All in `src/config.ts`; each can be set by an environment variable, and a value out of range is ignored.

| Limit | Default | Variable | Why |
|---|---|---|---|
| Players per room | 2 | `RELAY_MAX_PLAYERS` (2 to 8) | The two-player climb; more only if a climb for more is built |
| Rooms at once | 100 | `RELAY_MAX_ROOMS` | 200 players, well within one small instance |
| Connections at once | 200 | `RELAY_MAX_CONNECTIONS` | Keep Cloud Run's `--concurrency` at least this high |
| Message size | 96 KiB | `RELAY_MAX_MESSAGE_BYTES` | The game's parser accepts at most 89,406 bytes (a `sync` of 1,024 wax ids); honest ones are about 58 KB at most |
| Messages per second | 100, burst 200 | `RELAY_MESSAGES_PER_SECOND`, `RELAY_MESSAGE_BURST` | Honest play sends about 30 (20 states, a ping, events and their resends) |
| Bytes per second | 128 KiB, burst 512 KiB | `RELAY_BYTES_PER_SECOND`, `RELAY_BYTE_BURST` | Honest play sends about 8 KB/s; this also caps what a bad client can cost in outbound data |
| Idle | 5 min | `RELAY_IDLE_MS` | A background tab stops sending; the game reconnects when it sends again |
| Hello | 10 s | `RELAY_HELLO_TIMEOUT_MS` | A connection that never says hello is closed |
| Heartbeat | 20 s | `RELAY_HEARTBEAT_MS` | A connection that does not answer a ping by the next one is dropped |
| Origins | the Vercel preview of `game-only`, `https://lightenup.srishan.work` | `RELAY_ORIGINS` (comma-separated) | Other websites cannot use the relay from their visitors' browsers |

Close codes: 1001 relay restarting (or replaced by a newer connection of the same player), 1009 message too big,
4001 room full, 4002 bad room, 4003 bad message (not a hello first, not a JSON object, binary), 4004 no hello,
4005 relay busy (too many rooms), 4006 idle, 4008 too fast. A refused upgrade gets HTTP 403 (origin), 404 (path or
room code) or 503 (too many connections, or shutting down); a browser sees those only as a failed connection.

## What it keeps and logs

Rooms live in memory and are gone when their last player leaves or the relay stops. Nothing is written to disk.
The relay logs one JSON line at start and stop and, once a minute when they change, the counts of rooms, players and
connections. It never logs a message, a room code, a player id or an address. (Cloud Run's own request log, outside
this code, records each connection's request line and the caller's address; see docs/RELAY_DEPLOY.md.)

## One instance only

Rooms are in one process's memory, so both players of a room must reach the same instance: deploy with
`--max-instances 1`. Cloud Run's session affinity is best effort and would not guarantee it. That caps the relay at
one instance's connections (`RELAY_MAX_CONNECTIONS`, Cloud Run allows up to 1,000 concurrent requests per instance).
Going beyond it would need shared state between instances, for example Redis publish and subscribe (Memorystore),
which Google's WebSocket guide describes; that is a new service with its own cost.
