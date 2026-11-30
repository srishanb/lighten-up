# After-job report: relay QA round 2 fixes (relay-qa-fixes)

- Agent: claude
- Branch and PR: claude/relay-qa-fixes (from game-only 1433e45); no PR opened (the lead handles git beyond commits)
- Phase and plan: MP phase B fixes after QA (`_agents_workspace/03_game-qa_relay_findings.md`), Decision D-38b
- Started and finished: about 12:50 to 14:05 Eastern, 30 Nov 2026

## 1. What I believe is complete

| QA item | Root cause (where it differs from QA's reading) | Result | Confidence |
|---|---|---|---|
| Hold 1: relay egress unbounded | Limits were per connection only (as QA said); also upgrade answers and pings were never counted | Fixed: one relay-wide outbound budget, hobby capacity, per-address cap, worst case printed and documented | High (local); the address header on a real Cloud Run URL is unverified |
| 2: pings outside the buckets | ws auto-answered pings and the buckets counted only `message` events | Fixed: inbound bytes counted on the raw socket (pings, pongs, fragments, headers), every frame counted, client pings never answered | High |
| 3: an absent player's id can be taken | Two causes: `forgetOldSeats` evicted absent seats on churn, and an unknown id was granted with any key at any time | Fixed: a seat only to its key holder, absent seats kept 2 min regardless of churn (6 per room), unknown ids get new ids; games re-pair by a token after a relay restart | High |
| 4: host reload never re-pairs | A guest that got `bye` ignored any new host id (`leftByBye`) and a `left` guest never sent `join`; also the host's seed was not in its address, so a reload was another world | Fixed: guest keeps asking, accepts a new host page in the same room and world, seed kept in the host URL, other world reported | High |
| 5: wrong code / bad link silent | No room occupancy known to the game; `readNetplaySwitch` returned null silently | Fixed: relay's count of others; "No one is hosting this room yet" (at once on the relay, after 6 s locally); bad-link line | High |
| 6: deploy guide billing and max-instances | As QA said | Fixed in the guide; a brief second instance heals by itself (alone-reconnect) | Medium (docs only, no deploy) |
| 7: closed sender still forwarded | ws keeps emitting `message` while CLOSING; no check | Fixed: a closed connection is ignored at once and cut after 1 s | High |
| Size cut | Key names were about half a state | State as a short array: 256 to 125 bytes | High |
| Copy link focus | Focus stayed in the link box | Blurred after a successful copy; keys move the candle after Copy (browser) | High |
| 16.7 Hz states | `>=` 50 ms at 60 fps waits a fourth frame | Rule kept, comment and figures corrected (a full 20 Hz broke a seeded 10 px playback bound: 11.0 px) | High |
| Limits scans | QA: ledgeId unbounded. Not so: every received string goes through `str()`, max 64; now pinned by a test | Scans widened to the consumers outside netplay/ and to `JSON.parse` | High |

## 2. How I verified it

| Check | Command or steps | Actual result |
|---|---|---|
| Type check and tests | `npm run check` | 132 files, 1018 tests pass (68 s on this box) |
| Build | `npm run build` | exit 0 |
| Relay | `cd server/relay && npm run check` | tsc clean, 37 tests pass (17 s) |
| New relay tests on 1433e45 | relay-qa.test.ts (API-free variant) on `git archive 1433e45` | 8 of 9 fail (budget flood, honest-capacity stats, per-address, ping flood, closed sender, made-up id, churn, grace); the fragment test passes there too (ws's own fragment cap) |
| New game tests on 1433e45 | rejoin (behaviour-only variant), transport, e2e, send rate | host reload once, several times, host away a minute, relay restart: fail (never pair, Infinity); room count and alone reconnect fail; e2e restart fails; send-rate pins fail at the old 20 Hz claim (that test was later rewritten to pin the real rate) |
| Flood probe (mine; QA's needs one machine per connection) | `flood2.mjs` 20 connections, each 15 KB/s (under its own limits), 300 KB/s offered, 70 s; relay with per-address cap 100 | steady 247.9 KB/s (last 10 s), 277 KB/s average with the 2 MiB burst, worst second 307.8 KB; 0 closes; 890 drops logged; RSS 92 to 96 MB |
| QA's flood probe | `a4-caps.mjs flood 10 20` (120 KB/s per sender) | all 20 closed 4008, egress about 0 |
| Bytes per pair | QA's `bytes10.mts` on 1433e45 and on the branch | relay sends 10,185 to 5,820 B/s per pair; 13,063 to 8,698 B/s with overhead; 1 GiB lasts 34 pair-hours |
| Mutation | state x read without the table | 2 tests fail |
| Browser, dev (3039 + relay 3040, two contexts) | `two2.cjs` | handshake, shove 243 px, head ride, relay restart (reconnecting, left, back), guest close/reopen, host reload (paired again in 6.4 s incl. the reload; seeds 42/42), two more reloads, host away 20 s then back (0.8 s), Copy link (focus released; ArrowRight moved the candle 15 px), wrong code ("No one is hosting this room yet…"), `?mp=join` with no room (bad-link line); 0 page errors; 6 console errors, all refused connections during the deliberate relay outage |
| Browser, production (scratch build with `relayUrl` wss://localhost:3443 via a local TLS proxy) | `prod2.cjs` | same flow by status lines incl. host reload, host away 20 s, wrong code, bad room; 0 page errors; 4 console errors during the outage |
| Solo network | `prod-solo2.cjs` on the scratch-relay build and the committed build | solo: 0 WebSockets, only the page's own origin, both builds |
| Solo identity | QA's `p16-identity.mts` against `git archive 1433e45` | identical hashes |
| Docker | built (scratch Dockerfile adds the proxy CA as a build secret only), run, stopped | starts with the new worst-case line, `/health` ok, uid 1000, SIGTERM exit 0 |

Screenshots: `/tmp/claude-0/-home-user-lighten-up/75111a94-4460-5d44-a739-6675634c7fb8/scratchpad/shots/relay2-*.png`.

**Not verified:** a real Cloud Run deploy; whether Cloud Run's own `run.app` front end appends the caller's address to
`X-Forwarded-For` (Google documents it for its load balancers; the relay reads the last entry and logs a count of
distinct addresses so the owner can check); instance-based billing of a WebSocket service on a real bill and the idle
tail; how TLS handshakes of refused connection attempts are billed (Google's front end sends them before the relay sees
anything, so the relay's budget cannot count them); two real laptops, Safari, Firefox; the per-address cap with real
households; a host reload with the relay's seat kept (not built: a reload always gets a new id).

## 3. Problems, workarounds and dead ends

- A full 20 Hz send rate broke a seeded playback test (11.0 px against 10). I reverted to the old rule and corrected the
  comment, as the brief allowed; one commit (316da68) had that failure in it and the next (70b21f9) fixes it.
- Commit order: 1f0778f (main.ts) imports `netplaySwitchProblem`, added in the following commit cd46a9b, so 1f0778f
  does not type-check on its own. Not rewritten (rule one).
- The honest-capacity test at first dropped 3 messages: twenty 58 KB syncs at once exceed a 1 MiB burst; the egress
  burst is 2 MiB (it adds 2 MiB once to the worst case).
- QA's flood probe opens every connection from one address, which the per-address cap now refuses; I ran the relay with
  `RELAY_MAX_CONNECTIONS_PER_ADDRESS=100` to stand for many machines, and wrote a paced flood that stays under each
  connection's own limits so only the relay-wide budget can stop it.
- The game's tests that built raw state messages needed `toWire` so their field checks still bite (a mutation shows
  they do).

## 4. Deviations from the brief

- The state send rate: corrected the documentation instead of the rate (second option given).
- After a relay restart the relay gives new ids (as asked); the games recognise each other by a token in `join` and
  `hello`. The token is visible to whoever is in the room at the handshake (by design: that person is the other player).
- `X-Forwarded-For`: the last entry is used (cannot be written by a client if Google appends it); if Google adds more
  than one entry on run.app, all players would share one address. The guide tells the owner how to check and the
  setting that removes the cap's effect.
- Not done: keeping the relay seat across a host reload (needs storage); fewer states while standing (left alone, as
  asked).

## 5. Changes

- Files changed: `server/relay/src/{config,relay,rooms,token-bucket}.ts`, `server/relay/test/{relay,relay-qa}.test.ts`,
  `server/relay/test/{helpers,raw-client}.ts`, `server/relay/README.md`; `src/game/netplay/{protocol,session,
  websocket-transport,transport,broadcast-transport,memory-transport,scene-link,switch,versus-client}.ts`, new
  `src/game/netplay/status-key.ts`; `src/config/netplay.config.ts`; tests under `src/game/__tests__/` (new: rejoin,
  room helper, send-rate; changed: e2e, identity, websocket transport, limits loopholes, qa-round, protocol); docs:
  RELAY_DEPLOY.md, GAME_ONLY.md, INDEX files, this report.
- Contract or config-schema changes: none in `src/shared/` this round. `NetplayConfig` gains `aloneReconnectMs`,
  `noHostAfterMs` (game lane). Protocol 4 (join/hello token, state array).
- New dependencies requested: none (game manifests unchanged; relay manifest unchanged).
- Edits outside my lane: `src/main.ts` (own commit 1f0778f: seed in the host URL, bad-link line); UI lane
  `src/ui/strings.ts` (own commit dafc5c2) and `src/ui/components/netplay-status/netplay-status.ts` (focus after copy,
  in 316da68).
- `INDEX.md` updated: yes (game, config).

## 6. Follow-ups and questions for humans

- [ ] Owner: the default capacity (10 rooms, 20 connections) and the budget (256 KiB/s: worst case $4.13 to $6.45 a day
  before free tiers) are the lead's call; lower `RELAY_EGRESS_BYTES_PER_SECOND` for a smaller worst case.
- [ ] Owner, after the first deploy: check the `addresses` count in the log (see RELAY_DEPLOY.md).
- [ ] Integrator: CI still does not install `server/relay` (proposed line in the earlier report).
- [ ] UI lane: the share line is still only visible after Play (left alone, as asked).

## 7. Can a teammate explain this?

The relay now has one spending limit for everything it sends, so the most anyone can cost the owner is a stated number
of dollars a day, and it lets each machine take only a few places. If the host reloads, or the relay restarts, the two
games find each other again by themselves, and a wrong link says so instead of leaving the player waiting forever.
