# CKBoost answers

The text for each field of the campaign's quests, in the order CKBoost asks for them. The quests are submitted from the founder's own wallet. Read each answer and change anything that isn't how you'd say it: the campaign asks for no unedited AI text.

The repository is public, under the MIT license: https://github.com/OoJae/crowdcue.

---

## Quest 2: Share your project details

### 1. Team update

N/A. I'm building Crowdcue on my own, and I stream as a VTuber, so I'm also its first streamer. The first two people I'd bring on: an engineer who knows Fiber's Rust code, to run the hub and be on call while I'm live; and a Live2D artist, for the items viewers throw on stream.

### 2. Team name

Crowdcue

### 3. Project overview

Crowdcue lets a live stream's viewers pay per tap for effects on stream: the streamer's avatar waves, a hat drops onto its head, boss mode turns on. A viewer is charged only if the effect actually fires.

It's for small streamers, VTubers first, who stream on more than one platform. A viewer scans a QR code on stream (or types !cue in chat), makes a passkey and taps. There's no app to install and no seed phrase. Viewers can also pledge to a crowd goal, such as "Hat rain: 3 CKB in 2 minutes". If the crowd reaches it, the effect fires and every pledge is charged. If not, every pledge is released and nobody pays.

The streamer deploys their own Fiber node from a one-click Railway template. They pick effects and prices in a studio page and add one browser source to OBS. Each payment goes from the viewer's wallet through a hub to the streamer's own node over Fiber. No balance sits in the middle.

### 4. Problem or pain point

Streamers who sell on-stream effects, and their viewers, lose money and trust in three places.

- The cut, and being tied to one platform. On Twitch, 100 Bits cost the viewer $1.40. The streamer gets $1.00 when they're cheered, or $0.80 inside an extension. Bits only exist on Twitch, so a streamer who is also on YouTube and Kick runs three separate systems.
- Chargebacks and minimums. A tip charged back on Streamlabs costs the streamer the tip plus a $15 fee. Sound Alerts pays a streamer only once they have $100.
- Paying for things that didn't happen. Effect tools take the money when the viewer clicks. VTube Studio refuses a hotkey when its queue is full or the effect is still cooling down. If that happens, or the overlay isn't on screen, the viewer has paid anyway, and any refund is done by hand. Twitch's group goals (Piñatas) keep everyone's money even when the goal falls short.

This happens on every stream that sells effects. For a small streamer, each lost or disputed payment is a large share of what the stream earns. Today they pick one platform's currency, accept the cut, and sort out failed effects by hand. I stream as a VTuber on all three platforms, and that's where this started.

### 5. Value proposition

Viewers pay only for effects that actually happen on stream, and only for goals the crowd actually reaches. Streamers get every tap straight to their own wallet, from viewers on any platform, with no cash-out minimum and no chargebacks.

### 6. Target audience

First, small VTubers, from about 5 to 100 viewers at a time. They already run VTube Studio and OBS, often stream on more than one platform, and want their regulars to play with the model. They want income that isn't tied to one platform.

Next, indie variety streamers who already sell effects (games with Crowd Control, sound alerts).

The viewers are those streamers' regulars: people who already cheer and tip, and like making something happen on stream together.

Not for:
- large partnered streamers, who are well served by Bits and sponsorships;
- viewers who want to tip once with a card and never hold a wallet;
- anyone under 18 paying;
- while there's no stablecoin on Fiber mainnet, anyone who needs prices fixed in dollars.

### 7. Market research and size

So far this is desk research plus my own streaming. I haven't interviewed other streamers yet: the pilot is the next step.

What I looked at:
- Streams Charts: fewer than 6,000 active livestreaming VTubers (Q1 2025).
- Crowd Control's own figures: about 70,000 users and 10 million effects (self-reported).
- Twitch's Bits prices, Streamlabs' chargeback fee and Sound Alerts' payout terms.
- What exists on Lightning: Zap goals, Zap Alerts, zap.stream and the LNbits stream tools.
- The public repositories of this hackathon. I found no other Fiber project for live streams.

