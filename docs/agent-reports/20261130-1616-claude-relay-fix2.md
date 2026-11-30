# After-job report: relay, second and last fix round (relay-fix2)

- Agent: claude
- Branch and PR: claude/relay-fix2 (from game-only 8b2f871); not pushed, no PR
- Phase and plan: MP phase B, lead brief `_agents_workspace/05_lead_relay_fix2_brief.md`, QA `04_game-qa_relay_round2.md`
- Started and finished: about 15:40 to 16:16 Eastern, 30 Nov 2026

## 1. What I believe is complete

| Item | Result | Confidence |
|---|---|---|
| 1 (hold) Plain HTTP answers outside the budget | Fixed: every answer is charged before it is written, one request per connection, every path where Node writes on its own taken over; docs corrected in three places | High (local); Google's front end not measured |
| 2 Five quick reloads lock a player out | Fixed: the tab keeps its seat in `sessionStorage` and resumes it; copied tab handled by close 4009 | High |
| 3 Large sync on a slow link closes its sender | Fixed in the sender: paced by size, all resends back off; relay limits unchanged | High |
| 4 Token replayable by any page in the room | Fixed with option (a): honoured only once the named player's old id has gone quiet | High |

## 2. How I verified it

| Check | Command or steps | Actual result |
|---|---|---|
| Type check and tests | `npm run check` | 134 files, 1030 tests pass (72 s) |
| Build | `npm run build` | exit 0 |
| Relay | `cd server/relay && npm run check` | tsc clean, 42 pass (17 s) |
| End to end | `netplay-relay-e2e.test.ts` (inside check) | 10/10, including the new reload storm |
| Fix 1, QA's probe, before | `b1-http.mjs health|unknown|bad 6 8` on 8b2f871 (wchar of /proc/pid/io) | 13.5 MB/s (51.6x budget), 12.9 MB/s (49.3x), 0.9 MB/s (3.4x) |
| Fix 1, after | same | 4.8 KB/s, 4.4 KB/s, 0.4 KB/s; fresh-connection floods: /health 192 KB/s, Expect 100-continue 192 KB/s, Expect other 214 KB/s (all under 262 KB/s + burst), CONNECT 0.2 KB/s, incomplete headers 0 |
| Fix 1 tests | `test/relay-http.test.ts` | 5 pass; all 5 fail on 8b2f871 |
| Slow headers | manual: partial request held open | closed after 29 s (Node checks timeouts every 30 s), 0 bytes written |
| Fix 2 tests | e2e reload storm (real relay, 10 reloads in 20 s, half without goodbye); in-process storm host and guest; transport seat-store tests | pass; the e2e storm fails on 8b2f871 (`['full']`), the in-process guest storm fails there too (never re-pairs) |
| Fix 3 | QA's `qa11-load.test.ts` (copied in temporarily, not committed), `SYNCS=1 PAIRS=10 SECS=60` | DELAY=150: 0 closes, sync acknowledged, 0.52% states lost, error p99 1.8 px; DELAY=300: 0 closes, sync acknowledged, 1.06% states lost (error p99 87.5 px there is the playback delay at its 450 ms cap, as in phase A note 10, not the relay). Before my backoff change, DELAY=300 still had 2 closes "4008 too many messages" |
| Fix 3 unit tests | `netplay-large-events.test.ts` | pass; the burst test fails on 8b2f871 |
| Fix 4 tests | `netplay-token.test.ts` | pass; both replay tests fail on 8b2f871 and without the quiet check; the restart test fails with the token paths removed |
| Browser (dev 3038, relay 3039, two contexts) | `relay3/storm.cjs` | paired in 0.9 s; host reloaded 5 times quickly then paired again in 0.8 s; guest reloaded 10 times in about 20 s, never a "room full" or "cannot reach" line, both `connected` afterwards (the guest page sat on its menu because my script's last Enter came too early); 0 page errors, 0 console errors |
| Solo network | dev, committed production build, scratch build with `relayUrl` set (preview on 3038) | 0 WebSockets in both production builds, only the page's own origin (dev: only Vite's HMR socket) |
| Solo identity | QA's p16 against `git archive 8b2f871` | identical hashes |

**Not verified:** a real Cloud Run deploy; what Google's front end sends or bills for refused or flooded requests (TLS
handshakes, its own 429/503); X-Forwarded-For on run.app; Safari and Firefox; two real laptops; `sessionStorage`
under a browser that blocks storage (then a reload is a new seat, as before); the browser reload storm with the
default per-address cap of 4 (run with 10, standing in for two machines); the full `npm run check` at every commit
(I ran the game and relay suites at each code commit and the full check at the tip).

## 3. Problems, workarounds and dead ends

- `server.maxRequestsPerSocket` was not used: Node's docs say requests past the limit get a 503 written by Node
  (outside the budget). Instead every answer says `connection: close`.
- `JSON.parse` is forbidden in netplay/ by the received-value scan, so the stored seat is `id:key`.
- Size pacing alone left 2 closes at 300 ms ("too many messages": small events resent every 120 ms on a 600 ms round
  trip); a backoff for every event removed them. One existing test assumed a fixed 120 ms resend; it now waits for the
  backed-off copy (within a second); what it checks is unchanged.

## 4. Deviations from the brief

- Fix 4: option (a), keeping the token, because a relay restart still hands out new ids and the token is what carries
  the same players over them without a new handshake (now pinned by a test).
- Fix 2: a copied tab shares the seat key; the relay now closes the older connection with 4009 and that page comes back
  as a new seat, so the two never take the seat from each other in turn.

## 5. Changes

- Files: `server/relay/src/{relay,config,rooms,wire}.ts`, `server/relay/test/{relay,relay-http}.test.ts`,
  `server/relay/README.md`; `src/game/netplay/{websocket-transport,connect,session,reliable-events}.ts`,
  `src/config/netplay.config.ts` (`resendBytesPerSecond`); tests `netplay-{large-events,token}.test.ts` (new),
  `netplay-{rejoin,relay-e2e,websocket-transport,protocol}.test.ts`; docs `RELAY_DEPLOY.md`, `GAME_ONLY.md`, INDEX files.
- Contract changes: none in `src/shared/`. Relay close code 4009 added (wire.ts and the transport).
- New dependencies: none. Root manifests unchanged.
- Edits outside my lane: none beyond the game, relay and docs.
- INDEX updated: yes.

## 6. Follow-ups and questions for humans

- [ ] Owner: the guide now says plainly that the budget bounds what the relay sends, not the whole bill.
- [ ] Integrator: CI still does not run `server/relay` tests.

## 7. Can a teammate explain this?

Every byte the relay itself sends, web answers included, now comes out of one spending limit. A browser tab remembers
its place in the room, so reloading never locks anyone out; big messages are resent slowly enough that a slow
connection is never cut for it; and a page that repeats another player's handshake token while that player is still
playing is ignored.
