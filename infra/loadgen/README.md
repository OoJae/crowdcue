# Load-test worker

One region of the WAN load run in one container: native Fiber nodes (fnn 0.10.1, the official image pinned by digest) standing in for viewers' browser wallets, and the worker that drives them (`tools/loadgen/src/worker.ts`). Each viewer node pays with the pay page's own paying code (`@crowdcue/viewer`) through the hosted hub. One worker can also run the streamers' overlays: the OBS page's own code, headless, against a stand-in VTube Studio, as on a streamer's PC far from their node.

The coordinator, `tools/loadgen/src/wan.ts`, runs on any machine and drives the workers over HTTPS. It never carries a payment.

| File | What it does |
|---|---|
| `Dockerfile` | Bundles the worker into one file onto `nervos/fiber:0.10.1`. Build it from the repo root. |
| `fnn-viewer-testnet.yml` | The viewer nodes' fnn config for CKB testnet. Like a browser wallet, a node announces nothing, has no bootnodes and only dials out, to the hub's TCP address. Every hex value is quoted: the worker reads the file as YAML 1.2, where an unquoted `0x…` is a number. |

## Variables

| Variable | |
|---|---|
| `WORKER_TOKEN` | Random, 32 characters or more. Every route but `/health` needs `Authorization: Bearer <token>`. |
| `REGION` | A label for this worker's samples, e.g. `europe-west4` |
| `CKB_RPC_URL` | Optional. Default `https://testnet.ckbapp.dev/`. |
| `PORT` | 8790. **On Railway, set it explicitly:** Railway gives every service `PORT=8080`. |

## The routes

| Route | |
|---|---|
| `GET /health` | Region, node count, overlay count (no token) |
| `GET /time` | This machine's clock, so the coordinator can start every region at the same moment |
| `POST /setup` | Starts the viewer nodes: `{count, relayUrl, hub: {pubkey, address}, slugs, epoch}`. Their keys are kept in `/data/keys.json`, so the wallets can be swept back after the run. |
| `POST /open` | Gives each node a ready channel to the hub: `{channelCkb, minSpendCkb, parallel}` |
| `POST /overlays`, `GET /overlays` | Starts the streamers' overlays, `{streamers: [{slug, agentUrl, overlayToken}], hotkeys}`; then, what each stand-in VTube Studio ran |
| `POST /phase` | Runs a tap schedule at `startAt` (this worker's clock): a burst, or Poisson taps for a while |
| `GET /balances` | Each node's settled balance with the hub |
| `POST /close`, `POST /sweep` | Closes every channel cooperatively; sends each node's wallet to `{toArgs}` |
| `GET /jobs/:id` | Long calls answer `{job}` at once; this is their state and result |

## The hosted run

Three workers on Railway: `wan-us` (us-west2), `wan-eu` (europe-west4, which also runs the overlays) and `wan-asia` (asia-southeast1). Each has a volume at `/data`, a public domain on 8790, the healthcheck on `/health` and the restart policy `ON_FAILURE`. The hub and five load-test streamers (`load-1` to `load-5`, the streamer image) run in us-east4.

```sh
pnpm --filter @crowdcue/loadgen wan              # the run; writes docs/m6/load-wan.json
pnpm --filter @crowdcue/loadgen wan --name load-wan-2 --steady-rate 2 --steady-s 300   # a set steady rate, taps a second across the hub
pnpm --filter @crowdcue/loadgen wan --teardown   # close the channels, sweep the wallets back, cash out the streamers
pnpm --filter @crowdcue/loadgen exec tsx src/streamer-wallets.ts   # each load streamer's node wallet, open channels and last cash-out
```

**Between runs.** The worker and load-streamer services are stopped (`railway down`); `railway redeploy -s <service>` brings each back with its volume. The test streamers' own node wallets (about 320 CKB each) stay on their volumes and fund their side of the hub's channels next time.

**Before a run, on the hub:** raise the relay's per-address limits, because each worker's viewers share its address. Set `CROWDCUE_RELAY_JSON` to `{"hub":{"minCellCkb":101},"accept":{"maxConcurrent":16},"limits":{"ipTapsPerSecond":10000,"ipTapBurst":10000,"registrationsPerMinute":10000,"sessionsPerMinute":10000}}`. **Afterwards,** set it back without `limits`.

**The teardown order:**
1. Set `CROWDCUE_OPEN_STREAMER_CHANNELS=0` on the hub. The test streamers' wallets can pay their side, so the relay would otherwise open fresh channels to them as soon as they cash out.
2. Run `wan --teardown`.
3. Stop the services once `streamer-wallets.ts` shows every cash-out `closed`.
4. Set `CROWDCUE_OPEN_STREAMER_CHANNELS` back to `1`.

The coordinator reads `.testnet/wan.json` (each streamer's agent URL with its control and overlay tokens; each worker's URL and token), which is gitignored and never in a Docker context. It funds the viewer wallets from the local testnet wallets in `.testnet/keys.json`. While the local testnet nodes are busy (an e2e run on testnet), pass `--funders <file>`, a keys file of the same shape for a wallet of its own, so the run never spends a cell those nodes need; the teardown then sweeps back to that wallet. The 17 Dec run used `.testnet/wan-funder.json` (gitignored), filled from the faucet.

Run the workers in a datacenter. A worker in Docker on a home connection could not fund its nodes' channels: fnn's calls to the CKB RPC failed with "error decoding response body" five times, then it aborted the open, while the same image and RPC on Railway were fine. The likeliest cause is a read timing out on the slow link (funding fetches the channel contract's cell, about 100 KB).