Estimates. Each assumes $30 a month through Crowdcue per active streamer, and the hub's 5% fee:
- TAM: streamers who sell effects or interaction, with Crowd Control's 70,000 users as a proxy. About $25M a year in payments, $1.26M in fees.
- SAM: active livestreaming VTubers, under 6,000. If 10% use it: about $216K a year in payments, $11K in fees.
- SOM, two to three years out, once a stablecoin runs on Fiber mainnet: 1,500 streamers. About $540K a year in payments, $27K in fees.

On its own that's a small business. The case rests on the mechanism:
- charged only if it fired;
- refundable goals held in the viewer's own channel.

It also rests on what the mechanism opens up:
- a game-developer SDK (a first version, Game Link, is built);
- charity matching.

The research notes are in docs/research in the repository.

### 8. Competition and differentiation

What viewers and streamers use today:
- Twitch Bits and Power-ups: Twitch only. Between what the viewer pays and what the streamer gets, 29% (cheers) to 43% (extensions) goes to Twitch and fees. Goals are all-pay.
- Crowd Control: the closest product. It sells paid game effects and has refundable coin pools, but the money sits in a custodial coin balance, and it's built around games.
- Tips with alerts (Streamlabs, StreamElements, Sound Alerts): card payments, with chargebacks and payout minimums.
- Lightning tools (Zap Alerts, zap.stream, LNbits): fast and cheap. But a goal keeps the money when it misses, and nothing checks that an effect fired before charging.

What's different:
- Each tap is a hold invoice from the streamer's own node. It is settled only after the overlay confirms the effect ran.
- A pledge stays locked in the viewer's own channel. If the goal misses, it comes back as money, not coins.
- One wallet pays any Crowdcue streamer, on any platform.

Why now:
- Fiber 0.10 has what this needs: hold invoices, a node that runs in the browser, and channels funded by someone else's transaction.
- Passkeys can now derive keys (WebAuthn PRF) in the main browsers, so a wallet needs no seed phrase.
- Streaming to Twitch, YouTube and Kick at once is allowed and common.

What's hard to copy: the mechanism alone isn't; hold invoices exist on Lightning too. The harder part is the rest:
- the work that makes it safe with real viewers: seven failure drills, timeouts set to fnn's limits, the watchtower that returns a force-closed balance;
- the streamer side: the template node, the studio, chat bots on three platforms, VTube Studio and OBS;
- the network: one viewer wallet pays every Crowdcue streamer, so each streamer brings viewers who can tap for the next.

### 9. Product-market fit

Today this rests on assumptions, not data: no streamer outside the project has used it yet.

Why I think streamers and viewers will use it:
- Streamers already sell effects (Crowd Control's numbers, Bits), and viewers already pay to interact.
- Crowdcue removes the parts people resent: the cut, chargebacks, and paying for something that didn't happen.
- A viewer's first taps are free, so trying it costs them nothing.

How I'll tell whether it becomes a habit and not a novelty: the hub keeps a pseudonymous record of streams, visits, taps and goals, and a report counts it against fixed targets for the pilot:
- 6 streamers with two streams each;
- 60 viewers who open the page, 40 who tap, and 25 who fund a channel and make 3 or more paid taps;
- 30% of first-stream paying viewers coming back for a later stream without being asked;
- goals reached 30–70% of the time, and none stuck.

Free taps don't count towards the return rate, because they spend my money, not the viewer's. I'll also run refundable and all-pay goals side by side, to see which one streamers keep using.

### 10. Validation and traction

No streamer or viewer outside the project has used Crowdcue yet, so there is no traction to report. What has been tested is the product, on CKB testnet with test money:

- Hosted. The hub, a watchtower, a demo streamer node and an always-on stage run on Railway. Anyone can open the stage, make a passkey, tap, and see "Fired" or "Didn't fire, not charged". On 18 December a new viewer's run through the stage, on its short address, passed 11 of 11 again.
- A new streamer. A node deployed from the Railway template, the way a new streamer gets one, was given its start-up grant and its hub channel, and a new viewer's taps on it fired and were paid. Checked on 16 December with image 0.1.0, and again on 17 December with image 0.1.1 (that run's viewer step was repeated after my own network dropped, and passed 11 of 11). The template now deploys image 0.1.3, which the demo and mainnet streamer nodes also run.
- Load. 50 viewer nodes in three regions (California, Amsterdam, Singapore) paid five streamer nodes through the hosted hub. On 17 December, at 2 taps a second for nine and a half minutes, 1,129 taps all fired. A tap was on screen in 666 ms at the median and within 1.33 s for 95% of taps (an earlier five-minute run: 695 ms and 1.4 s).
- Money. Across 16,257 load-test taps in eight runs, every tap was either fired and charged once, or not charged. No effect was charged without firing.
- Failure drills. Seven failures caused on purpose: a hidden page, the streamer's agent killed with money held, a hub restart, a cut link, a wiped browser, the watchtower down, an overload. In each one, nothing was charged that didn't fire, and nothing was left held.
- Tests. 1,056 unit tests, and end-to-end runs for every flow, including the pay page in a real browser with a passkey. The browser run now passes 113 of 113 checks and the onboarding run 51 of 51 on a local chain (records in docs/m1 and docs/m2). Both also passed on the public CKB testnet on 17 December.

