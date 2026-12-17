# Streamer node

The streamer's side of Crowdcue in one container: their Fiber node (fnn 0.10.1, the official image pinned by digest) and the cue agent, on one volume. The agent also serves the OBS overlay page at `/overlay/` and the studio at `/studio/`. Every tap is paid to this node, and nobody else holds its keys.

| File | What it does |
|---|---|
| `Dockerfile` | Builds the agent into one file, plus the overlay page and the studio, onto `nervos/fiber:0.10.1`. Build it from the repo root. |
| `entrypoint.sh` | Starts fnn and the agent side by side and stops them together. See [What the entrypoint does](#what-the-entrypoint-does). |
| `fnn-testnet.yml` | fnn's config for CKB testnet. The node is never announced and has no bootnodes, accepts no channel by itself (the agent accepts the hub's), waits for the disk on every store write, and keeps its RPC on loopback. |
| `fnn-mainnet.yml` | The same for CKB mainnet, made with fnn's mainnet scripts (v0.10.1). Picked by `CROWDCUE_NETWORK=mainnet`. |
| `compose.yml` | Docker Compose: the node, plus Caddy for HTTPS under the `https` profile. |
| `new-env.sh` | Prints a `.env` with fresh secrets and blanks for what the invite gives. |
| `publish.sh` | Builds the image for amd64 and arm64 and pushes it, with its own labels rather than the base image's. Published as `ghcr.io/oojae/crowdcue-streamer`. |

## What the streamer needs

From the operator's invite: their slug and display name, the relay's URL and their relay token, and the hub's node key. `new-env.sh` makes the secrets, and the node makes its key on the first start.

| Variable | |
|---|---|
| `CROWDCUE_SLUG`, `CROWDCUE_NAME` | From the invite |
| `CROWDCUE_RELAY_URL`, `CROWDCUE_RELAY_TOKEN` | From the invite. The URL is the relay's agent socket, `wss://<relay>/agent`. |
| `CROWDCUE_HUB_PUBKEY` | From the invite. The node accepts channels from this hub only. |
| `CROWDCUE_SEED` | 32 random bytes as hex. Every effect's payment secret derives from it. |
| `CROWDCUE_OVERLAY_TOKEN` | Random. It is the secret in the OBS overlay's address. |
| `CROWDCUE_CONTROL_TOKEN` | Random. The studio's setup code. Left out, the overlay token is the setup code. |
| `FIBER_SECRET_KEY_PASSWORD` | Random. fnn encrypts its keys on the volume with it. |
| `CROWDCUE_NETWORK` | `testnet` (default) or `mainnet`: which fnn config the node starts with, and the invoices' currency. Only for a hub that runs on mainnet too. |
| `CKB_RPC_URL` | A CKB RPC with the indexer. Default `https://testnet.ckbapp.dev/` on testnet; required on mainnet. |
| `CKB_SECRET_KEY` | Optional, first start only: the node's CKB key. Left out, the node makes its own. |
| `PORT` | Default 8788. **On Railway, set it explicitly:** Railway gives every service `PORT=8080`, which overrides the image's own, and the domain on 8788 then answers 502. |
| `CROWDCUE_TWITCH_CLIENT_ID` | Optional, from the operator: their Twitch app. Set, the studio can connect the chat bot to Twitch. |
| `CROWDCUE_YOUTUBE_CLIENT_ID`, `CROWDCUE_YOUTUBE_CLIENT_SECRET` | Optional, from the operator, or from a Google project of your own: the chat bot on YouTube. Both or neither. |

The seed and the key password exist only in these variables. Keep a copy. Without them the volume's key can't be opened, and taps that are held can't be settled.

## Run it

### On the streaming PC, with Compose

```sh
cd infra/streamer
./new-env.sh > .env      # then fill in the invite's five values
docker compose up -d
```

The studio is at http://localhost:8788/studio/. The port is published on loopback only, so OBS and a browser on the same machine reach it and nothing else does. Passkeys work on `localhost`.

### On a server, with HTTPS

Point a domain at the server, set `DOMAIN` in `.env`, and start the `https` profile:

```sh
docker compose --profile https up -d
```

Caddy gets a certificate and proxies to the node. The studio is then at `https://$DOMAIN/studio/`. HTTPS is needed here: passkeys need a secure context, and the overlay's address carries a secret.

### On Railway

