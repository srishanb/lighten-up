# Putting the two-player relay on Google Cloud Run

For the owner (Decision D-38b). No cloud experience assumed. About 20 minutes the first time.

## What the relay is, and what it can see

The two-player climb needs the two laptops to pass small messages to each other: where each candle is (twenty times a
second), a shove or a knock, which wax drop someone took, which ledge is crumbling. Most networks do not let two
laptops talk directly, so both connect to a small program on the internet, **the relay**, which hands each message
from one player to the other in the same room. The code is in `server/relay/` (about 400 lines, one library: `ws`).

What it sees: those game messages while they pass through (positions, speeds, wax drop ids, a random candle number),
the room code, and a random id it gives each connection. There are no accounts, names, emails or passwords. It
keeps nothing: rooms live in memory and are forgotten when the last player leaves or the relay stops; nothing is
written to disk. To stop one machine taking every place it counts connections per address, in memory only. Its own
log lines are counts only (rooms, players, connections, distinct addresses, dropped messages), never a message, room
code, id or address.

Anyone who has a room's code (it is in the link) and opens it while a place is free joins that room: they then see
the other player's moves and id, as the other player would. They cannot take an absent player's place as that player
(the relay gives a seat back only to the holder of its secret key), and they cannot read anyone's key.

What Google sees: Cloud Run keeps its own request log for every service, outside our code. It records each
connection's request line (which includes the room code, `/play?room=K7QXMB`) and the caller's IP address. You can
read it under Cloud Run > the service > Logs. If you want less kept, Cloud Logging lets you exclude these entries
(Logging > Log router > Create exclusion); that step is optional and is **unverified** in these notes.

Solo play never uses the relay or any network. Only a page opened with `?mp=` does.

## What it costs, in plain numbers