### 11. User experience, onboarding and go-to-market

Viewers:
1. The overlay shows a QR code and a short link, and the chat bot answers !cue on Twitch, YouTube and Kick.
2. The first tap makes a passkey. There's no sign-up, no seed phrase and no app.
3. The first few taps are free. Meanwhile the operator's treasury opens the viewer's channel in the background, which takes about two minutes on testnet.
4. After that, the viewer sets a spending limit once and taps. Each tap shows "Fired" with a receipt, or "Didn't fire, not charged".
5. Withdraw closes the channel back to their own address.

Streamers:
1. Deploy their own node from the Railway template, which takes one click. Nothing is installed on the streaming PC.
2. Sign in to the studio with a passkey.
3. Pick effects and prices.
4. Paste one browser source into OBS and click Allow in VTube Studio.

The studio checks each step, has a Fire test button, and a stream-safe view that hides tokens.

Reaching users:
- Start with my own streams.
- Then 5–6 pilot streamers, from people I know in the VTube Studio and Streamer.bot communities.
- A "Crowdcue night" of back-to-back raids on Twitch.
- A community stream for Nervos.
- Every stream shows the QR code, so each stream advertises it.
- One wallet works for every Crowdcue streamer, so a viewer who taps for one streamer can tap for the next with nothing new to set up.

### 12. Revenue model and sustainability

The hub keeps a 5% forwarding fee on each tap that fires and each goal that's reached. Refused effects and released pledges pay nothing. The fee is fixed when the hub opens its channel to the streamer, so it can't change in the middle of a stream. A paid tier for streamers could come later (custom effects, more integrations); its price is an untested guess.

What each new streamer costs me:
- a start-up grant of about 270 CKB, so their node can accept the hub's channel;
- the hub's side of channels: 100 CKB per viewer channel, which comes back when the channel closes;
- the free taps;
- 30 to 45 minutes of my help.

The streamer pays for their own node's hosting.

At $30 a month per streamer, the fee is $1.50 a month, so this only works at volume. It also needs real money: today it runs on testnet, plus one capped mainnet stream that I have paid with real CKB myself. Real revenue needs a stablecoin on Fiber mainnet and a way for viewers to buy it. There's no token and no token incentive.

### 13. Fiber use and system design

Why Fiber: many small payments a minute, from many viewers to one streamer, each of which should go through only if something happens on screen. A card can't do a 10-cent conditional payment, and an on-chain transaction is too slow and too costly per tap. A hold invoice gives "charged only if it fired" directly, and the money settles to the streamer's own node.

One tap:
1. The viewer's wallet is a Fiber node running in the browser (fiber-js 0.10.1). Its keys come from their passkey.
2. The hub's relay hands the viewer a hold invoice that the streamer's node issued for that effect.
3. The wallet checks who the invoice pays, then pays it with the hub as a trampoline node, so the hub picks its own channel to the streamer. The payment is locked at every hop.
4. The streamer's node sees the payment held and tells the OBS overlay to fire. The overlay runs the effect in VTube Studio or OBS and confirms.
5. Only then does the streamer's node settle the invoice. If the effect fails, isn't confirmed within 10 seconds, or the overlay is off air, the node cancels it, the payment unwinds, and the viewer's page says "Didn't fire, not charged".

Goals: each pledge is a hold invoice kept open until the goal ends. If the goal is reached, the streamer's node settles all of them; if not, it cancels all of them. The node signs the outcome, the hub signs its own count of the pledges, and every viewer's page checks both.

