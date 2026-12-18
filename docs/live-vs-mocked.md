# What is live and what is mocked

Every payment in Crowdcue's tests, demos and load runs is a real Fiber payment between real, unmodified Fiber nodes (fnn 0.10.1, and fiber-js 0.10.1 in the browser). None of it is real money: it runs on the public CKB testnet, or on a local CKB chain, where CKB has no value. This page says which parts are real, which are stand-ins, and what hasn't been tried yet.

## Live

| What | Where it has run | Evidence |
|---|---|---|
| **Fiber nodes**: the hub, the streamers', the watchtower, viewers' | fnn 0.10.1 from the official image or release binaries, unmodified; fiber-js 0.10.1 in Chromium for the pay page | [spikes/README.md](spikes/README.md) |
| **Channels**: opened, used and closed on chain | The local chain and the CKB testnet. The WAN load run opened its 50 viewers' channels on testnet. | Funding and closing transactions in each run's JSON ([m6/](m6/)), viewable in the [testnet explorer](https://testnet.explorer.nervos.org/) |
| **Hold-on-ack**: one hold invoice per tap, settled only after the overlay confirms, cancelled otherwise | The local chain (spike 4: 500 taps, 0 charged-but-not-fired) and testnet (the demo and the WAN load run) | [spikes/README.md](spikes/README.md), [benchmarks.md](benchmarks.md) |
| **Crowd goals and votes**: pledges held, then all settled or all released; the signed public record | The local chain (spike 11 and the milestone 3 run: 60 pledges, 0 stuck), and the CKB testnet: a new viewer's pledges to the always-on stage's goals through the hosted hub, one reached (charged, its reward fired, the signed record checked on the page) and one missed (released to the shannon) | [m3/](m3/), [m6/hosted-goal.json](m6/hosted-goal.json) with screenshots in [m6/hosted-goal/](m6/hosted-goal/) |
| **Failure drills**: hidden tab, agent killed, hub restarted, streamer link cut, storage wiped, watchtower down, overload | The local chain | [m4/](m4/) |
| **Onboarding**: passkey wallet, free first taps, treasury-funded channel, spending limit, withdraw | The local chain and testnet (the README's timing table) | [m2/](m2/) |
| **One wallet on another device**: the hub closes the channel another device holds, with that device online or without it, and the money comes back to the wallet's address (the watchtower returns it after a forced close) | The local chain, with three browser profiles standing in for three devices holding one wallet. Not yet on testnet, where a forced close waits about 4 hours, nor with a passkey synced between two real devices. | [m4/devices-e2e.json](m4/devices-e2e.json), with screenshots in [m4/](m4/) |
| **The overlay**: the OBS page's own code, driving VTube Studio's and obs-websocket's APIs | Headless Chromium in the tests and load runs, against the stand-ins below | [m1/](m1/), [m5/](m5/) |
| **The streamer's node in one container** | Docker on this machine, and Railway: the load run's five streamers, and S0, the founder's own node (`oojae`), which the hosted hub serves now. Published as the public image `ghcr.io/oojae/crowdcue-streamer`. | [m5/image-e2e.json](m5/image-e2e.json) |
| **A new streamer from the Railway template**: deploy with the invite's three values, secrets generated, the studio's sign-in, the hub's channel, then a new viewer's taps on the new node | The [public template](https://railway.com/deploy/MxXpWD) deployed into a new Railway project against the hosted hub, on CKB testnet. A script stands in for the streamer's clicks. The hosted hub sent the new node its start-up grant of 270 test CKB from the operator's treasury, and opened its channel, with nobody touching the node. | [m6/template-grant.json](m6/template-grant.json), [m6/template-grant-hosted.json](m6/template-grant-hosted.json); an earlier run without the grant: [m6/template.json](m6/template.json) |
| **The README on a clean machine**: install, build, the local chain, the demo as a person would use it, the unit tests | A bare Node 22 container (Debian 12) with a new user and nothing else installed, running the README's commands as written. A script plays the person at the demo, with Chromium's stand-in passkey. | [m6/fresh.json](m6/fresh.json), [m6/fresh-demo.json](m6/fresh-demo.json) |
| **The hosted operator**: hub, relay and watchtower | Railway, on CKB testnet. Hub in US East (Virginia), watchtower in EU West (Amsterdam). | [trust-model.md](trust-model.md) |
| **The WAN load run**: 50 viewer nodes in three regions paying five streamers' nodes through the hosted hub | Railway and the public internet, on CKB testnet | [benchmarks.md](benchmarks.md) |
| **A new viewer on the hosted services**: the pay page, a passkey wallet, a free tap on the streamer's overlay, the treasury-funded channel, a paid tap, a withdrawal | The hosted hub and S0, on CKB testnet. A script plays the viewer, with Chromium's stand-in passkey. | [m6/hosted.json](m6/hosted.json), with screenshots in [m6/hosted/](m6/hosted/) and on the [status page](https://hub-production-eded20a3.up.railway.app/status) |
| **The always-on stage**: a stand-in streamer that is live all the time, so anyone can tap; each tap paid on a real node and settled only after the stage ran the effect | Railway, on CKB testnet: the [stage](https://stage-production-c713218c.up.railway.app)'s page is the overlay of the demo node, which was deployed from the public template and funded by the hub's grant. The overlay code is the real one; the VTube Studio and OBS it drives are the stand-ins below, and the page draws the avatar from what they were asked to do. Three **test bots**, viewer nodes of my own on a Railway worker, pledge to each stage goal up to about 60% of its target (`tools/loadgen/src/stage-crowd.ts`); the stage says so, and they pay only the demo streamer, which the pilot report counts as the builder's. | [m6/stage-hosted.json](m6/stage-hosted.json), with screenshots in [m6/stage-hosted/](m6/stage-hosted/); [tools/stage](../tools/stage/README.md) |
| **The public status page**: the hub's state, its channels with their transactions, what the watchtower returned from force-closed channels, and the relay's running totals | The hosted hub. Read from H's node (`node_info`, `list_channels`), the watch proxy's public log (`/sweeps`) and the relay on each refresh; the load runs and drills on the same page are marked synthetic. | [/status](https://hub-production-eded20a3.up.railway.app/status), as JSON at [/api/status](https://hub-production-eded20a3.up.railway.app/api/status) |

## Stand-ins

| Real thing | Stand-in | Where the stand-in is used | The real one |
|---|---|---|---|
| **VTube Studio** | [tools/mock-vts](../tools/mock-vts/): speaks VTube Studio's public API and runs hotkeys at VTube Studio's pace | Tests, load runs, the always-on stage, and `pnpm demo` without `--real-vts` | `pnpm demo --real-vts` is built to drive a real VTube Studio through its public API, but hasn't yet been run against one. That check, in OBS on macOS, is still to do (below). |
| **OBS** | [tools/mock-obs](../tools/mock-obs/): speaks obs-websocket 5 | Tests, the always-on stage, and `pnpm demo` without `--real-obs` | `pnpm demo --real-obs` is built to drive a real OBS through obs-websocket 5. Not yet run against one either |
| **Twitch, YouTube and Kick** | Stand-ins that speak each platform's API: Twitch's device sign-in, Helix and EventSub; Google's sign-in and the YouTube Data API; Kick's sign-in and signed webhooks | The chat end-to-end test ([m5/chat-e2e.json](m5/chat-e2e.json)) The operator's Kick and YouTube apps are registered, and both answer sign-in requests. Twitch's is waiting on the operator account's two-factor setup. None has carried a real stream's chat yet. |
| **Passkeys** | Chromium's virtual authenticator, with PRF | The automated browser tests | The pay page asks the browser for a real passkey. Real phones are still to be tried (below). |
| **Viewers in the load runs** | Scripted viewers: one native Fiber node each, paying with the pay page's own paying code (`packages/viewer`), tapping at random (Poisson) times | Load runs | Real viewers come with the pilot |
| **The streamer's game** | Slime Garden, a small game made for the demo | The demo and its tests | Any game, through [packages/game-link](../packages/game-link/README.md) |
| **Streamer.bot** | [tools/mock-streamerbot](../tools/mock-streamerbot/): speaks Streamer.bot's WebSocket server as its documentation describes (Hello, password sign-in, GetActions, DoAction) | Tests and `pnpm e2e:streamerbot` ([m5/streamerbot-e2e.json](m5/streamerbot-e2e.json)) | Built to drive a real Streamer.bot (0.2.5 or later), but not yet run against one: it runs on Windows and the founder streams from macOS. A Streamer.bot effect is charged once Streamer.bot takes the request, not once the action is seen to work |
| **Songs** | Three short tunes made for the demo | The demo | The streamer's own music |

## Money

- **Test CKB only.** Testnet CKB comes free from the [faucet](https://faucet.nervos.org); the local chain mints its own. The pay page shows approximate dollars beside CKB amounts, but they come from a price the hub operator types in and dates (1 CKB ≈ $0.00124 on 17 Dec, from a public market page), not a live feed. On testnet the page says they show what the same CKB would cost on mainnet. Nothing is charged in dollars.
- **Dollars are a test token, on the local chain only.** A streamer can price effects in test-USD, an xUDT the project mints that is worth nothing.
  - **Built and checked end to end** (`pnpm e2e:dollars`, [m6/dollars-e2e.json](m6/dollars-e2e.json)): the hub's channel to the streamer in it, the viewer's channel, free and paid taps, receipts to the half cent, withdrawal, and the watchtower returning a force-closed channel's dollars.
  - **The treasury funding a channel in dollars** for a viewer with an empty wallet is built and checked the same way, on the local chain only (`pnpm e2e:dollars:funded`, [m6/dollars-funded-e2e.json](m6/dollars-funded-e2e.json)). The hosted treasury funds CKB channels only.
  - **Where prices are in CKB:** the demo, testnet and the hosted deployment. The hosted hub whitelists no token.
  - **No real stablecoin:** there is none with liquidity on Fiber mainnet.
- **Mainnet: one capped stream, me on both sides. No fiat on-ramp, no price feed.** A capped real-money mode for one mainnet stream is built and checked on the local chain (`pnpm e2e:real-money`, [m7/real-money-e2e.json](m7/real-money-e2e.json); [design.md](design.md) §12):
  - caps on one channel, one tap or pledge, one wallet's day and one stream's day, enforced by the relay before anything is paid;
  - no treasury and no free taps;
  - the pay page asks before any money moves.

  On 17 Dec it ran on mainnet with real CKB: my streamer node took payments from my own iPhone, and every outcome came out as designed: a tap fired and charged, a refused tap not charged, a goal reached and charged, a goal missed and released ([m8/mainnet-proof.md](m8/mainnet-proof.md)). No one else has paid on it yet.
- **Free taps and the treasury** spend the operator's test CKB. They are on in the local demo, `pnpm demo:testnet` and the hosted hub. The hosted treasury puts 150 test CKB into each new viewer's channel (100 of it is the channel's deposit), one channel per passkey and five per address a day.

## Synthetic numbers

- **Load runs** are synthetic: scripted viewers, a stand-in VTube Studio, and the operator's own Railway services playing the streamers. They measure what the payment path and the hub carry, not what viewers do. Method and results are in [benchmarks.md](benchmarks.md).
- **Spike latencies** are loopback numbers on one machine: what Crowdcue's own logic adds, not what a viewer sees.

## Not tried yet

- **A real stream:** OBS 33 on macOS with a real VTube Studio, streamed to Twitch, YouTube and Kick at once.
- **The capped stream in real CKB** on the founder's channel. It is built, and waits for the founder's yes and a counsel review. If it runs, it will be reported apart from everything above.
- **Phones:** passkeys with PRF on iOS and Android, a passkey synced from one device to another (the same wallet, then "Bring it here"), and how often a phone's app switching force-closes a channel ([fiber#1791](https://github.com/nervosnetwork/fiber/issues/1791)).
- **The chat bots on a real stream's chat**, and Twitch's app.
- **A real Streamer.bot**, with VNyan or Warudo behind it, on a Windows pilot's machine.
- **Pilot streamers and their viewers** (milestone 7). The tools that count a pilot are built and checked on the local chain: the relay's pseudonymous activity record and `pnpm pilot:report` (`e2e:dollars`, `e2e:goals`). There is no pilot data yet. [m7/example-dollars-e2e.md](m7/example-dollars-e2e.md) is a report made from a test run.