**From the template:** [railway.com/deploy/MxXpWD](https://railway.com/deploy/MxXpWD). It asks for the invite's three values (slug, display name and relay token) and deploys one service from the public image `ghcr.io/oojae/crowdcue-streamer:0.1.1` (amd64 and arm64), with:

- a volume at `/data` and a public domain on port 8788;
- the seed, the key password and both tokens generated fresh for each deploy;
- the relay's URL and the hub's key filled in for the hosted Crowdcue hub. Change them if your invite names another hub;
- the healthcheck, restart policy and draining time below. The template carries the timeout and the draining time as the variables `RAILWAY_HEALTHCHECK_TIMEOUT_SEC` and `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`.

After the first deploy, copy `CROWDCUE_SEED` and `FIBER_SECRET_KEY_PASSWORD` from the service's Variables to somewhere safe. Then follow [After the first start](#after-the-first-start). The setup code for the studio is `CROWDCUE_CONTROL_TOKEN`.

**By hand**, from the image or from this repo: one service with these settings. Railway stopped reading `railway.json` on 2026-12-01, so they are set on the service itself:

| Setting | Value |
|---|---|
| Source | The image `ghcr.io/oojae/crowdcue-streamer:0.1.1`, or this repo with root directory `/` |
| Builder | From the repo only: `dockerfilePath` `infra/streamer/Dockerfile`. Set it explicitly: spike 15 saw a redeploy fall back to Railpack. |
| Volume | Mounted at `/data` |
| Variables | The table above, with `PORT` set to 8788. In a template, generate the secrets: `${{secret(64, "0123456789abcdef")}}` for the seed, and `${{secret(48, "0123456789abcdef")}}` for the two tokens and the password. Set them in the template's editor. A project variable with `${{secret(…)}}` is turned into a fixed value when it is saved, and a template made from that project would give every streamer the same seed. |
| Networking | A public domain on port 8788. Railway's edge gives it HTTPS, and passes WebSockets through. |
| Healthcheck | Path `/health`, timeout 300 s. It answers once fnn's RPC is up. |
| Restart policy | `ALWAYS` |
| Draining seconds | 40: the agent takes up to 25 s to finish the taps in flight |
| Replicas | 1. A volume can be attached to one replica only. |

## After the first start

1. Open `/studio/` and sign in with the setup code (`CROWDCUE_CONTROL_TOKEN`). Then add a passkey so the code isn't needed again. If the code leaks, give `CROWDCUE_CONTROL_TOKEN` a new value and restart: the overlay's address stays the same.
2. Look at **Node wallet** in Setup. To accept the hub's channel, the node puts in 100 CKB of its own and keeps a 61 CKB change cell. The 100 CKB comes back at cash-out. If the operator's relay gives start-up grants, the studio says the grant is on its way, and it lands within a minute. Otherwise send at least 162 CKB to the address shown (on testnet, from the [faucet](https://faucet.nervos.org/)).
3. The hub opens its channel once the wallet can pay its side. **Hub channel** turns ready.
4. Copy the overlay's address from the studio into OBS as a Browser source. The node starts with three on-screen alerts (Cheer, GG and Hype), which need no other app. Change them in the effect editor.
5. Optional: under **Chat bot**, press Connect for Twitch or YouTube. Open the page it names, signed in as yourself, and type the code it shows; do this off stream, because whoever types the code first connects their account. The bot then answers `!cue` in your chat with your pay page's link, and links viewers' chat names. Its tokens stay on the volume (`chat.json`). Kick needs no variable here: if the operator's relay offers it, press Connect for Kick, open the link (also off stream), and allow Crowdcue on Kick's page. The relay holds your Kick token, because Kick sends chat only to a public webhook.

## What the entrypoint does

- **First start:** it makes fnn's CKB key from `/dev/urandom`, or takes `CKB_SECRET_KEY`. fnn encrypts the key in place with `FIBER_SECRET_KEY_PASSWORD`, so the volume never holds it in the clear.
- **Every start:** it writes fnn's config from the template, with `CKB_RPC_URL` filled in, so a new image brings its config with it. To use your own config, set `FIBER_CONFIG_TEMPLATE` to a file you mount.
- **Secrets:** each process sees only its own. fnn gets the key password, not the seed, the tokens or the YouTube client secret. The agent gets the seed and the tokens, not the key password.
- **Stopping** (SIGTERM, from a redeploy or `docker stop`): the agent stops taking taps and finishes the ones in flight, then fnn stops. If either process exits on its own, the other is stopped too, and the restart policy brings both back.

The volume holds:

| Path | Contents |
|---|---|
| `/data/fiber` | fnn's store and encrypted keys |
| `/data/agent` | The tap journal, the fired log, the stream's state, the studio's devices, the effects saved in the studio, and the chat bot's tokens and YouTube units used today (`chat.json`, readable by the agent only) |

## Tested

`pnpm e2e:image` builds the image and runs it on the local devnet the way a streamer runs it: environment variables and a volume, nothing else, and a node that starts with an empty wallet. Its results are in [docs/m5/image-e2e.json](../../docs/m5/image-e2e.json). It checks:

- first start: the node makes its key and fnn encrypts it; each process sees only its own secrets (fnn doesn't get the YouTube client secret); the chat bot is offered on Twitch and YouTube from the variables; the studio and the overlay page are served;
- the relay's start-up grant fills the wallet, and the hub waits until then to open its channel;
- a viewer's tap fires on an overlay connected to the container and is charged to the shannon;
- `docker restart` drains and stops cleanly, and brings back the same node, channel, studio sign-in and tap journal;
- End stream and cash-out close the channel, and the grant plus the takings land in the node's wallet.

`pnpm e2e:template` deploys the Railway template the way a new streamer does, on CKB testnet, against the hosted hub. The operator adds the invite's slug and token to the relay first. Its results are in [docs/m6/template.json](../../docs/m6/template.json), and the viewer's in [docs/m6/template-hosted.json](../../docs/m6/template-hosted.json). In the run on 2026-12-16:

| From the deploy request | |
|---|---|
| Railway's deploy passed its healthcheck (the image pulled from GHCR, fnn and the agent started) | 18.8 s |
| The node reached the relay | 20.0 s |
| The studio signed in with the generated setup code and showed the empty wallet | 22.5 s |
| 300 CKB sent to the wallet and committed, in place of a start-up grant | 29.2 s after sending |
| The hub's channel ready | 123.7 s after funding, 146.2 s after the deploy request |

A new viewer then used the new node through the hosted hub: the first tap fired, free, 3.7 s after the pay page opened; a paid tap fired in 1.6 s and was charged 1.05 CKB; the withdrawal was on chain in 18.5 s. All 10 checks passed, and all 11 of the viewer's.