Channels:
- Viewer to hub: two-way and private. The operator's treasury funds it using Fiber's external funding: it signs only its own inputs, and the channel closes to the viewer's own address.
- Hub to streamer: private and one-way, with the 5% fee fixed when it opens.
- A watchtower settles a viewer's side if their channel is ever force-closed while they're away, and a sweep returns it to their address.

The full design is in docs/design.md in the repository, and a five-minute guide in docs/judges.md.

### 14. Technical implementation and roadmap

Stack:
- A TypeScript monorepo on Node 22.
- Three fnn 0.10.1 nodes (hub, streamer, watchtower), plus fiber-js 0.10.1 in the browser.
- CCC (@ckb-ccc/core) for CKB transactions, channel funding and minting a test token.
- Preact for the pay page, overlay and studio.
- Docker: the streamer's image is ghcr.io/oojae/crowdcue-streamer. Hosting on Railway.
- Tests with vitest and Playwright.

Works now, on testnet:
- the pay page (passkey wallet, free taps, funded channel, spending limit, receipts, withdraw);
- taps charged only if they fired;
- refundable and all-pay goals, and paid votes;
- the OBS overlay with VTube Studio and OBS effects;
- the studio (effect editor, Fire test, End stream, cash-out);
- the streamer's node from a Railway template;
- the watchtower return;
- chat bots for Twitch, YouTube and Kick;
- a Streamer.bot bridge;
- a capped real-money mode.

Mocked or not tried yet:
- VTube Studio and OBS on the stage and in the automated tests are stand-ins that speak their real APIs.
- The chat bots are tested against stand-ins of the three platforms' APIs.
- Prices in dollars use a test token the project mints, on a local chain only. Hosted prices are in test CKB.
- Not tried yet: a real stream with OBS and VTube Studio, passkeys on phones other than my own iPhone, and pilot streamers.

Next:
1. The pilot, and a real stream on all three platforms.
2. Phones.
3. A second hub, and an open SDK for effects.
4. Capped mainnet CKB streams for other streamers (mine runs now).
5. Prices in dollars once a stablecoin runs on Fiber mainnet.
6. For viewers, in order: a hype meter they fill together (Cue Train), gift taps for the chat, tips with a message, a credits roll, and paying from Lightning through Fiber's cross-chain hub. Each settles only what happened on stream.

Along the way I found behaviour in fnn 0.10.1 worth reporting, and filed six issues with the Fiber team (nervosnetwork/fiber#1878 to #1883). The Fiber team opened a fix for #1883 the same day (nervosnetwork/fiber#1884, not merged yet).

### 15. Security, regulation and key risks

Money and keys:
- In normal operation nobody holds a viewer's money but the viewer: it sits in a channel that closes to their own address.
- The exception is a force-close while the viewer is away. Then the operator's watchtower settles their side and sends it back to their address. Between those two transactions the operator holds it. This is disclosed, and on mainnet each channel holds at most 300 CKB (about 37¢ at 17 Dec's price).
- If a browser's storage is wiped, the passkey gives the same keys back, and the watchtower returns the channel's balance. Idle channels are closed before Safari's 7-day storage deletion.
- The hub can delay or refuse payments, but it can't take them. Only the streamer's node can settle a tap.
- One hub is a single point of failure. A second hub is on the roadmap, and its measured capacity is published.

Regulation:
- Testnet, plus one capped mainnet stream: mine, which I have paid myself.
- Mainnet makes no promise of stable value: prices are in CKB, and the dollars shown are approximate.
- The capped real-money mode limits each channel, each price, each viewer's day and each streamer's day. It is adults only, and has no free taps.
- Not offered in Indonesia. In Nigeria, only through a licensed partner. The Philippines stays on testnet.
- Goals are designed so they aren't gambling: fixed targets shown up front, no randomness, and no reward to backers.

Platforms:
- Crowdcue isn't a Twitch Extension.
- Twitch's terms on simulcasting (§11): ticking one box in the studio shows only Twitch-linked names on stream.
- Streams that are paid to use it carry branded-content disclosures.

Where I need expert advice before opening mainnet to other streamers:
- whether running the hub, which earns a forwarding fee, needs a money-transmission or VASP licence, and where;
- the watchtower's temporary hold on force-closed balances;
- consumer refund rules;
- streamers' tax.

---

