# Benchmarks

How fast a tap goes from a viewer's press to the effect on stream, how many taps one hub and five streamers carry, and what broke along the way. Every number here comes from a JSON file in [m6/](m6/), which holds every tap's timings. The charts in [m6/charts/](m6/charts/) are drawn from those files by `pnpm charts`. The hosted hub's [status page](https://hub-production-eded20a3.up.railway.app/status) shows the same runs and publishes the files themselves, under [/evidence/data/](https://hub-production-eded20a3.up.railway.app/evidence/summary.json).

These are synthetic load runs: scripted viewers and a stand-in VTube Studio, all on test money ([live-vs-mocked.md](live-vs-mocked.md)). They measure the payment path, the hub and the streamers' nodes, not how real viewers behave.

## In short

- **Money stayed exact in every run.** Across 16,257 taps in eight runs, every tap ended either fired and charged once, or not charged; every viewer was charged exactly for the taps that fired; VTube Studio ran exactly one hotkey per fired hotkey tap. No effect was charged without firing.
- **The hosted hub, as deployed, met every target at 2 taps a second,** for five minutes and again for nine and a half (1,129 taps, on 17 December). A tap was on screen in 666 to 695 ms at the median and within 1.4 s for 95% of taps: about 0.6 s at the median from California and Amsterdam, 1.2 s from Singapore. A stream of the size Crowdcue starts with makes far fewer taps than that.
- **Above that, the hosted hub slows down.** At 6 taps a second it kept up for two minutes, then stalled three times for 5 to 10 seconds. Offered 15 a second, it carried about 8. Two things limit it: waiting for each write to reach its disk, which caps the rate, and stalls inside fnn 0.10.1 itself, which happened with that wait turned off too. The wait stays on: it is what keeps a crash of the host from losing a channel state the hub has signed.
- **On one machine,** one hub and five streamers carried up to about 56 payments a second before latency climbed.

## Across three regions, through the hosted hub (CKB testnet)

Fifty viewer nodes in three regions paid five streamers' nodes through the hosted hub, over the public internet, on CKB testnet.

| Part | Where it ran |
|---|---|
| The hub and relay | Railway, US East (Virginia): the [infra/hub](../infra/hub/README.md) image |
| Five streamers' nodes (`load-1`…`load-5`), each with its cue agent | Railway, US East: the streamer image, [infra/streamer](../infra/streamer/README.md) |
| Their overlays, each with a stand-in VTube Studio | Railway, EU West (Amsterdam): the overlay page's own code, far from its streamer's node, as a streamer's PC would be |
| 50 viewers: 17 in US West (California), 16 in EU West (Amsterdam), 17 in Southeast Asia (Singapore) | Railway, one worker per region ([infra/loadgen](../infra/loadgen/README.md)). Each viewer is its own fnn 0.10.1 node paying with the pay page's paying code (`packages/viewer`). |

Each viewer opened a 160 CKB channel to the hub on testnet. Every node is fnn 0.10.1, unmodified. The coordinator on a laptop only starts the phases and collects the results: it carries no payment. Each worker's clock is measured against the coordinator's, and each streamer's agent's clock against each worker's, so the streamer's times line up with the viewer's; the agents' clocks were within 5 ms of the workers'.

Six runs. The first five used the same viewers and channels; the sixth, on 17 December, opened new ones for the same viewers. The hub ran as deployed in all but load-wan-nosync:

| Run | Steady phase | Held at the streamers, a second | Press → on screen, p50 / p95 | Press → "Fired" on the page, p50 / p95 | Checks passed |
|---|---|---|---|---|---|
| [load-wan-2](m6/load-wan-2.json) | 2 a second for 5 minutes | 2.0 (all of it) | 695 / 1,416 ms | 953 / 1,783 ms | 12 of 12 |
| [load-wan-one-streamer](m6/load-wan-one-streamer.json) | A diagnostic: all 50 viewers tap one streamer, 3.2 a second for 1 minute | 3.15 (all of it) | 931 / 1,535 ms | 1,243 / 1,919 ms | 10 of 12 |
| [load-wan-6](m6/load-wan-6.json) | 6 a second for 3 minutes | 5.5 (all of it; the three stalls stretched it past the 3 minutes) | 1,140 / 9,619 ms | 1,450 / 11,033 ms | 9 of 12 |
| [load-wan](m6/load-wan.json) | 15 a second for 2 minutes | 8.2 | 22,581 / 34,346 ms | 36,577 / 50,399 ms | 8 of 11 |
| [load-wan-nosync](m6/load-wan-nosync.json) | 15 a second for 2 minutes, the hub's synced writes off for this run only | 14.2 (all of it) | 771 / 1,759 ms | 1,016 / 2,258 ms | 11 of 12 |
| [load-wan-1k](m6/load-wan-1k.json) | 2 a second for 9½ minutes: 1,129 taps | 2.0 (all of it) | 666 / 1,333 ms | 922 / 1,667 ms | 12 of 12 |

The money checks passed in all six, and every tap the limits let through fired. The checks that failed were latency targets, and one burst:
- **At 6 and 15 a second:** the latency targets.
- **The one-streamer run:** the median on screen was over its target. Also, 50 taps at once were more than one streamer's burst of 16, so the relay refused 33 of them before any money moved.
- **With synced writes off:** "Fired" on the page took a little over 2 s for the slowest 5% of taps, most of them from Singapore.

### What limits the hosted hub

#### Synced writes cap the rate

In the first run the viewers pressed 15 taps a second, and payments reached the streamers' nodes at about 8 a second. The rest queued. Within a minute a tap was taking over 20 seconds to reach its streamer, and once each streamer had as many taps open as the relay allows, the relay refused new ones (538 of 1,808, `too_many_open`) before any money moved. Every tap let through still fired, and was charged exactly once.

![Offered against carried, as deployed](m6/charts/load-wan-throughput.svg)

All three regions were equally slow, so the hold-up was not on the viewers' links. Two of a tap's legs were slow: the payment going to the streamer (p50 21.4 s) and the receipt coming back (p50 12.0 s). Both pass through the hub. Everything else took about what it takes unloaded: the invoice 96 ms, the overlay 95 ms, settling 12 ms.

Two runs then found the cause:

1. **It isn't one channel.** With all 50 viewers on one streamer at 3.2 taps a second, that streamer's channel from the hub kept up, with no queue (p50 on screen 931 ms). In fnn 0.10.1 a channel applies one update at a time and waits for the other side's acknowledgement before the next ([`channel.rs`](https://github.com/nervosnetwork/fiber/blob/v0.10.1/crates/fiber-lib/src/fiber/channel.rs), `apply_retryable_tlc_operations`), but at these rates one channel isn't the limit.
2. **It is the wait for the disk.** The hub's fnn runs with `store_sync_writes: true`: it waits for every write of channel state to reach the disk before it carries on, so that a crash of the host can't lose a state it has already signed. A synced 4 KB write on the hub's Railway volume took 4.4 ms (200 writes with `dd oflag=dsync`; 2.9 ms on a streamer's volume). With that setting off for one run, and nothing else changed, the same hub carried all 15 taps a second, and taps were on screen in 771 ms at the median.

fnn writes a lot for each tap. Each tap is four channel updates at the hub: the payment arriving on the viewer's channel and going out on the streamer's, then the settlement coming back on the streamer's and going out on the viewer's. The database's own log on the hub (RocksDB's `LOG`) shows what that costs on disk. At 6 taps a second, fnn wrote about 60 MB of records every 11 to 25 seconds: roughly 125 records and 650 KB per tap. Most of them rewrite the same keys, since the data compresses about 75 to 1 when it is flushed. The hub's CPU stayed under one of its eight cores in every run (peaks 0.85 vCPU at 15 a second with synced writes, 0.97 without, 0.51 at 6 a second, 0.24 at 2).

