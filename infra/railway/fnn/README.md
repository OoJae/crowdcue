# fnn on Railway

One fnn 0.10.1 node on CKB testnet, for a streamer node (S). Spike 15 ran this image; its results are in [docs/spikes/README.md](../../../docs/spikes/README.md#spike-15-railway-persistence).

| File | What it does |
|---|---|
| `Dockerfile` | The official `nervos/fiber:0.10.1` image pinned by digest, plus curl |
| `railway-entrypoint.sh` | On the first boot only, writes `ckb/key` from `CKB_SECRET_KEY`. fnn then encrypts that file in place. Every boot, it counts boots in the volume and logs `crowdcue-ready … ms=… pubkey=…` when the RPC answers. |
| `config.yml` | The bundled testnet config, with `store_sync_writes: true` and no announcement. RPC stays on `127.0.0.1:8227`. |

## Service settings

Railway stopped reading `railway.json` on 2026-12-01, so these are set on the service itself:

| Setting | Value |
|---|---|
| Builder | `DOCKERFILE`, with `dockerfilePath` set to `Dockerfile`. Set it explicitly. On 13 Dec a `railway redeploy` built with Railpack instead and failed: `could not determine how to build the app`. The old deployment kept running, and a fresh `railway up` built with the Dockerfile. |
| Volume | Mounted at `/fiber` |
| Variables | `CKB_SECRET_KEY` (64 hex characters, needed for the first boot only) and `FIBER_SECRET_KEY_PASSWORD` |
| Restart policy | `ALWAYS` |
| Draining seconds | 30 (the time between SIGTERM and SIGKILL) |
| Replicas | 1, since a volume can be attached to only one replica |
| Domain or TCP proxy | None |

## Use

```sh
railway up --detach --service fnn
railway ssh --service fnn -- cat /fiber/boots
```

The RPC is reachable only from inside the container. Calls go through `railway ssh`, and each one takes about 11 s. `tools/spikes/src/spike15-railway.ts` wraps the JSON in base64 so it survives the ssh hop.
