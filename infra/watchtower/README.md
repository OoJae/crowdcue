# Watchtower (W)

The operator's watchtower in one container: a Fiber node (fnn 0.10.1, the official image pinned by digest) used only for its watchtower, behind the watch proxy (`services/watch-proxy`). Browser wallets have no watchtower of their own and lose a channel's secrets if their storage is wiped, so each hands its channel to W. If the hub ever closes a viewer's channel by force while the viewer is away, W settles the viewer's side, and the sweep-back sends it to the address the viewer's own key controls.

This is the one place where Crowdcue holds viewers' money: between W settling a force-closed channel and the sweep sending it back. It is disclosed in [docs/trust-model.md](../../docs/trust-model.md).

| File | What it does |
|---|---|
| `Dockerfile` | Builds the watch proxy into one file onto `nervos/fiber:0.10.1`. Build it from the repo root. |
| `entrypoint.sh` | Starts fnn and the proxy side by side and stops them together. |
| `fnn-testnet.yml` | W's fnn config for CKB testnet: listens on loopback only, announces nothing, RPC on loopback with only the `info` and `watchtower` modules. |
| `fnn-mainnet.yml` | The same for CKB mainnet, made with fnn's mainnet scripts (v0.10.1). Picked by `CROWDCUE_NETWORK=mainnet`. |
| `proxy-config.mjs` | Writes the proxy's config from the service's variables at every start. |

The proxy is the only way in. A signed-in viewer's wallet gets its watchtower address from the relay: `wss://<W>/w/<node key>/<lock args>/<token>`, where the token is made from `CROWDCUE_WATCH_SECRET` and binds that node key to the viewer's own CKB lock. The proxy then:

- writes each call to a journal on disk before answering it, and passes it on to W in order, retrying until W takes it, so a W restart never reaches the browser (fiber-js opens this socket once and never reopens it);
- lets through only the calls a node makes to keep W up to date. `remove_watch_channel` is answered but not passed on: a node sends it when its channel closes, which includes a force-close by the hub, exactly when W must keep watching;
- gives each channel to the viewer that registered it first, so no wallet can touch another's.

## Variables

| Variable | |
|---|---|
| `FIBER_SECRET_KEY_PASSWORD` | Random. fnn encrypts W's key on the volume with it. |
| `CROWDCUE_WATCH_SECRET` | Random, shared with the hub's relay (the same variable there). |
| `CKB_SECRET_KEY` | W's CKB key. fnn settles to it, and the sweep-back signs with it (the proxy gets it as `CROWDCUE_WATCHTOWER_KEY`; fnn never sees the proxy's secret). Left out, fnn makes its own key and there is no sweep-back: W keeps what it settles until the operator returns it. |
| `CROWDCUE_NETWORK` | `testnet` (default) or `mainnet`: W's fnn config, and the scripts the sweep-back looks for. |
| `CKB_RPC_URL` | Default `https://testnet.ckbapp.dev/` on testnet; required on mainnet. |
| `PORT` | 8229. **On Railway, set it explicitly:** Railway gives every service `PORT=8080`, which overrides the image's own. |

W needs a little CKB of its own (fees, and the cells it settles into). The hosted one was given 600 testnet CKB.

## On Railway

| Setting | Value |
|---|---|
| Builder | `DOCKERFILE`, `dockerfilePath` `infra/watchtower/Dockerfile` |
| Volume | Mounted at `/data` |
| Networking | A public domain on port 8229. The hub's `CROWDCUE_WATCH_URL` is `wss://<that domain>`. |
| Healthcheck | Path `/health` |
| Region | Away from the hub's (the hosted pair: hub in us-east4, W in europe-west4), so one outage takes out only one of them |

## What the sweep-back does

At the first start, `proxy-config.mjs` records the chain's tip in `/data/watch/from-block`; the sweep looks for W's settlements from there. Each cell W settled from a viewer's channel goes back to that viewer's own lock (the lock args in their watchtower address, which their passkey controls), less the fee. It is tested in the M4 drills: `tools/drills/src/wipe-storage.ts` (a wallet's storage wiped, then the hub force-closes) and `watchtower-down.ts`.

The volume holds `/data/fiber` (fnn's store, its watched channels and encrypted key) and `/data/watch` (the proxy's config, its record of the calls it answered, and the sweep's progress).