![The hub's CPU as deployed](m6/charts/load-wan-hub-cpu.svg)

#### fnn stalls under sustained load

At 6 taps a second, below that cap, the hub kept up for two minutes: on screen in 820 ms at the median and 1.5 s for 95% of taps. Then it stalled three times, for about 8, 10 and 5 seconds. In each stall no payment reached any streamer, from any region. The payments that waited took up to 23 s, which is where that run's p95 of 9.6 s comes from.

![What the hub carried at 6 a second: three stalls in the last minute](m6/charts/load-wan-6-throughput.svg)

The stalls are inside fnn, not on the network or the disk:
- **The node stopped working.** The hub's fnn wrote nothing to its log for 8.1 s from 02:07:09.5 and 10.3 s from 02:07:39.5 (UTC), the first two stalls.
- **The payments still arrived.** Railway's network log for the hub shows them reaching fnn's port during the stall. In 8 seconds of the second stall, 187 KB came in and only 6 KB went out, all small packets that keep the connections open. In 10 normal seconds, 633 KB came in and 607 KB went out.
- **The disk didn't stall.** RocksDB recorded no write stall: its flushes took about 25 ms and its compactions 150 to 275 ms. Synced writes on the same volume never took more than 314 ms, either 10 a second for five minutes or back to back for three minutes (216 a second, 8 KB each).
- **It happened with synced writes off too.** The run with synced writes off had one such stall, of about 4 seconds, at 15 a second.

When the node starts again, the payments that waited reach each streamer's channel together. In fnn 0.10.1 the hub forwards each tap as a trampoline payment, and a payment that finds the channel still waiting for an acknowledgement fails at once (`WaitingTlcAck`, sent back as `TemporaryChannelFailure`). The hub's payment session then retries it, so the queue takes several more seconds to clear. The hub logged 55 of those failures in the 10 seconds after the first stall, against 4 to 26 in a normal 10 seconds.

At 2 taps a second for five minutes there was no stall: the slowest tap in any 30 seconds reached its streamer in 2.4 s. We haven't found what fnn is doing during a stall. The logs and run files above are what we would give the Fiber team.

**What it means.**
- **Enough for streams of Crowdcue's size.** The hub as deployed carries their taps inside the targets: 2 a second for five minutes passed every check, and that is several busy streams of the size Crowdcue starts with.
- **Synced writes stay on.** They keep a crash of the host from losing a channel state the hub has already signed, and turning them off didn't stop the stalls.
- **The ways past it:**
  - more hubs, each carrying fewer streams;
  - a host with faster synced writes, such as a server's local NVMe disk;
  - the cause of the stalls in fnn, once it is found.

### How long a tap takes from each region

From the hub as deployed at 2 taps a second, the steady phase, by where the viewer was. "Round trip" is the measured HTTPS round trip from that region to the streamers' agents in US East, beside the hub.

| Viewers in | Round trip to US East | Press → held at the streamer, p50 / p95 | Press → on screen, p50 / p95 | Press → "Fired" on the page, p50 / p95 |
|---|---|---|---|---|
| US West (California) | 70 ms | 514 / 859 ms | 607 / 953 ms | 841 / 1,302 ms |
| EU West (Amsterdam) | 87 ms | 528 / 727 ms | 619 / 825 ms | 821 / 1,112 ms |
| Southeast Asia (Singapore) | 223 ms | 1,094 / 1,479 ms | 1,190 / 1,575 ms | 1,480 / 2,018 ms |

![Press to on screen from each region, as deployed](m6/charts/load-wan-2-regions.svg)

![Where a tap's time goes from each region, as deployed](m6/charts/load-wan-2-regions-breakdown.svg)

A tap from Amsterdam, at the median:
- 97 ms for the invoice: one round trip to the relay;
- 433 ms for the payment to go from the viewer's node through the hub to the streamer's, about five round trips;
- no wait for a fire slot;
- 94 ms for the overlay to run the effect and answer, one round trip, because the overlay was in Amsterdam and its streamer's node in Virginia;
- 9 ms to settle;
- 183 ms for the receipt to come back to the viewer.

Distance to the hub is most of the cost. Singapore's round trip is two and a half times Amsterdam's, and its taps took about twice as long. A hub nearer each audience would cut it.

The run with synced writes off, at 15 a second, gave nearly the same times: on screen at the median in 648 ms from California, 603 ms from Amsterdam and 1,189 ms from Singapore. So did the 1,129-tap run at 2 a second: 595 ms, 601 ms and 1,149 ms ([chart](m6/charts/load-wan-1k-regions.svg)).

### What the runs caught

Besides the hub's limits, these load runs found four problems, all fixed:

| What happened | Cause | Fix |
|---|---|---|
| 5 of 17 viewers in California failed to open their channel: "feature not found, waiting for peer to send Init message" | fnn lists the hub as a peer as soon as the connection is up, but refuses to open a channel until the hub's Init message has arrived, a few hundred milliseconds later over a long link. Browser wallets run the same code. | The viewer asks again for up to 15 s while that is the answer ([packages/viewer/src/channel.ts](../packages/viewer/src/channel.ts), with a test) |
| The relay's count of failed channel accepts kept climbing ("No channel with temp id") | After accepting a viewer's channel, fnn gives it a new id and it stays in `NegotiatingFunding` for a while, so the relay took it for a new request and tried to accept it again | The relay recognises a channel it already accepted by its state flags ([services/relay/src/hub.ts](../services/relay/src/hub.ts), with a test). In the full run: 48 accepted, 0 failed. |
| The first ramp on the local chain judged each step by the wrong time and went on to 100 a second | The load tool counted a payment as held when the viewer's own node reported it in flight, which is only the first hop | "Held" now means held on the streamer's node, from the agent's own times. The local runs were summed up again from their raw samples (`pnpm --filter @crowdcue/loadgen resummarize`), and the ramp's stop rule now stops at 80. |
| The workers' viewer nodes wouldn't start: "invalid format" for a contract's code hash | The config passes through a YAML 1.2 parser, which reads an unquoted `0x…` as a number | Every hex value in the template is quoted |

Railway's CPU series has samples of exactly 0 every few minutes, even mid-run, while a running hub never drops below 2% of a core. The CPU charts treat those as missing samples and leave them out; the raw series in each run's JSON keeps them.

## One new viewer, through the hosted services (CKB testnet)

`pnpm e2e:hosted` plays a viewer on a phone that has never seen the page: a fresh browser profile with Chromium's stand-in passkey. Everything it talks to is real: the hosted pay page and relay, the hub, S0 (the founder's streamer node, on Railway) with its overlay open in a headless page, and the CKB testnet. One run, on 16 December 2026 ([m6/hosted.json](m6/hosted.json), screenshots in [m6/hosted/](m6/hosted/)):

| Step | Took |
|---|---|
| Open the pay page until the effects show | 2.0 s |
| First tap until it fired, free, with the passkey made in between | 1.8 s (3.9 s from opening the page) |
| Until the treasury-funded wallet was ready, waiting for testnet blocks | 67 s (71 s from opening the page) |
| A paid tap until it fired | 1.7 s, charged 1.05 CKB: the 1 CKB price plus the hub's 5% |
| Withdraw until the money was on chain | 25 s: 148.95 CKB (the 48.95 left plus the 100 CKB deposit) arrived, less a fee of 0.0000054 CKB |

Both pages, the viewer's and the overlay, ran on one laptop, not in the regions the load runs used. So each tap's time includes that laptop's connection twice, to the hub for the payment and to S0 for the overlay's answer, and the wallet's node running in the page. Read these as one person's experience, not as the service's latency; the load runs measure that.

## A new streamer, from the Railway template (CKB testnet)

`pnpm e2e:template` does what a new streamer does on the template's deploy page: it deploys the public [Railway template](https://railway.com/deploy/MxXpWD) into a new Railway project, with the three values from an invite. Then it signs in to the node's studio with the setup code the template generated, and waits: the hosted hub sends every new streamer's wallet a start-up grant of 270 test CKB, then opens its channel. Nobody touches the node in between. Last, it runs `e2e:hosted` against the new node. One run, on 16 December 2026 ([m6/template-grant.json](m6/template-grant.json), [m6/template-grant-hosted.json](m6/template-grant-hosted.json)):

| Step | Took |
|---|---|
| Deploy requested, until Railway's deploy passed its healthcheck: the image pulled from GHCR, fnn and the agent started | 39.6 s |
| … until the node reached the relay | 40.7 s |
| … until the studio signed in with the generated setup code | 42.9 s |
| From the sign-in, until the hub's grant of 270 CKB was in the wallet ([the transaction](https://testnet.explorer.nervos.org/transaction/0x451957d3afafff20537e7e1d766c323f423489ae3229a0dddcee9526b63a5690)) | 19.1 s |
| … until the hub's channel to the node was ready, waiting for testnet blocks | 110 s (154 s from the deploy request) |
| A new viewer on the new node: opening the pay page until the first tap fired, free | 7.0 s |
| The treasury's funding, until the viewer's channel was open | 111 s |
| A paid tap until it fired | 3.8 s, charged 1.05 CKB |
| Withdraw until the money was on chain | 21.4 s: 148.95 CKB arrived, less a fee of 0.0000054 CKB |

Most of the five minutes went to waiting for testnet blocks: the grant's transaction, then the hub's channel, then the viewer's. An earlier run, before the hosted hub sent grants, had the script send the node 300 CKB itself ([m6/template.json](m6/template.json)); its deploy passed the healthcheck in 18.8 s and its channel was ready 146 s after the request. As in the run above, the viewer's pages ran on one laptop.

## A crowd goal on the hosted services (CKB testnet)

`pnpm e2e:hosted-goal` plays a new viewer on the [always-on stage](../tools/stage/README.md): a phone with a passkey, a wallet funded by the treasury, then pledges to the goals the stage keeps open on the demo node, through the hosted hub. The streamer's side closes each goal early with its OBS dock key. One run, on 17 December 2026 ([m6/hosted-goal.json](m6/hosted-goal.json), screenshots in [m6/hosted-goal/](m6/hosted-goal/)):

| Step | Took | Result |
|---|---|---|
| Pledge the goal's whole target, until held in the viewer's own channel | 0.6 s | 2 CKB, plus 0.1 CKB held for the hub's 5% |
| The goal closed, until the pledge was charged | 0.9 s | Reached: Boss mode fired on the stage, then the wallet paid 2.1 CKB, to the shannon |
| A pledge to the next goal, closed short of its target | | Missed: the 0.5 CKB was released, and the balance came back to the shannon |
| The page checked each goal's record | | Signed by the streamer's node, counted by the hub, and the viewer's pledge in it |
| Withdraw | | 147.9 CKB back at the treasury: the channel's 47.9 and the 100 CKB deposit, less a fee of 0.0000054 CKB |

The first run of this script failed one of its 14 checks ([m6/hosted-goal-first.json](m6/hosted-goal-first.json)), and showed a real gap. It closed the second goal moments after the page said "held", before the pledge was committed on the hub's channel to the streamer. Neither the streamer's record nor the hub's count held it, so it was released, correctly, and nobody was charged. But the agent cancelled its invoice without telling the relay why, so the page could only say "the streamer's side released the pledge". The agent now tells the relay that such a pledge came too late to count (in the code and its tests; the demo node gets it with the next streamer image), and the script waits until the streamer's node counts a pledge before closing the goal.

## The README, from a fresh checkout (local chain)

`pnpm e2e:fresh` packs the files a clone would have into a bare `node:22-bookworm` container: Debian 12 with Node and nothing else. There a new user runs the README's commands exactly as written. A script then plays the person at `pnpm demo` in a browser with a stand-in passkey, and the unit tests and the typecheck run last. One run, on 16 December 2026, in Docker on an Apple M5 laptop (arm64, 10 cores, 7.7 GB given to Docker) ([m6/fresh.json](m6/fresh.json), [m6/fresh-demo.json](m6/fresh-demo.json)):

| Step | Took |
|---|---|
| `corepack enable`, which gives the pinned pnpm 11.1.2 | 4 s |
| `pnpm install` | 39 s |
| `pnpm build` | 4 s |
| `pnpm devnet:setup`: ckb and fnn downloaded | 50 s |
| `pnpm devnet:b:init`: the local chain built and started | 15 s |
| Chromium and its system libraries installed | 3 min 41 s |
| The demo: started until its links printed | 12.7 s |
| … opening the viewer's page until the first tap fired, free | 2.4 s |
| … opening the page until the wallet's channel was funded | 12.0 s |
| … a paid tap until it fired | 0.24 s |
| `pnpm test`: 850 unit tests in 15 packages | 31 s |
| `pnpm typecheck` | 8 s |

All 9 steps passed in 6.7 minutes, more than half of it the browser download. In the demo, `fail` made the stand-in VTube Studio refuse a hotkey, and that tap ended "not charged" without using up one of the five free taps.

## On one machine (local chain)

The same profile on a local CKB chain, with every node, the relay and the five agents on one Apple M5 (10 cores, 16 GB). Latency here is loopback: it shows what Crowdcue's own logic and fnn cost, with no network in the way. File: [m6/load-devnet.json](m6/load-devnet.json).

| Phase | Taps | Fired | Refused by a limit | Press → held at the streamer, p50 / p95 | Press → on screen, p50 / p95 | Press → "Fired" on the page, p50 / p95 |
|---|---|---|---|---|---|---|
| Warmup (1 tap each, at once) | 50 | 50 | 0 | 459 / 697 ms | 626 / 1,642 ms | 731 / 1,696 ms |
| Steady (15 a second, 120 s) | 1,758 | 1,758 | 0 | 14 / 39 ms | 24 / 334 ms | 57 / 369 ms |
| 1 tap each, at once | 50 | 50 | 0 | 172 / 496 ms | 494 / 1,590 ms | 564 / 1,633 ms |
| 3 taps each, at once | 150 | 85 | 65 | 494 / 525 ms | 1,364 / 3,261 ms | 1,438 / 3,392 ms |

All ten checks passed: every tap ended fired or not charged; 1,758 of 1,758 steady taps fired; each viewer was charged exactly for its fired taps; VTube Studio ran exactly one hotkey per fired hotkey tap.

![Press to “Fired” on the local chain](m6/charts/load-devnet-latency.svg)

In the three-taps burst, 30 taps arrive for each streamer at once, and a streamer takes a burst of 16. The relay refused the excess (`busy`) before any invoice was handed out, so no money moved for them. The taps it let through waited their turn for VTube Studio: that wait (the "Waiting to fire" part, p50 901 ms) is most of their time.

![Where a steady tap's time goes, local chain](m6/charts/load-devnet-breakdown.svg)

## Where one hub tops out (local chain)

The ramp raises the per-streamer limits (the relay 25 taps a second, the agent 12 fires a second, which is VTube Studio's own pace of one hotkey every 5 frames at 60 fps), gives each streamer eight hotkeys, and offers 10, 20, 40, 60, 80, then 100 taps a second across the hub, 20 seconds each. File: [m6/load-devnet-ramp.json](m6/load-devnet-ramp.json).

| Offered | Held at the streamer | Fired | Press → held, p50 / p95 | Press → on screen, p50 / p95 | Not let through or not fired |
|---|---|---|---|---|---|
| 10 a second | 11.2/s | 11.2/s | 16 / 37 ms | 21 / 119 ms | 0 |
| 20 a second | 20.6/s | 20.6/s | 22 / 55 ms | 27 / 130 ms | 0 |
| 40 a second | 39.7/s | 39.7/s | 41 / 98 ms | 55 / 274 ms | 0 |
| 60 a second | 55.7/s | 55.7/s | 121 / 267 ms | 224 / 1,178 ms | 0 |
| 80 a second | 55.8/s | 48.7/s | 1,411 / 3,424 ms | 2,229 / 4,038 ms | 225 refused (`too_many_open`), 175 released by VTube Studio (queue full, cooldown) |
| 100 a second | 48.8/s | 41.6/s | 2,535 / 6,461 ms | 3,077 / 6,757 ms | 517 refused, 197 released |

![The ramp: latency as the rate goes up](m6/charts/load-devnet-ramp-latency.svg)

![The ramp: what the hub carried, and what fired](m6/charts/load-devnet-ramp-fired.svg)

**The knee is between 60 and 80 taps a second.** Payments held at the streamers' nodes level off near 56 a second, and past that, latency climbs from a quarter of a second to several seconds. The run's stop rule (stop once fewer than 90% of a step's taps are held, or their p95 press → held passes 2 s) stops at 80.

That ceiling belongs to this machine as much as to fnn: 56 Fiber nodes, the relay and five agents shared its 10 cores, and the hub's fnn alone used up to 5.5 of them. For comparison, an earlier measurement on fnn 0.9.0 put one peer's plateau near 36 payments a second. VTube Studio's own pace caps fired effects at 12 a second per streamer, 60 across five, so on a real stream the model, not Fiber, is the first limit.

![The hub's CPU during the ramp](m6/charts/load-devnet-ramp-hub-cpu.svg)

## How a run works

**The profile.** Every limit a deployment has stays on: per viewer, per streamer, the agent's fire rate, VTube Studio's queue. Only the relay's per-address limits are raised, because the scripted viewers share their host's address.

**The effects.** Three VTube Studio hotkeys (0.10, 0.15 and 0.20 CKB) and an on-screen alert (0.05 CKB), with no cooldowns, on every streamer. Viewer *g* taps streamer *g* mod 5, so each streamer has 10 viewers.

**The phases.**

| Phase | What happens |
|---|---|
| Warmup | Each viewer taps once, all at the same moment |
| Steady | Taps at random (Poisson) times for 120 s, at 75% of what a streamer takes by default (4 a second): 3 a second per streamer, 15 across the hub. Two WAN runs set the rate instead: 2 a second for 300 s, and 6 a second for 180 s. |
| 1 tap each | Every viewer taps once, at the same moment: 10 per streamer, inside its burst of 16 |
| 3 taps each | Every viewer taps three times, at the same moment: 30 per streamer, more than its burst |

**What is timed.** Each tap's viewer side, on the viewer's clock: pressed; the invoice checked and the payment sent; the viewer's own node reporting it in flight; the page showing how it ended. Each tap's streamer side, from the streamer's agent: the payment held on the streamer's node; sent to the overlay; the overlay's confirmation; settled or released. The headline measures:
- **press → held:** the money is held on the streamer's node. This is what the hub and the channels carry.
- **press → on screen:** the overlay confirmed the effect ran. The plan's targets are on this one: p50 at most 800 ms, p95 at most 2 s.
- **press → "Fired":** the viewer's page shows the receipt, after the preimage has come back through the hub.

**Checks** a run must pass: every tap ended fired or not charged, none left held; no tap refused by a limit had an invoice; at least 99% of the steady taps let through fired; the press → on screen targets, at steady load; every tap of the one-tap burst fired; in the three-tap burst, every tap was fired or refused before any money moved; each viewer was charged exactly for its fired taps; VTube Studio ran exactly one hotkey per fired hotkey tap; every channel the hub opened was still open at the end; no agent logged an anomaly.

## Run it yourself

```sh
pnpm load              # local chain: 50 viewer nodes, 5 streamers, one hub
pnpm load:ramp         # the ramp
pnpm load:wan          # across regions, through the hosted hub (infra/loadgen/README.md)
pnpm load:wan --name load-wan-2 --steady-rate 2 --steady-s 300   # a set rate, taps a second across the hub
pnpm load:wan --name load-wan-1k --steady-rate 2 --steady-s 570 --funders <keys.json>   # 1,000+ steady taps, the viewers funded from a wallet of their own
pnpm charts
```

The local runs need the local chain running (`pnpm devnet:b:init`) and `pnpm build` done.
