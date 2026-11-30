# After-job report: two-player phase B, the relay (netplay-relay)

- Agent: claude
- Branch and PR: claude/netplay-relay (from game-only dd03a9f); no PR opened (the lead handles git beyond commits)
- Phase and plan: MP phase B, docs/plans/MP-online-two-player.md ("Phase B: the owner's choice"), Decision D-38b
- Started and finished: about 11:40 to 12:39 Eastern, 30 Nov 2026

## 1. What I believe is complete

| Acceptance item (from the lead's brief) | Result | Confidence |
|---|---|---|
| Relay in `server/relay/`: own package.json and lockfile, rooms, sender id stamped by the relay, join and leave notices, nothing kept, counts-only log | Pass | High |
| Relay limits in one config (players 2, up to 8 by env; rooms; connections; message size; messages and bytes per second; idle; room code; origin allow-list), each breach closed with a code and reason | Pass | High |
| Cloud Run fit: PORT, `/health`, SIGTERM closes rooms politely, reconnect after the 60-minute cut, one instance documented | Pass (locally); not deployed | Medium |
| Dockerfile, small and non-root | Pass: built and run locally (see 3) | High |
| Relay tests runnable with Node alone | Pass: 24 tests, about 3 s | High |
| `docs/RELAY_DEPLOY.md` for the owner | Done; Google steps verified against the pages, a few marked unverified | Medium |
| `websocket-transport.ts`: connecting/open/closed, reconnect with backoff and jitter, resume through the existing path, bounded send queue, inbox cap, never throws | Pass | High |
| Identity from the relay stamp; spoofed hello, bye, join, state ignored for relay sessions | Pass (unit and end to end) | High |
| `relayUrl` in config (empty), dev-only `?relay=`, `&local=1`, fallback to BroadcastChannel | Pass | High |
| Room codes, share line with link and Copy button, new status lines | Pass | High |
| Solo play never touches the network (test and browser) | Pass | High |
| Carried-over 1: slow machine, capped frames resume the world clock | Fixed | High |
| Carried-over 2: a test per cap, each failing when removed | Done (7 of 7 caught) | High |
| Carried-over 3: limits-test loopholes closed | Done (all three attempts now fail) | High |
| Carried-over 4: rider falls after a 0.7 to 1 s carrier pause | Fixed for 0.3 to 0.99 s (6/6); 1.5 s and longer still fall sometimes, as before (see 3) | Medium |
| Bytes per second per pair | Measured | Medium |
| `npm run check`, `npm run build`, solo bit-identical | Pass | High |

## 2. How I verified it

| Check | Command or steps | Actual result |
|---|---|---|
| Type check and tests | `npm run check` | 130 files, 1000 tests pass, 54.5 s (was about 51 s) |
| Build | `npm run build` | exit 0; no relay address and no `preconnect` in `dist/` |
| Relay | `cd server/relay && npm ci && npm run check` | tsc clean; 24 tests pass (rooms, stamping, injection, full room, leave notices, resume with key, wrong key, replaced connection, ids kept across a relay restart, 1009 too big, 4008 too fast by count and by bytes, 4004/4003 hello, binary, 4006 idle, dead ping, 4005 busy, 503 connections, 404 room code and path, 403 origins, localhost only with RELAY_DEV, env config ranges, health, logs hold no code/id/content/address, shutdown 1001, `node src/main.ts` SIGTERM exits 0) |
| Docker image | `docker build` (scratch copy of the Dockerfile adding the sandbox's proxy CA as a build secret only), `docker run`, `docker stop` | built (243 MB), runs as uid 1000 `node`, `/health` ok, SIGTERM logs "relay stopping"/"relay stopped", exit 0. The committed Dockerfile itself could not fetch npm here (proxy CA); base image pulled through `mirror.gcr.io` (Docker Hub rate limit) |
| Transport unit tests | `src/game/__tests__/netplay-websocket-transport.test.ts` | 18 pass: hello/welcome, queue (latest replaces, cap 64), size cap, unreachable after 8 s while retrying, reconnect with backoff 500/1000/2000/4000/8000/8000 and reset, jitter half to whole, resume with id and key, full 4001 and busy 4005 retried every 3 s, idle 4006 reconnects on next send, bad room 4002 final, close() final, a throwing factory, error without close (Node 22), stamp is the sender, junk ignored, inbox cap 256, backpressure drops `latest` only |
| Identity | `netplay-identity.test.ts`; mutation: session ignores the stamp | 6 pass; with the stamp ignored 3 fail (spoofed bye, spoofed join, e2e spoof) |
| End to end | `netplay-relay-e2e.test.ts` (real relay processes, Node 22 WebSocket) | 9 scenarios pass in about 6 s, 4 runs in a row: handshake and states, shove, knock 1/1, head ride, wax race one winner and crumble within 160 ms, silence and return (left, then resumed), relay restart (same ids, reconnecting seen, states flow again), third player `full`, spoofing third connection ignored |
| Slow machine | `netplay-slow-frames.test.ts` (frame-accurate sim with Phaser smoothing and the 8-step cap) | 19 pass at 50 to 150 ms steady and +-40%: ledge within 4 px of the shared clock, no jumps over 4 px, never dropped; without the fix 12 fail |
| Rider | `netplay-rider-pause.test.ts` | 6/6 at pauses 300, 600, 700, 800, 900, 990 ms; without the fix 700 to 990 fail |
| Caps | `netplay-caps.test.ts` + mutation script removing each line | M3 theirs trim, M14 mine trim, M13 newest-1,024, M6 frame budget, M8 session inbox, M10 knock waiting, M5 spread: each makes 1 or 2 tests fail |
| Limits loopholes | mutation script (`L4`, `L5`, `L5b`, `L6`) | L4 Number() in versus-client: 1 test fails; L5 nested optional with shallow sample: tsc fails; L5b with full sample: 3 tests fail; L6 raw read in session.ts: 1 test fails |
| Solo identity | QA's `p16-identity.mts` against `git archive dd03a9f` and the branch | identical: generator 2eb3a08142a4bbe4, walls 33ad8c92c5fba693, endless runs f56ddf1becd71b5f, walls c15892ec0bb8d1fa, classic 945e5dcdfc8b586f |
| Browser, dev (3034 + relay 3035, two contexts) | scratch `two-contexts.cjs` | host URL gained `room=DVJQ2B`; share line and link shown; guest opened the link; both `playing` and connected; shove moved the host 233 px; guest rode the host's head (both sides `head:host`); relay killed and restarted: both showed "Connection lost. Reconnecting…", then left/"The other player is back."; 13 states in 1.5 s after; guest closed: "The other player left", reopened: connected. 0 page errors; 6 console errors, all the browser's own "WebSocket connection ... failed" lines while the relay was down on purpose |
| Browser, production (scratch build with `relayUrl` `wss://localhost:3443`, a local TLS proxy, preview on 3036) | scratch `prod-two.cjs` | same flow by status lines: connected both, reconnecting during restart, back, left and reconnected; 0 page errors; 4 console errors, all refused connections during the outage. The scratch build was never committed (config reverted at once) |
| Solo network | dev: `?seed=42`; production preview of the committed build: `?seed=42` and `?mp=host` | production solo: 0 WebSockets, only `http://localhost:3036`; production `?mp=host` with no relay configured: BroadcastChannel, join link with `&local=1`, 0 WebSockets; dev solo: only Vite's own HMR socket to its own origin |
| Bytes per pair | scratch `bytes.mts` (two sims at 60 fps through the real relay, 30 s, walking and jumping, a pickup every 3 s) | relay sends 12,346 B/s to the pair (13,500 before rounding), 47 messages/s; states are 76% |

Screenshots: `/tmp/claude-0/-home-user-lighten-up/75111a94-4460-5d44-a739-6675634c7fb8/scratchpad/shots/relay-*.png`.

**Not verified:** a real Cloud Run deploy (no credentials, by instruction), so every `gcloud` step, the 60-minute cut, SIGTERM from Cloud Run, the gen1 256 MiB setting and Google's request log contents are from Google's documentation only; two real laptops on two networks; Safari and Firefox (only headless Chromium); the menu screen showing the share line (it is drawn but hidden behind the menu backdrop; it shows once Play is pressed); bytes per second on a real 60 fps browser (headless ran at about 8 fps, so it sent fewer states: 6,750 B/s); TLS and TCP overhead (estimated, not measured); QA's older browser probes (p21 rider into wall, p23 carry bound) were not re-run after the rider fix, though the per-step carry limit is unchanged.

## 3. Problems, workarounds and dead ends

- WebFetch cannot reach `docs.cloud.google.com` from this sandbox; curl can, so Google's pages were fetched as text into the scratchpad and read there. context7 was over its monthly quota; ws's own docs and release notes were read on GitHub.
- Node 22.23's built-in WebSocket fires `error` but no `close` after a failed connection (readyState stays CONNECTING). The transport now treats an error as its close (browsers send both; the later close is ignored). Closing the socket inside the error handler re-entered it; fixed by forgetting the socket first.
- Cloud Run reserves some paths that end in `z`, so the room is a query parameter (`/play?room=CODE`) and the health path is `/health`, not `/healthz`.
- Docker Hub rate-limited the base image pull; pulled the same tag from `mirror.gcr.io`. npm inside the build failed on the sandbox's proxy CA; a scratch Dockerfile mounted the CA as a build secret (not committed; Cloud Build does not need it).
- A mutation script of mine restored files with `git checkout` while two edits were uncommitted and lost them; I redid both edits, committed, and re-ran the script on the committed tree. No committed work was lost.
- Rider after long pauses: at 1.5 s and 3 s the rider still falls in 2 to 3 of 6 trials (the same as before the last QA round). The head then moves about 45 px a frame while a rider may be carried at most 13 px a step, so the rider is left more than a body width behind. Raising the per-step carry would weaken the "a carry stops at walls like a walk" rule, so I left it.
- Rounding states saved only 9% in the sim, because the sim's fuel and charge are constant; real states carry longer fuel numbers, so the saving there is larger (not measured in a real 60 fps browser).

## 4. Deviations from the plan

- Room in a query parameter, not the path (Cloud Run's reserved `z` paths).
- The relay accepts the game's own room rule (1 to 32 letters, digits, `-`, `_`) so a hand-made `room=` works on both transports.
- Resume keys: the relay gives each seat a secret key; a reconnect with the id and key gets the same id. A seat with no live connection holds no place (a reload can still join). After a relay restart an unknown id is granted, so both games keep their ids and resume. Consequence: just after a relay restart a room member who knows the other's id could claim it first; only room members see ids.
- `PROTOCOL_VERSION` 3: the envelope keeps its shape, but states are rounded and the hello rule changed, so the bump keeps old and new builds apart.
- The relay's TypeScript runs with Node's type stripping (default since 22.18.0, marked "release candidate" in Node's docs); the Dockerfile pins Node 22.23.4.
- The relay's tests are not run by `npm run check` (they need `server/relay/node_modules`); the end-to-end test is, and skips cleanly when the relay's dependencies are absent (so in CI today it skips).

## 5. Changes

- Files changed: `server/relay/**` (new); `src/game/netplay/` transport.ts, broadcast-transport.ts, memory-transport.ts, session.ts, protocol.ts, switch.ts, scene-link.ts, shared-clock.ts, versus-client.ts, contact-arbiter.ts, and new websocket-transport.ts, connect.ts, room-code.ts; `src/game/index.ts`; `src/game/scenes/endless-scene.ts` (4 lines: tell the link when a frame drops time); `src/config/netplay.config.ts`; tests under `src/game/__tests__/` (new: netplay-websocket-transport, netplay-switch-relay, netplay-identity, netplay-relay-e2e, netplay-slow-frames, netplay-sim-frames (helper), netplay-rider-pause, netplay-caps, netplay-limits-loopholes; changed: netplay-sim (optional real transports), netplay-protocol (the switch rule for `?mp=host` without a room, as the brief asks), netplay-qa-round (DeepRequired samples, stronger), netplay-flood/netplay-round2-small/netplay-protocol (read `.data` of a delivery)); docs/RELAY_DEPLOY.md, docs/GAME_ONLY.md, INDEX files, this report.
- Contract or config-schema changes: `GameSnapshot.netplayShare?: { room; joinUrl }` in `src/shared/contracts/game-state.ts` (own commit 5de8f21). `NetplayConfig` gains relay fields (game lane's own file).
- New dependencies: none in the game. The relay's own manifest: `ws` 8.23.1 (the standard Node WebSocket server; 8.23.0 fixed a ping-flood memory exhaustion, 8.23.1 tightened header validation), dev: `typescript` 7.0.2, `@types/node` 22.20.7, `@types/ws` 8.18.2.
- Edits outside my lane: `src/main.ts` (own commit 982996b: switch options, writes a made room into the address bar); UI lane `src/ui/strings.ts` and `src/ui/components/netplay-status/` (own commit 18843e8: new lines, share row and Copy link button).
- `INDEX.md` updated for new exports: yes (game, config, shared).

## 6. Follow-ups and questions for humans

- [ ] Owner: deploy the relay (docs/RELAY_DEPLOY.md) and send the `wss://` address; the lead sets `relayUrl`.
- [ ] Owner: the wording of the rule 3 exception in `AGENTS.md` (before this reaches `main`).
- [ ] Integrator: CI does not install `server/relay` dependencies, so the e2e test skips there and the relay's tests do not run. Proposed CI step: `cd server/relay && npm ci && npm run check`, before the root `npm run check`.
- [ ] Integrator/owner: the desktop app cancels every request that is not its own (`desktop/main.cjs` `onBeforeRequest`), so two-player there shows "Cannot reach the game server". To allow it: let `wss://<relay host>` through and add the app's origin to `RELAY_ORIGINS` (what origin an `app://` page sends is unverified). No CSP exists in `index.html` or `vercel.json`; if one is added it needs `connect-src` for the relay.
- [ ] UI lane: the share line is hidden behind the menu backdrop until Play is pressed; showing it on the menu may help the host.
- [ ] Possible size cut (not done): short keys in states (about 45% of a state is key names) and fewer states while standing still with a slower heartbeat could roughly halve the traffic; both are protocol changes.
- [ ] Owner: whether a climb should hold more than two players (`RELAY_MAX_PLAYERS` allows up to 8; the game itself is two-player).

## 7. Can a teammate explain this?

When two people want to climb together on two laptops, both games connect to a tiny server of ours (the relay) and
join the same room by a six-letter code. The relay just passes each game's messages to the other one, stamping who
sent it so nobody can pretend to be someone else, and forgets the room when they leave. If the connection drops,
the game reconnects by itself and carries on; playing alone never connects to anything.
