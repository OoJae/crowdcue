# Hub (H) and relay

The operator's side of Crowdcue in one container: the hub's Fiber node (fnn 0.10.1, the official image pinned by digest) and the relay, on one volume. The relay hands out invoices, accepts viewers' channels, opens the hub's channels to streamers, serves the pay page, and passes browser wallets' WebSocket through to H. H routes every tap; it never holds a viewer's or a streamer's keys.

| File | What it does |
|---|---|
| `Dockerfile` | Builds the relay into one file, plus the pay page, onto `nervos/fiber:0.10.1`. Build it from the repo root. The pay page's build copies the load-run and drill records (`docs/m6`, `docs/m4`) into the status page; `.dockerignore` lets those in and keeps everything else out. |
| `entrypoint.sh` | Starts fnn and the relay side by side and stops them together. See [What the entrypoint does](#what-the-entrypoint-does). |
| `fnn-testnet.yml` | H's fnn config for CKB testnet: never announced, no bootnodes, up to 512 peers and 300 pending channels, accepts no channel by itself (the relay accepts each viewer's), waits for the disk on every store write, RPC on loopback. |
| `viewer-node-testnet.yml` | The config browser wallets start with (served at `/api/node`). The relay fills in the CKB RPC and, when there is an operator watchtower, its address. |
| `fnn-mainnet.yml`, `viewer-node-mainnet.yml` | The same for CKB mainnet, made from the testnet files with fnn's mainnet scripts (v0.10.1). Picked by `CROWDCUE_NETWORK=mainnet`. |
| `relay-config.mjs` | Writes the relay's config from the service's variables at every start. |

## Variables

| Variable | |
|---|---|
| `FIBER_SECRET_KEY_PASSWORD` | Random. fnn encrypts H's key on the volume with it. Keep a copy. |
| `CROWDCUE_RELAY_SECRET` | Random, 32 bytes as hex. Signs viewers' sessions. |
| `CROWDCUE_STREAMERS` | `slug:token,slug:token`: each streamer's slug and the relay token their agent connects with. Changing it redeploys the hub; the invite token below adds streamers without that. |
| `CROWDCUE_INVITE_TOKEN` | Optional, random (`openssl rand -hex 24`). The operator's token for `pnpm invite`: adding, listing and revoking streamers while the relay runs, with no restart (see the [runbook](../../docs/runbook.md), "Inviting a streamer"). Kept out of fnn's environment. |
| `CROWDCUE_PILOT_TOKEN` | Optional, random (`openssl rand -hex 24`). The operator's token for `pnpm pilot:report`: reading the relay's pseudonymous activity record (`GET /api/pilot/activity`). Without it the record is still kept, but nothing serves it. Kept out of fnn's environment. |
| `CROWDCUE_OPEN_STREAMER_CHANNELS` | `1` to let the relay open H's channel to each streamer (it spends H's CKB). Off by default. |
| `CROWDCUE_STREAMER_CHANNEL_CKB` | Optional. What H puts in each streamer channel. Default 500. |
| `CROWDCUE_WATCH_URL`, `CROWDCUE_WATCH_SECRET` | Optional, both or neither: the operator watchtower (see [infra/watchtower](../watchtower/README.md)). Set, browser wallets hand their channels to it. |
| `CROWDCUE_FREE_TAPS` | `1` for the free first taps a new viewer gets while their wallet is set up. |
| `CROWDCUE_TREASURY_KEY` | Optional. A CKB key that funds viewers' first channels and streamers' start-up grants. With it, `CROWDCUE_VIEWER_FUNDING_CKB` and `CROWDCUE_STREAMER_GRANT_CKB` set the amounts. |
| `CROWDCUE_HUB_FLOAT_CELLS` | Optional, with the treasury. The treasury keeps H's wallet in this many cells of at least 200 CKB, so H can accept that many viewers' channels at once: when H has fewer, it pays H's own lock the missing ones. It never spends what refilling every funding slot once needs. `CROWDCUE_HUB_FLOAT_CELL_CKB` sets each cell's size (default 200 in this image). Off by default. |
| `CROWDCUE_KICK_CLIENT_ID`, `CROWDCUE_KICK_CLIENT_SECRET` | Optional: the operator's Kick app, for streamers' Kick chat bots. Its redirect URL is `https://<domain>/kick/callback` and its webhook `https://<domain>/kick/webhook`. |
| `CROWDCUE_ALERT_WEBHOOK` | Optional, secret: a webhook (Discord, Slack, ntfy) the relay posts to on errors, anomalies and the warnings that hold viewers or streamers up, such as the hub dropping a streamer's node to clear its route or running short of cells. The same alert at most once in 10 minutes, at most 20 an hour. `CROWDCUE_ALERT_NAME` names this relay in them. |
| `CROWDCUE_CKB_USD`, `CROWDCUE_CKB_USD_AT` | Optional: the price of 1 CKB in US dollars, and when it was taken (ISO 8601, required with the price). The pay page then shows "≈" dollar figures beside CKB amounts and names the price and its day. Display only: every charge is exact CKB. On testnet the page says the figures are what the same CKB would cost on mainnet. |
| `CROWDCUE_RELAY_JSON` | Optional. JSON merged on top of the written config, key by key: limits for a load test, say. |
| `CROWDCUE_NETWORK` | `testnet` (default) or `mainnet`. Mainnet needs `CKB_RPC_URL`, turns the real-money caps on, and refuses `CROWDCUE_TREASURY_KEY` and `CROWDCUE_FREE_TAPS` (see [runbook](../../docs/runbook.md), "Running a capped mainnet stream"). |
| `CROWDCUE_REAL_MONEY` | `1` for the real-money caps on testnet, to try them. |
| `CROWDCUE_CAP_CHANNEL_CKB`, `CROWDCUE_CAP_PRICE_CKB`, `CROWDCUE_CAP_VIEWER_DAY_CKB`, `CROWDCUE_CAP_STREAMER_DAY_CKB` | Optional, under the caps: the most one channel holds (default 300, its deposit included), one effect or pledge costs (20), one wallet spends in a UTC day with the fee (60), and one stream takes in a day (1000), in CKB. |
| `CKB_RPC_URL` | A CKB RPC with the indexer. Default `https://testnet.ckbapp.dev/` on testnet; required on mainnet. |
| `CKB_SECRET_KEY` | Optional, first start only: H's CKB key. Left out, the node makes its own. |
| `PORT` | 8787. **On Railway, set it explicitly:** Railway gives every service `PORT=8080`, which overrides the image's own. |

