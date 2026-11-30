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

Coming back: the relay remembers a room's seats (id and key) while anyone is connected to the room, and an absent
player's seat for `RELAY_SEAT_GRACE_MS` (2 minutes) whatever else joins and leaves (at most 6 seats a room; past that a
newcomer is told the room is full until an absent seat's time runs out). A seat is given back only to the holder of its
key; an id the relay does not hold, with any key, gets a new id. A seat whose connection is gone holds no place among
the players. The game keeps its seat's id and key in the tab's `sessionStorage`, so a reloaded page asks for its own
seat back instead of taking a new one (quick reloads do not fill the room, unless the browser blocks session storage). A connection whose seat
another connection took with the key (a copied tab) is closed with 4009 and comes back as a new seat. After a relay
restart no seat is known: both players get new ids, and the games know each other again by the player token in their
own handshake (protocol 4), honoured only once the old id has gone quiet.

Every frame a connection sends counts: its bytes as they arrive on the socket (frame headers, pings, fragments), and
each message, ping and pong as a frame. The relay never answers a client's ping (browsers never send one). A connection
the relay closes is not listened to any more and is cut one second later if it has not closed.

## Limits

All in `src/config.ts`; each can be set by an environment variable, and a value out of range is ignored.

| Limit | Default | Variable | Why |
|---|---|---|---|
| Players per room | 2 | `RELAY_MAX_PLAYERS` (2 to 8) | The two-player climb; more only if a climb for more is built |
| Rooms at once | 10 | `RELAY_MAX_ROOMS` | A hobby relay (the lead's call; the owner may raise it) |
| Connections at once | 20 | `RELAY_MAX_CONNECTIONS` | Keep Cloud Run's `--concurrency` above this |
| Connections per address | 4 | `RELAY_MAX_CONNECTIONS_PER_ADDRESS` | One machine cannot take every seat; two laptops behind one router fit. The address is the last `X-Forwarded-For` entry (`RELAY_CLIENT_ADDRESS=socket` for local runs) |
| Outbound budget, all connections | 256 KiB/s, burst 2 MiB | `RELAY_EGRESS_BYTES_PER_SECOND`, `RELAY_EGRESS_BURST` | Bounds what the relay process sends, whatever its clients do; ten pairs of honest play use about 94 KB/s; the burst takes twenty large syncs after a restart |
| Message size | 96 KiB | `RELAY_MAX_MESSAGE_BYTES` | The game's parser accepts at most 89,406 bytes (a `sync` of 1,024 wax ids); honest ones are about 58 KB at most |
| Frames per second | 40, burst 120 | `RELAY_MESSAGES_PER_SECOND`, `RELAY_MESSAGE_BURST` | Honest play sends about 20 (states at about 17 Hz, a ping, events, acks, pongs) |
| Inbound bytes per second | 16 KiB, burst 192 KiB | `RELAY_BYTES_PER_SECOND`, `RELAY_BYTE_BURST` | Honest play sends about 3 KB/s; the burst takes two of the largest messages |
| Seat grace | 2 min | `RELAY_SEAT_GRACE_MS` | Time to come back as the same player |
| Idle | 5 min | `RELAY_IDLE_MS` | A background tab stops sending; the game reconnects when it sends again |
| Hello | 10 s | `RELAY_HELLO_TIMEOUT_MS` | A connection that never says hello is closed |
| Heartbeat | 20 s | `RELAY_HEARTBEAT_MS` | A connection that does not answer a ping by the next one is dropped |
| Origins | the Vercel preview of `game-only`, `https://lightenup.srishan.work` | `RELAY_ORIGINS` (comma-separated) | Other websites cannot use the relay from their visitors' browsers |

**The worst case.** Every byte the relay process writes goes through the outbound budget, counted with 80 bytes of
network headers per frame: game messages, its own messages, pings, upgrade answers and plain HTTP answers (one request
per connection; malformed, oversized or slow requests are dropped with no answer). When it is spent, forwarded
messages are dropped (and counted in the log), and new connections and requests are not answered. So the relay
process sends at most 256 KiB/s x 3,600 s + 2 MiB = 0.88 GiB an hour, 21.1 GiB a day, whatever its clients do. That
is not the whole bill: Google's front end sends TLS handshakes for every connection attempt and some answers of its
own (429, 503), which the relay never sees; their billing is unverified (docs/RELAY_DEPLOY.md). With Google's prices of 30 Nov 2026 (instance-based CPU $0.000018 per vCPU-second, memory $0.000002 per
GiB-second, Premium Tier data $0.12 per GiB to North America and up to $0.23 to the dearest destination) that is $0.17
to $0.27 an hour and $4.13 to $6.45 a day before the free allowance (`worstCase` in `src/config.ts`; printed at start).

Close codes: 1001 relay restarting, 4009 replaced by a newer connection of the same seat, 1009 message too big,
4001 room full, 4002 bad room, 4003 bad message (not a hello first, not a JSON object, binary), 4004 no hello,
4005 relay busy (too many rooms), 4006 idle, 4008 too fast (frames or bytes). A refused upgrade gets HTTP 403 (origin),
404 (path or room code), 429 (too many connections from one address) or 503 (too many connections, or shutting down), or
no answer at all while the outbound budget is spent; a browser sees those only as a failed connection.

## What it keeps and logs

Rooms live in memory and are gone when their last player leaves or the relay stops. Nothing is written to disk.
The relay logs one JSON line at start (its limits and the worst case) and stop and, once a minute when they change,
the counts of rooms, players, connections, distinct addresses and dropped messages. It never logs a message, a room
code, a player id or an address. Addresses are kept in memory only, as counts of connections per address. (Cloud Run's own request log, outside
this code, records each connection's request line and the caller's address; see docs/RELAY_DEPLOY.md.)

## One instance only

Rooms are in one process's memory, so both players of a room must reach the same instance: deploy with
`--max-instances 1`. Cloud Run's session affinity is best effort and would not guarantee it. That caps the relay at
one instance's connections (`RELAY_MAX_CONNECTIONS`, Cloud Run allows up to 1,000 concurrent requests per instance).
Google says the limit can be exceeded for a short while a few times a week; a player who reconnects then may land in an
empty room of the same code on the other instance. The game reconnects by itself when it finds itself alone in a room
it shared (after 15 s, then less often), so the two meet again.
Going beyond it would need shared state between instances, for example Redis publish and subscribe (Memorystore),
which Google's WebSocket guide describes; that is a new service with its own cost.