## Quest 3: Project submission

### 1. Project pitch

Crowdcue lets live-stream viewers pay per tap for effects on stream, and charges them only if the effect actually fired: each tap is a Fiber hold invoice from the streamer's own node, settled only after OBS confirms. It's for small VTubers and streamers on several platforms, who get every tap straight to their own node with no chargebacks or minimums. Their viewers get refundable crowd goals and nothing to install.

### 2. Demo video

https://youtu.be/DcVB0SRkyQk

2 minutes 27 seconds, narrated. Recorded on 18 Dec on the hosted testnet hub and stage, with a phone browser that had never seen Crowdcue. It shows:
- a tap that didn't fire and cost nothing, then one that fired and was paid;
- how a hold invoice is locked at each hop and settled only after the overlay confirms;
- the stage, a passkey wallet and the free first taps;
- a failure on purpose: released, not charged;
- the viewer's channel opening on chain, and a paid tap with its price;
- a refundable goal reached, a goal missed, and the goal's public proof page;
- a withdrawal, with the channel closing on chain;
- the streamer's side: the Railway template and the studio;
- the 17 Dec mainnet run, the status page and the measured numbers.

Where Fiber is used: every tap and pledge is a hold invoice from the streamer's node through the hub, the treasury opens the viewer's Fiber channel on chain, and withdrawing closes it.

Mocked: the stage is a stand-in streamer, a cartoon avatar whose VTube Studio and OBS speak their real APIs; its payments are real Fiber payments on testnet. The studio shots come from a local test run, where the chat platforms are stand-ins. The 3D key that shows the hops is an animation from the site. Long waits are compressed. The mainnet phone screens are from my iPhone on 17 Dec.

A 70-second silent cut with captions, from 17 Dec, is also on the stage: https://crowdcue-stage.up.railway.app/demo

### 3. Hosted demo (or interface) and testing instructions

Everything runs on CKB testnet with test money. A phone or a desktop browser is enough.

1. Open the stage: https://crowdcue-stage.up.railway.app. It's a stand-in streamer that is always live: a cartoon avatar wired to a real streamer node as its overlay.
2. Scan its QR code or press its link. The pay page opens. Your first tap makes a passkey.
3. Tap Wave. The first taps are free. The avatar waves on the stage, and your page says "Fired" with a receipt.
4. On the stage, press the button that makes the next effect fail, then tap again. Your page says "Didn't fire, not charged".
5. Within about two minutes the treasury opens your wallet's channel to the hub. After that you pay from your own channel. Withdraw closes it to your address. The treasury funds up to 5 new wallets per network address a day; past that the page says it can't set up more wallets, and the free taps still work.
6. Pledge to the stage's goal ("Boss mode for everyone"). If it's reached, boss mode fires and pledges are charged. If not, they're released.

Status page, read live from the hub's own node, with every load run and failure drill: https://crowdcue.up.railway.app/status

Code: https://github.com/OoJae/crowdcue (public, MIT license). Start with docs/judges.md, then the README, which runs from a fresh checkout.

### 4. What works now and what comes next

Today a viewer can:
- open the stage;
- make a passkey wallet;
- tap effects that are charged only if they fire;
- get a funded channel;
- pledge to a refundable goal;
- withdraw.

All of it runs on CKB testnet. A streamer can:
- deploy their own node from the Railway template;
- set up effects in the studio;
- run them in OBS and VTube Studio;
- connect chat bots on Twitch, YouTube and Kick;
- cash out.

Mocked: the stage's VTube Studio and OBS are stand-ins that speak their real APIs; the chat platforms are stand-ins in the automated tests; prices in dollars use a test token on a local chain. No pilot streamer has used it yet.

Also live on mainnet since 17 Dec: a hub, watchtower and my own streamer node, with real-money caps (300 CKB per channel, 20 CKB per effect, 60 CKB per viewer a day). I paid it from my own iPhone with real CKB: a tap fired and charged, a tap refused and not charged, a goal reached and charged, a goal missed and released. Each goal has a public proof page: https://github.com/OoJae/crowdcue/blob/main/docs/m8/mainnet-proof.md

Next: run the pilot with 5–6 streamers and count it against the targets in Quest 2, stream with it on all three platforms myself, test passkeys on more phones, and open the capped mainnet stream to real viewers.