Secrets stay in the environment and are read by the process that needs them; the written config files hold only shape.

## On Railway

The hosted hub runs as one service with these settings. Railway stopped reading `railway.json` on 2026-12-01, so they are set on the service:

| Setting | Value |
|---|---|
| Builder | `DOCKERFILE`, `dockerfilePath` `infra/hub/Dockerfile` |
| Volume | Mounted at `/data` |
| Networking | A public domain on port 8787 (the pay page, the API, agents' `/agent` WebSocket and browser wallets' WebSocket to H), and a TCP proxy to port 8228 (streamers' and native nodes' p2p) |
| Healthcheck | Path `/api/health`, timeout 300 s |
| Restart policy | `ALWAYS` |
| Draining seconds | 30 |
| Replicas | 1 (one volume) |

fnn's `store_sync_writes: true` makes H wait for every channel update to reach the volume. On a Railway volume (about 4.4 ms a synced write) one hub carried 2 taps a second inside every target, and about 8 a second when offered 15; with it off, the same hub carried all 15. Separately, fnn 0.10.1 stalled for several seconds at a time under sustained load, with or without it ([docs/benchmarks.md](../../docs/benchmarks.md)). It stays on: without it, a crash of the host could lose a channel state H has already signed.

The public addresses come from Railway's own variables: `RAILWAY_PUBLIC_DOMAIN` gives the pay page's URL and browser wallets' address for H (`/dns4/<domain>/tcp/443/wss/p2p/<H's peer id>`); `RAILWAY_TCP_PROXY_DOMAIN` and `RAILWAY_TCP_PROXY_PORT` give streamers' nodes theirs. Off Railway, set `CROWDCUE_PUBLIC_DOMAIN`, `CROWDCUE_HUB_TCP_HOST` and `CROWDCUE_HUB_TCP_PORT`. Railway's edge writes the client's address into `X-Real-IP`, which a client can't set, so the relay's per-address limits use it.

Besides the pay page (`/`, `/s/<slug>`), the domain serves `/status`, a public status page, with its numbers as JSON at `/api/status`. Those come from H's own node (`node_info`, `list_channels`, cached 10 s), the watch proxy's public log of what W returned from force-closed channels (`/sweeps`, when it runs the sweep job) and the relay; they show no viewer's keys or addresses, only channel counts, balances and transactions. `/privacy` is the privacy policy the platform apps link to.

One domain carries both HTTP and browser wallets: every WebSocket upgrade other than `/agent` is passed through, untouched, to fnn's p2p port, which takes WebSocket and TCP on the same port (`reuse_port_for_websocket`). A browser holds one such connection; the relay allows 8 per address at once.

## Funding H

H needs CKB for its side of each viewer channel (100 CKB plus the fee) and for each streamer channel. The relay accepts as many viewer channels at once as H has cells that can each fund one, so give H many cells, not one large one. The hosted hub's address is in `/api/health` (`hub.walletLockArgs`); `pnpm --filter @crowdcue/loadgen send` sends testnet CKB from the local wallets, one output per `--to`.

## What the entrypoint does

- **First start:** makes fnn's CKB key from `/dev/urandom`, or takes `CKB_SECRET_KEY`. fnn encrypts it in place with `FIBER_SECRET_KEY_PASSWORD`.
- **Every start:** writes fnn's config from the template with `CKB_RPC_URL` filled in, then the relay's config (`relay-config.mjs`), so a change of variables needs only a restart.
- **Secrets:** fnn gets the key password and none of the relay's secrets; the relay gets its secrets and not the key password.
- **Stopping:** the relay first, then fnn. If either exits on its own, the other is stopped and the container exits, so the restart policy brings both back.

The volume holds `/data/fiber` (fnn's store and encrypted key) and `/data/relay`: the written configs, and what the relay must remember across a restart (who used their free taps, whose channel was funded, which treasury slots are in use, the status page's running totals in `totals.json`, and the session secret when `CROWDCUE_RELAY_SECRET` isn't set).
