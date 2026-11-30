# Putting the two-player relay on Google Cloud Run

For the owner (Decision D-38b). No cloud experience assumed. About 20 minutes the first time.

## What the relay is, and what it can see

The two-player climb needs the two laptops to pass small messages to each other: where each candle is (twenty times a
second), a shove or a knock, which wax drop someone took, which ledge is crumbling. Most networks do not let two
laptops talk directly, so both connect to a small program on the internet, **the relay**, which hands each message
from one player to the other in the same room. The code is in `server/relay/` (about 300 lines, one library: `ws`).

What it sees: those game messages while they pass through (positions, speeds, wax drop ids, a random candle number),
the room code, and a random id it gives each connection. There are no accounts, names, emails or passwords. It
keeps nothing: rooms live in memory and are forgotten when the last player leaves or the relay stops; nothing is
written to disk. Its own log lines are counts only (rooms, players, connections), never a message, room code, id or
address.

What Google sees: Cloud Run keeps its own request log for every service, outside our code. It records each
connection's request line (which includes the room code, `/play?room=K7QXMB`) and the caller's IP address. You can
read it under Cloud Run > the service > Logs. If you want less kept, Cloud Logging lets you exclude these entries
(Logging > Log router > Create exclusion); that step is optional and is **unverified** in these notes.

Solo play never uses the relay or any network. Only a page opened with `?mp=` does.

## What it costs, in plain numbers

Prices and allowances from Google's pages as read on 30 Nov 2026; check them before you rely on them:
[Cloud Run pricing](https://cloud.google.com/run/pricing),
[network pricing](https://cloud.google.com/vpc/network-pricing).

- Cloud Run counts an instance with an open WebSocket as **active**, so it is billed for as long as anyone is
  connected ([Google's WebSocket page](https://cloud.google.com/run/docs/triggering/websockets)). When nobody is
  connected, the instance shuts down and costs nothing (`--min-instances 0`).
- Free each month (request-based billing, aggregated over your billing account): 180,000 vCPU-seconds,
  360,000 GiB-seconds and 2 million requests. With the settings below (1 vCPU, 256 MiB) the vCPU allowance is the
  limit: **about 50 hours a month with at least one player connected** are free.
- After that, in a Tier 1 region such as `us-central1`: $0.000024 per vCPU-second and $0.0000025 per GiB-second,
  so about **$0.09 per hour** with someone connected.
- Outbound data: **1 GiB a month free within North America.** A pair of players in normal play makes the relay send
  about 12 KB a second (measured, see the agent report), roughly 15 to 17 KB with network overhead: **1 GiB is about
  17 hours of two people playing**. Past it, Google's network price applies (see the link above; the per-GiB price is
  **unverified** here).
- The relay caps what one misbehaving client can make it send (128 KiB per second per connection) and how many can
  connect (200), so a stranger cannot run up a large bill quickly, but no setting here makes the cost zero. A budget
  alert (below) tells you; it does not stop anything.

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
   git checkout claude/netplay-relay     # or main, once it is merged
   ```

8. Deploy:

   ```sh
   gcloud run deploy lighten-up-relay \
     --source server/relay \
     --region us-central1 \
     --allow-unauthenticated \
     --max-instances 1 \
     --min-instances 0 \
     --concurrency 250 \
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
   | `--max-instances 1` | **Required.** Rooms live in one instance's memory, so both players must reach the same one. Cloud Run's session affinity is only best effort |
   | `--min-instances 0` | Nothing runs, and nothing is billed, while nobody plays |
   | `--concurrency 250` | One WebSocket is one request; above the relay's own cap of 200, so the relay refuses with a clear reason first. (Cloud Run allows up to 1,000) |
   | `--timeout 3600` | Cloud Run cuts every WebSocket at this request timeout: 60 minutes, the most it allows (the default is 5). The game reconnects by itself and carries on |
   | `--cpu 1` | Below 1 vCPU Cloud Run forces one request at a time, which would allow one player |
   | `--memory 256Mi`, `--execution-environment gen1` | The smallest that works: first generation allows 128 MiB and up, second generation needs 512 MiB. The relay uses far less |
   | `--set-env-vars '^@^RELAY_ORIGINS=...'` | The web pages allowed to use the relay. The `^@^` at the start tells gcloud the list's separator is `@`, so the commas stay inside the value (`gcloud topic escaping`). These two are also the relay's defaults; add your own pages here |

   Other settings the relay reads (all optional): `RELAY_MAX_PLAYERS` (2 to 8, default 2), `RELAY_MAX_ROOMS`,
   `RELAY_MAX_CONNECTIONS`, and the rest listed in `server/relay/README.md`.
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

- One instance means at most `RELAY_MAX_CONNECTIONS` (200) players at once, 100 rooms. Going beyond needs the
  instances to share rooms, for example through Redis publish and subscribe on Memorystore, as Google's WebSocket page
  describes: a second paid service and more code.
- Each WebSocket is cut after 60 minutes; the game reconnects to the same room as the same player within about a
  second, so a long climb carries on (the status line may say "Connection lost. Reconnecting…" for a moment).
- A new deploy or Cloud Run moving the instance ends every room; both games reconnect and carry on the same way.
