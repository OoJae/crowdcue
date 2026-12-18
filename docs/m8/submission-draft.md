# Crowdcue: CKBoost submission (draft)

The answers below follow the deliverables in the hackathon announcement. Every number links to the run that produced it.

## Project summary

Crowdcue lets a live stream's viewers pay per tap for effects on stream: the streamer's avatar waves, a hat drops, boss mode turns on. **A viewer is charged only if the effect actually fired.** Each tap is a hold invoice issued by the streamer's own Fiber node. The viewer's wallet runs Fiber in the browser and locks the payment on its way through the hub. The streamer's node releases it to itself only after the OBS overlay confirms the effect ran. If VTube Studio refuses it, or the overlay is off air, the payment is cancelled and the viewer's page says "Didn't fire, not charged".

The same mechanism runs crowd goals ("Hat rain: 3 CKB in 2 minutes"). Pledges stay locked in each viewer's own channel. A reached goal charges them all; a missed one releases them all, and nobody pays.

## Target audience, market research, product-market fit and user acquisition

**Who it is for.**
- **First:** small and mid-sized VTubers (5 to 100 viewers) who run effects on stream with VTube Studio and OBS.
- **Next:** indie variety streamers who already sell effects.
- **The viewers:** their regulars, who want to make things happen on stream and push goals together.

**What they use now, and what it costs them.**
- **Twitch Bits:** viewers pay $1.40 per 100 Bits. The streamer gets $1.00 when Bits are cheered, and $0.80 inside extensions. Bits work only on Twitch.
- **Tips:** a Streamlabs chargeback costs the tip plus $15.
- **Cash-out minimums:** Sound Alerts pays streamers only once they have $100.
- **Goals:** Twitch's Piñatas are all-pay, so when a goal falls short, everyone's money is gone anyway.
- **Crowd Control** is the closest product: about 70,000 users and 10 million effects (self-reported). It has refundable coin pools, but they are a custodial coin balance.

**What is different here.**
- **Pledges:** a pledge is held in the viewer's own channel, and a missed goal returns it as money, not as coins.
- **No middle balance:** every tap settles to the streamer's own node, with no cash-out minimum and no chargebacks.
- **Charged only if fired:** a viewer pays only for effects that actually fired.
- **One wallet:** a single viewer wallet pays any Crowdcue streamer.

**Market size** (bottom-up, as estimates):

| Level | Basis | A year |
|---|---|---|
| First market | fewer than 6,000 active livestreaming VTubers (Streams Charts, Q1 2025) × 10% × $30 a month | about $216K through Crowdcue, about $11K in hub fees |
| Wider market | Crowd Control's 70,000 users as a proxy × $30 a month | about $25M through Crowdcue, about $1.26M in hub fees |
| Reachable in 2–3 years, once a stablecoin runs on Fiber mainnet | 1,500 streamers × $30 a month × 5% | about $27K in hub fees |

That is a small business on its own. The case rests on the mechanism: charged only if it fired, and refundable goals held in the viewer's own channel. On Lightning, Zap goals and Zap Alerts goals keep the money when they miss, and we found no Fiber entry for live streams. Refundable pools could be built on Lightning with hold invoices too. The case also rests on what the mechanism opens up: a game-developer SDK (Game Link is built), and charity matching.

**Product-market fit, honestly.**
- **No pilot yet.** As of 17 December no streamer outside the team has run a stream with Crowdcue, so there is no retention data.
- **The founder is streamer #0.** They stream as a VTuber on Twitch, YouTube and Kick.
- **The measurement is built.** The relay keeps a pseudonymous record of streams, visits, taps and goals. `pnpm pilot:report` counts it against fixed targets ([example](../m7/example-dollars-e2e.md)):
  - 6 streamers with two sessions each;
  - 60 viewers who open the page, 40 who tap, and 25 who fund a channel and make 3 or more paid taps;
  - 30% of first-session paying viewers coming back;
  - goals hit 30–70% of the time, with none stuck.
- **Free taps don't count toward fit:** they are left out of the return rate, because they spend the operator's money.

