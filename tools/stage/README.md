# The stage

A stand-in streamer that is live all the time, so anyone can try Crowdcue without waiting for a stream. It is a web page with a cartoon avatar, Cue, and a scene around it. The page is connected to a real streamer node as its overlay: when a viewer pays for an effect, the node tells the stage, the stage runs the effect, and only then is the payment settled.

Hosted at https://stage-production-c713218c.up.railway.app, on the demo node (deployed from the [Railway template](../../infra/streamer/README.md)) and the hosted hub, on CKB testnet.

## What is real and what is a stand-in

| Part | |
|---|---|
| The payments | **Real**, on CKB testnet: the viewer's wallet in their browser, the hosted hub, the demo streamer's node. One hold invoice per tap, settled only after the stage acks the effect. |
| The overlay | **Real**: the same overlay code a streamer runs in OBS (`@crowdcue/overlay`), connected to the node over the same socket and token. |
| VTube Studio and OBS | **Stand-ins**: the mock servers the tests use (`@crowdcue/mock-vts`, `@crowdcue/mock-obs`), run inside the stage. They speak the real APIs, so the overlay can't tell. They can fail the way the real apps do. |
| The avatar and the scene | Drawn by the page, from what the stand-ins were asked to do: a hotkey makes Cue wave, an item drops a tomato, injected face parameters make Cue headbang or rock from a hit, an OBS filter shakes the scene. |

## What a visitor sees

- **Tap to fire:** a QR code and a link to the streamer's pay page. On a phone, a button opens it.
- **The effects:** each one's price and what it does. Wave, Hat, Blush, Spin, Headbang, Tomato, Confetti, Shake, Boss mode and Cheer (an alert). Headbang moves VTube Studio parameters, which a streamer node runs from image 0.1.1 on. The demo node runs 0.1.1 and has Headbang (saved 17 Dec 2026); a node on 0.1.0 refuses `prepare-node` and keeps its old list.
- **Not charged, on purpose:** a button that makes the next effect fail, the way VTube Studio does when its queue is full. The viewer who taps next sees "Didn't fire, not charged", and the stage shows the refusal. One press a few seconds, for a minute at most.
- **A crowd goal:** the stage keeps one open, "Boss mode for everyone": 2 CKB in 5 minutes, refundable. If the crowd reaches it, every pledge is charged and Boss mode fires; if not, every pledge is released. A new goal opens a minute after the last one ended, and the stage counts down to it. An ended goal links to its proof page, where anyone can check its signed record.
- **The last taps:** each fired or not charged, with the reason.

The page uses no external scripts, fonts or images, and respects reduced motion.

## Run it

```sh
pnpm --filter @crowdcue/stage prepare-node --agent https://<node> --env .testnet/demo.env
CROWDCUE_AGENT_URL=https://<node> CROWDCUE_OVERLAY_TOKEN=… CROWDCUE_PAY_URL=https://<relay>/s/<slug> \
  CROWDCUE_DOCK_KEY=… pnpm --filter @crowdcue/stage start
```

`prepare-node` signs in to the node's studio with its setup code (`CROWDCUE_CONTROL_TOKEN` from the env file), saves the stage's effects on the node, and writes the node's OBS dock key into the env file. It prints no secrets.

| Variable | |
|---|---|
| `CROWDCUE_AGENT_URL` | The streamer's node. Required. |
| `CROWDCUE_OVERLAY_TOKEN` | The node's overlay token: the secret in the overlay's address. Required. |
| `CROWDCUE_PAY_URL` | The streamer's pay page, for the QR code and the link. |
| `CROWDCUE_DOCK_KEY` | The node's OBS dock key. Set, the stage keeps a goal open. |
| `CROWDCUE_GOAL_GAP_MIN` | Minutes between one goal's end and the next. Default 1. |
| `PORT` | Default 8080. |

If a streamer opens their own overlay on the same node, the node keeps only the newest one, so the stage steps aside. It tries again 5 minutes later.

## The demo video

With a video at `tools/stage/public/demo.mp4` when the image is built (gitignored: it is made by `tools/e2e/src/record-demo.ts` and `cut-demo.ts`), the stage serves it at `/demo` (a page) and `/demo.mp4` (the file, with byte ranges so players can seek). Without one, both answer 404.

## Deploy

[infra/stage/Dockerfile](../../infra/stage/Dockerfile) builds it into one file on `node:22-bookworm-slim`, pinned by digest. On Railway: one service built from that Dockerfile, with the variables above (set `PORT` explicitly), and a healthcheck on `/health`.

## Tests

`pnpm --filter @crowdcue/stage test`: 13 tests against a stand-in node. Effects fire and are acked; a refusal is nacked with its reason and the next tap fires; items, OBS filters and Boss mode turn on and then off; a repeated message is counted once; the stage steps aside for a newer overlay and comes back; the goal loop starts goals, waits, and stops asking once refused.

`pnpm e2e:hosted` with `CROWDCUE_STAGE_URL` set runs a new viewer through the hosted stage ([docs/m6/stage-hosted.json](../../docs/m6/stage-hosted.json)), and `pnpm e2e:hosted-goal` pledges to its goals.