Prices and allowances from Google's pages as read on 30 Nov 2026; check them before you rely on them:
[Cloud Run pricing](https://cloud.google.com/run/pricing),
[billing settings](https://cloud.google.com/run/docs/configuring/billing-settings),
[network pricing](https://cloud.google.com/vpc/network-pricing),
[WebSockets on Cloud Run](https://cloud.google.com/run/docs/triggering/websockets).

**How it is billed.** Google: "A Cloud Run instance that has any open WebSocket connection is considered active, so
CPU is allocated and the service is billed as instance-based billing." Instance-based billing charges "for the entire
lifecycle of each instance, even when there are no incoming requests", and an idle instance is shut down within
15 minutes. So the relay costs money while anyone is connected, plus up to about 15 minutes after the last player
leaves (that tail is our reading of the two quotes: **unverified** on a real bill), and nothing while it is shut down
(`--min-instances 0`).

| Item | Free each month (whole billing account) | Then, in a Tier 1 region such as `us-central1` |
|---|---|---|
| CPU | 240,000 vCPU-seconds: **about 66 hours** of the relay running with 1 vCPU | $0.000018 per vCPU-second: $0.065 an hour |
| Memory | 450,000 GiB-seconds: 500 hours at 256 MiB | $0.000002 per GiB-second: $0.002 an hour at 256 MiB |
| Outbound data (Premium Tier) | 1 GiB to North America | $0.12 per GiB to North America or Europe (1 GiB to 1 TiB); the dearest destination on the same table is $0.23 (China) |

**Honest play** (measured by QA through a real relay at 60 fps, protocol 4, at the operating system's socket writes):
the relay sends a pair about 6.4 KB a second, about 9.4 KB counting 80 bytes of network headers per message.
**1 GiB is about 32 hours of two people playing**; an hour of one pair costs about $0.065 of CPU and $0.004 of data
once past the free allowance.

**The worst case, and what it covers.** The relay process has one budget for every byte it writes, all players and
every kind of answer together: game messages, its own messages, pings, the answers to WebSocket upgrades, and the
answers to plain web requests (`/health`, unknown paths); a malformed request gets no answer at all.
`RELAY_EGRESS_BYTES_PER_SECOND` is 256 KiB a second by default, plus a one-off burst of 2 MiB, and the relay counts
80 bytes of network headers with every frame. When it is spent it drops game messages (states come again many times a
second, and the game resends what must arrive for up to 8 seconds, then gives that event up) and does not answer new
connections or requests; it never closes an
honest player for it. Ten pairs of honest play use about 94 KB a second, about a third of the budget. So what the
relay process sends, whatever its clients do, is at most (measured at the operating system's socket writes by QA and
by the tests):

| | Per hour | Per day |
|---|---|---|
| Bytes (256 KiB/s x 3,600 s + 2 MiB; x 86,400 s per day) | 0.88 GiB | 21.1 GiB |
| Data at $0.12/GiB (North America) | $0.11 | $2.53 |
| Data at $0.23/GiB (dearest destination) | $0.20 | $4.85 |
| The instance running all the time (1 vCPU, 256 MiB) | $0.067 | $1.60 |
| **Total, before the free allowance** | **$0.17 to $0.27** | **$4.13 to $6.45** |

This bounds what the relay itself sends: about $6.45 a day, about $194 in a 30-day month at the dearest data price,
for as long as the relay is up, whatever a script that fakes the page's origin does. It is **not a bound on your
whole bill.** Google's front end sends some bytes itself, before or instead of the relay, which the relay never sees
and cannot count: the TLS handshake of every connection attempt (a server hello with its certificate chain is
typically 3 to 6 KB, so a client making 1,000 attempts a second could cause about 3 to 6 MB a second), and answers
Google gives on its own, such as 429 or 503 when the one instance is saturated. Whether and how Google bills those
bytes is **unverified**. The relay prints its own numbers in its log when it starts. A budget alert (below) only
sends you an email; it does not stop anything. **Deleting the service (below) stops all of it.** Lower
`RELAY_EGRESS_BYTES_PER_SECOND` to lower the relay's part (honest play needs about 9.4 KB a second per pair).

## Steps in Cloud Shell

Cloud Shell is a terminal in your browser, already signed in and with `gcloud` installed.

1. Sign in at <https://console.cloud.google.com> with your Google account. If it is a new account, accept the terms
   and set up billing when asked (a card is needed even for the free allowance).
2. Open Cloud Shell: the `>_` button at the top right of the console.
3. Make a project for the relay (the id must be unique across Google; pick your own, lowercase, digits and dashes):

   ```sh
   gcloud projects create lighten-up-relay-1234
   gcloud config set project lighten-up-relay-1234
   ```

4. Link the project to your billing account: in the console, **Billing > Link a billing account** (or **Billing >
   Account management > My projects > Change billing**) and choose the new project. Google's Node.js quickstart only
   says "verify that billing is enabled"; the exact menu names are **unverified**.
5. Turn on the two services a deploy from source uses:

   ```sh
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com
   ```

   The first deploy may also ask to enable the Artifact Registry API (where the built image is kept). Answer `y`.
6. Let the build use your project (from Google's Node.js quickstart). Find the project number, then grant the role:

   ```sh
   gcloud projects describe lighten-up-relay-1234 --format='value(projectNumber)'
   gcloud projects add-iam-policy-binding lighten-up-relay-1234 \
     --member=serviceAccount:PROJECT_NUMBER-compute@developer.gserviceaccount.com \
     --role=roles/run.builder
   ```

   Put the number printed by the first line in place of `PROJECT_NUMBER`. Wait two minutes for it to take effect.
   (The `--format` value of the first line is **unverified**; the project number is also on the console's home page.)
7. Get the code (the branch that has `server/relay/`):

   ```sh
   git clone https://github.com/srishanb/lighten-up.git
   cd lighten-up
   git checkout game-only     # or main, once it is merged there
   ```

8. Deploy:

   ```sh
   gcloud run deploy lighten-up-relay \
     --source server/relay \
     --region us-central1 \
     --allow-unauthenticated \
     --max-instances 1 \
     --min-instances 0 \
     --concurrency 40 \
     --timeout 3600 \
     --cpu 1 \
     --memory 256Mi \
     --execution-environment gen1 \
     --set-env-vars '^@^RELAY_ORIGINS=https://lighten-up-git-game-only-srishan.vercel.app,https://lightenup.srishan.work'
   ```

   What each flag does:

   | Flag | Why |
   |---|---|
   | `--source server/relay` | Builds the container from `server/relay/Dockerfile` with Cloud Build |
   | `--region us-central1` | Iowa: North America, Tier 1 (cheapest) prices. `us-east1`, `us-west1` are also Tier 1 |
   | `--allow-unauthenticated` | Anyone's browser may connect (the game has no sign-in); the relay checks the page's origin itself |
   | `--max-instances 1` | **Required.** Rooms live in one instance's memory, so both players must reach the same one; Cloud Run's session affinity is only best effort. Google says the limit "can be exceeded under normal operation a few times per week" for a short while (a replacement instance). A player who reconnects then may land on the other instance, in an empty room of the same code: both see "The other player left". The game heals it by itself: alone in a room it shared, it reconnects after 15 s (then 30 s, 60 s...), and the two games know each other again by a token in their handshake |
   | `--min-instances 0` | Nothing runs, and nothing is billed, while nobody plays |
   | `--concurrency 40` | One WebSocket is one request; above the relay's own cap of 20 connections, so the relay refuses with a clear reason first. (Cloud Run allows up to 1,000) |
   | `--timeout 3600` | Cloud Run cuts every WebSocket at this request timeout: 60 minutes, the most it allows (the default is 5). The game reconnects by itself and carries on |
   | `--cpu 1` | Below 1 vCPU Cloud Run forces one request at a time, which would allow one player |
   | `--memory 256Mi`, `--execution-environment gen1` | The smallest that works: first generation allows 128 MiB and up, second generation needs 512 MiB. The relay uses far less |
   | `--set-env-vars '^@^RELAY_ORIGINS=...'` | The web pages allowed to use the relay. The `^@^` at the start tells gcloud the list's separator is `@`, so the commas stay inside the value (`gcloud topic escaping`). These two are also the relay's defaults; add your own pages here |

   Other settings the relay reads (all optional, listed in `server/relay/README.md`): `RELAY_MAX_ROOMS` (default 10)
   and `RELAY_MAX_CONNECTIONS` (default 20; keep `--concurrency` above it), `RELAY_EGRESS_BYTES_PER_SECOND` (the
   budget above), `RELAY_MAX_CONNECTIONS_PER_ADDRESS` (default 4), `RELAY_MAX_PLAYERS` (2 to 8, default 2). After the
   first games, look at the log's `relay counts` line: if `addresses` stays at 1 while several people play, Cloud Run
   is not passing the players' addresses the way the relay expects (**unverified** for a plain `run.app` address);
   then set `RELAY_MAX_CONNECTIONS_PER_ADDRESS=20` so the per-address cap cannot get in the way.
9. When it finishes, gcloud prints the **Service URL**, like `https://lighten-up-relay-abc123-uc.a.run.app`. You can
   read it again any time:

   ```sh
   gcloud run services describe lighten-up-relay --region us-central1 --format='value(status.url)'
   ```

   Check it: open `<Service URL>/health` in a browser; it says `ok`.
10. Give the lead the address with `wss://` in place of `https://` (for example
    `wss://lighten-up-relay-abc123-uc.a.run.app`). It goes into `relayUrl` in `src/config/netplay.config.ts`. It is
    an address, not a secret.

To deploy a new version later: `git pull` in Cloud Shell, then run step 8 again.

## A budget alert

In the console: **Billing > Budgets & alerts > Create budget**, scope it to the project, set an amount (say $5), keep
the email alerts at 50%, 90% and 100%. Google's page is clear that **an alert does not cap spending**: it emails you,
it does not stop the service ([Google: create a budget](https://cloud.google.com/billing/docs/how-to/budgets)).
Google also describes "spend cap budgets" for some services; whether one applies to Cloud Run is **unverified**
here. The sure way to stop all spending is to turn the relay off (below).

## Turning it off

- Stop it, keeping nothing:

  ```sh
  gcloud run services delete lighten-up-relay --region us-central1
  ```

- Or shut down the whole project (stops all billing in it): **IAM & Admin > Settings > Shut down**, or
  `gcloud projects delete lighten-up-relay-1234`.

The game keeps working without the relay: solo play never uses it, and two players then see "Cannot reach the game
server. Still trying…". Two windows on one computer still work with `&local=1`.

## Limits of this setup

- One instance means at most `RELAY_MAX_CONNECTIONS` (20) players at once, 10 rooms (the defaults for a hobby relay;
  the owner may raise them, and the worst case above does not change, because the budget is relay-wide). Going beyond
  one instance needs the instances to share rooms, for example through Redis publish and subscribe on Memorystore, as
  Google's WebSocket page describes: a second paid service and more code.
- Each WebSocket is cut after 60 minutes; the game reconnects to the same room as the same player within about a
  second, so a long climb carries on (the status line may say "Connection lost. Reconnecting…" for a moment).
- A new deploy, or Cloud Run moving the instance, ends every room; both games reconnect under new ids and know each
  other again by the token in their handshake, so they carry on as the same two players.
- A tab keeps its seat (id and secret key) in the browser's session storage for as long as it is open, so a reload
  comes back as the same seat, and quick reloads do not fill the room. In a browser that blocks session storage each
  reload is a new seat: after five quick reloads the room can refuse newcomers for up to two minutes.
- If the host reloads its page or reopens its link, the guest finds it again by itself (the host's address keeps the
  room and the climb). A guest whose link names a room nobody hosts is told so.
- The per-address cap trusts the last `X-Forwarded-For` entry. On a plain `run.app` address that is what Google's
  front end adds (a community report; no official page found). Behind a Google load balancer the last entry would be
  the balancer, the same for everyone, so 4 players in all would get in: then set `RELAY_MAX_CONNECTIONS_PER_ADDRESS`
  to the connection cap. Run without Google's front end (Docker on your own machine), any client can write that header
  and choose its address: use `RELAY_CLIENT_ADDRESS=socket` there.
- A fifth page from one address (five friends behind one router, or a reload storm) is refused at the upgrade; the
  browser cannot tell why, so that player sees "Cannot reach the game server. Still trying…" and gets in a few seconds
  after another page from the same address closes. A dead connection can hold its place for up to 40 s (two
  heartbeats).
- Availability is not promised. Plain web requests and refused connections spend the same budget as the games'
  messages, so a single address that floods the relay can disturb every game in progress, not only newcomers. Measured
  by QA with 10 pairs playing while one client looped `/health` for 25 s: 30% of position updates dropped, 32 of 360
  wax pickups never arrived, and `/health` itself did not answer for 23 s; nobody was disconnected. A few addresses
  opening and closing connections can also fill all 10 rooms, and honest newcomers then get "The game server is busy"
  or no answer. The cost stays bounded as above; only deleting the service, or lowering the limits, stops someone
  determined.
- An uptime check must use `GET /health`: `HEAD /health` answers 404.

## What is still unverified

- Every step on a real Google Cloud account (no deploy was made while writing this).
- How a WebSocket service is billed in practice (instance-based, as Google's WebSocket page says) and the idle tail.
- Whether Cloud Run's own `run.app` front end appends the caller's address to `X-Forwarded-For` the way Google's load
  balancers do (the relay reads the last entry; check the `addresses` count as above).
- The billing menu names, the `--format` value in step 6, the log exclusion step, spend-cap budgets for Cloud Run,
  what Cloud Run's request log records for a WebSocket upgrade, and how the TLS handshakes of refused connections are
  billed.