**User acquisition.**
- **Recruiting streamers:** from warm contacts in the VTube Studio and Streamer.bot Discords, plus back-to-back Twitch raids for a "Crowdcue night".
- **Viewers find it on stream:** the overlay shows the pay page's QR code, and the chat bot answers `!cue` on Twitch, YouTube and Kick.
- **The first taps are free,** so a viewer's first experience costs them nothing, and their wallet is funded while they tap.
- **One wallet pays every streamer,** so each new streamer brings viewers who can tap for the next one.
- **Cost to bring on a streamer:**
  - a start-up grant of about 270 CKB for their node to accept the hub's channel;
  - the hub's side of each channel;
  - the free taps;
  - about 30 to 45 minutes of the founder's help.

## Team

OoJae: solo founder. Builds Crowdcue and streams as a VTuber on Twitch, YouTube and Kick.

## Hosted product interface

- **The stage**, a stand-in streamer that is always live: https://crowdcue-stage.up.railway.app. Scan the code, tap, and watch the effect fire. A button makes the next effect fail, so you see "not charged". A refundable crowd goal is always open.
- **Status**, the hosted hub's own node read live: https://crowdcue.up.railway.app/status.
- **The demo video**, 2 min 27 s, narrated: https://youtu.be/DcVB0SRkyQk. A 70 s silent cut with captions is also on the stage: https://crowdcue-stage.up.railway.app/demo.
- **A proof page for every goal** that anyone can open, without a wallet: https://crowdcue.up.railway.app/s/demo/goal/gmxri5x80. It checks the streamer node's signed record against the hub's signed count, in the browser.
- **Real CKB on mainnet**, 17 Dec: my own streamer node, paid from my own iPhone under the real-money caps. A tap fired and charged, a message I skipped and wasn't charged for, a goal reached and charged (https://crowdcue-mainnet.up.railway.app/s/oojae/goal/gmxs1c1sj), a goal missed and released (https://crowdcue-mainnet.up.railway.app/s/oojae/goal/gmxs1104g). Records and explorer links: [mainnet-proof.md](mainnet-proof.md).
- **A five-minute guide** for judges: [judges.md](../judges.md). `pnpm verify` checks every number in it against the records in `docs/`.

