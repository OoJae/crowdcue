TITLE: Crowdcue: stream effects you pay for only if they fire, over Fiber

Hi all. I'm OoJae. I stream as a VTuber, and for the Show Me the Use Case hackathon I built Crowdcue: viewers of a live stream pay per tap for effects on stream, and each tap is charged only if the effect actually fired.

**Try it** (CKB testnet, test money, a phone or a desktop browser):
https://stage-production-c713218c.up.railway.app

It's a stand-in streamer that is always live. Scan the code, make a passkey, and tap Wave. Then press the stage's "make the next effect fail" button and tap again: your page says "Didn't fire, not charged". There's also a refundable crowd goal open. If it's reached, boss mode fires and every pledge is charged. If it misses, every pledge is released. Three test wallets of mine pledge part of the way, so your pledge can finish it.

**How it uses Fiber**

- **Each tap is a hold invoice from the streamer's own node.** The viewer pays it through the hub, and the payment stays locked hop by hop. The streamer's node settles it only after the OBS overlay confirms the effect ran in VTube Studio or OBS. If it doesn't, the invoice is cancelled and the payment unwinds.
- **The viewer's wallet is fiber-js running in the page.** Both keys are derived from a passkey (WebAuthn PRF), so there's no seed phrase, and the same passkey gives the same wallet on another device.
- **New viewers' channels are funded with external funding.** The operator's treasury signs only its own inputs, and the channel closes to the viewer's own address. The first few taps are free while that happens.
- **Streamers are reached over private one-way channels from the hub,** with the fee fixed when the channel opens. Payments go through the hub as a trampoline node rather than hop hints: with hop hints, one tap that failed while the streamer was away locked that viewer out for hours.
- **A standalone watchtower returns a viewer's balance** to their address if their channel is force-closed while they're away.
- **Goals are hold invoices kept open until the deadline,** then settled or cancelled together. The streamer's node signs the outcome, the hub signs its own count, and every viewer's page checks both.

**What's real and what isn't**

- **Real:** the Fiber nodes, channels, payments, holds and goal records. The stage runs on CKB testnet with test money.
- **Real CKB, on mainnet:** on 17 Dec I paid my own streamer node from my own iPhone, with capped amounts. A tap fired and was charged, a message I skipped wasn't charged, a goal was reached and charged, and a goal missed and was released. Each goal has a public proof page that checks my node's signed record against the hub's count, for example https://hub-production-4d8ee646.up.railway.app/s/oojae/goal/gmxs1c1sj
- **Stand-ins:** the stage's VTube Studio and OBS speak their real APIs.
- **Not tried yet:** no outside streamer has used it yet, and that's what I'm looking for next.

**Numbers**

- **Load:** 50 viewer nodes in California, Amsterdam and Singapore paid five streamer nodes through the hosted hub. At 2 taps a second for nine and a half minutes (1,129 taps), a tap was on screen in 666 ms at the median and within 1.33 s for 95% of taps.
- **Money:** across 16,257 load-test taps, every tap was either fired and charged once, or not charged.
- **Failure drills:** seven failures caused on purpose (a hub restart, a killed agent with money held, a wiped browser, the watchtower down and others). In each, nothing was charged that didn't fire and nothing stayed held.

The hub's live status page shows its channels and every run: https://hub-production-eded20a3.up.railway.app/status

**For the Fiber team:** I ran into a few things in fnn 0.10.1 and filed them as nervosnetwork/fiber#1878 to #1883:

- https://github.com/nervosnetwork/fiber/issues/1878
- https://github.com/nervosnetwork/fiber/issues/1879
- https://github.com/nervosnetwork/fiber/issues/1880
- https://github.com/nervosnetwork/fiber/issues/1881
- https://github.com/nervosnetwork/fiber/issues/1882
- https://github.com/nervosnetwork/fiber/issues/1883 (fixed the same day in PR #1884)

**If you stream**, especially as a VTuber with VTube Studio, and would try it on a stream, I'd love to hear from you here.