The stage and its hub run on CKB testnet with test CKB; the mainnet hub runs with real CKB under caps. A new streamer can deploy their own node from the Railway template (https://railway.com/deploy/MxXpWD) or the public image `ghcr.io/oojae/crowdcue-streamer`.

## Video demonstration

https://youtu.be/DcVB0SRkyQk: 2 min 27 s, narrated, recorded on 18 Dec on the hosted testnet hub and stage with a new phone browser. It shows a tap that didn't fire and wasn't charged, a tap that fired and was paid, how the hold works hop by hop, the viewer's channel opening on chain, a goal reached and one missed with its proof page, a withdrawal, the Railway template and the studio (from a local test run), the 17 Dec mainnet run and the measured numbers.

A 70 s silent cut with captions, from 17 Dec, is also at https://crowdcue-stage.up.railway.app/demo.

## Technical breakdown, and how it uses Fiber

**The parts.**
- **The pay page** (`apps/pay`): the viewer's wallet, fiber-js running in the browser, with keys derived from a passkey (WebAuthn PRF).
- **The relay** (`services/relay`), beside the hub's fnn node: hands each viewer one invoice per tap, accepts viewers' channels, counts each goal's pledges, and funds new viewers' channels from the treasury.
- **The cue agent** (`services/agent`), beside the streamer's fnn node: issues the hold invoices, holds each payment until the overlay answers, runs goals, and signs their records.
- **The OBS overlay** (`apps/overlay`): triggers VTube Studio and OBS, and confirms each effect.
- **The watchtower proxy** (`services/watch-proxy`): recovers viewers' balances after a force-close.

**Fiber features it depends on.**
- **Hold invoices:** one per tap and one per pledge. They are settled after the overlay confirms, and cancelled otherwise.
- **A browser node:** fiber-js 0.10.1. Both keys are passed in, so the wallet is the same on every device.
- **External funding:** the treasury signs only its own inputs to the viewer's channel-funding transaction, and the channel closes to the viewer's own lock.
- **Private one-way channels** from the hub to each streamer, with the 5% fee fixed when the channel opens. Payments go through the hub as a trampoline node, not hop hints, because one failed hop-hinted tap locked a viewer out for hours (spike 9b).
- **A standalone watchtower:** a force-closed viewer balance is swept back to the viewer's address.
- **UDT channels:** effects priced in test-USD, an xUDT the project mints, run end to end on a local chain.

**How it is checked.**

| What | Result |
|---|---|
| Unit tests | 1,056 |
| End-to-end runs | effects, onboarding, goals, the studio, chat bots, the container image, dollars, devices: [README](../../README.md#tests) |
| Failure drills | seven, in [m4](../m4/): a hidden page, the agent killed with money held, a hub restart, a cut link, a wiped browser, the watchtower down, an overload |
| Load | 50 viewer nodes in three regions through the hosted hub. At 2 taps a second for nine and a half minutes (1,129 taps), a tap was on screen in 666 ms at the median and within 1.33 s for 95% of taps ([benchmarks](../benchmarks.md)) |
| Fresh start | the README's commands run as written in a bare Node 22 container ([m6/fresh.json](../m6/fresh.json)) |

Six issues found in fnn 0.10.1 along the way are filed with the Fiber team, nervosnetwork/fiber#1878 to #1883 ([upstream](../upstream/)). The Fiber team opened a fix for #1883 the same day (nervosnetwork/fiber#1884, not merged yet).

## Roadmap and go-to-market

| Phase | Scope | Moves on when |
|---|---|---|
| 0 (now) | Testnet: the core, the pilot, the benchmarks; one capped mainnet stream, mine | The pilot targets above are met |
| 1 | 25 streamers, a second hub, an open effect SDK | Taps on screen within 2 s for 95% at 100+ viewers at once, and 30% of viewers coming back |
| 2 | Capped mainnet CKB streams for other streamers | 30 days without incident, and a legal review |
| 3 | Prices in dollars on mainnet | A stablecoin with liquidity on Fiber mainnet, and an on-ramp |
| 4 | A game-developer SDK, charity matching, platform partners | 500 active streamers |

**What viewers and streamers get next.** This comes from a study of what other live-crowd products do ([research](../research/gap-2026-12-17.md)). Each item settles only what actually happened on stream:
1. **Cue Train:** a hype meter that viewers start and fill with taps that fired.
2. **Gift taps:** taps bought for the chat, each charged only when the person it was given to taps and it fires.
3. **Spotlight:** a tip of any size with a message, charged only if it is shown.
4. **A name from the first tap,** newcomer and regular tags, and a credits roll at the end of the stream.
5. **Free participation:** free taps the streamer pays for, and free cheers.
6. **Paying from Lightning** through Fiber's cross-chain hub, so a viewer needn't hold CKB first. "Not charged" still holds, because the hub chains the hold invoices on the same hash.

**Revenue:** the hub's 5% forwarding fee. Released pledges and refused effects pay nothing. A paid tier for streamers may come later.

**Rules we keep:**
- **Goals:** fixed, visible targets, with no randomness and no reward to backers.
- **Free taps** are never tied to follows or subscriptions.
- **Age:** paying is for adults.
- **Twitch:** Crowdcue isn't a Twitch Extension. A streamer who simulcasts ticks one box, and then only names linked from Twitch show on stream, as Twitch's terms (§11, read 17 Dec 2026) require. Nothing on stream links to the other streams.

## What is live and what is mocked

The full table is in [live-vs-mocked.md](../live-vs-mocked.md).

- **Live:** the Fiber nodes, channels, payments, holds, goal records and failure drills, on CKB testnet or a local CKB chain. None of it is real money.
- **Stand-ins:**
  - VTube Studio and OBS on the stage and in the automated tests (the stand-ins speak their real APIs);
  - the three chat platforms in the automated tests;
  - scripted viewers in the load runs.
- **Test money:**
  - "Dollars" are test-USD, a token the project mints, worth nothing, on a local chain only. Hosted prices are in test CKB.
  - Free taps and funded channels spend the operator's test CKB.
- **Not tried yet:** a real stream with OBS and VTube Studio on Twitch, YouTube and Kick at once; passkeys on real phones; pilot streamers.

## AI allowance claim

Built with Claude Code. [Claim and amount, if applying.]
