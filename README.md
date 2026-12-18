# Crowdcue

Viewers of a live stream tap an effect (the streamer's avatar waves, a hat appears) and pay for it over [Fiber](https://github.com/nervosnetwork/fiber), CKB's payment-channel network. The money goes straight to the streamer's own node, and **a viewer is charged only if the effect actually fired on stream**. If VTube Studio refuses it, or the overlay isn't on air, the payment is undone and the page says "Didn't fire, not charged".

Each tap is a hold invoice issued by the streamer's node. The viewer's wallet, a Fiber node running in the browser, locks the payment on its way to the streamer. The streamer's node releases it to itself only after the OBS overlay confirms the effect ran.

```
pay page --HTTP--> relay <--WS-- cue agent <--WS-- overlay --> VTube Studio
 viewer's node     beside the     beside the        an OBS browser
 (in the browser)  hub node       streamer's node   source
        \______ payment: viewer -> hub -> streamer's node ______/
```

**Demo video:** [2 min 27 s, narrated](https://youtu.be/DcVB0SRkyQk). A tap that didn't fire and cost nothing, then one that fired and was paid, on the hosted stage; then the channel, a goal and its proof, a withdrawal, the streamer's side and the mainnet run.

**Judging?** [docs/judges.md](docs/judges.md) has a five-minute path: tap an effect on the always-on stage, see one not charged, pledge to a goal, and where the evidence is.

**Real CKB?** On 17 Dec 2026 I paid my own streamer node on CKB mainnet from my own iPhone, under the real-money caps: a tap fired and charged, a message I skipped and wasn't charged for, a goal reached and charged, a goal missed and released. The records, explorer links and proof pages are in [docs/m8/mainnet-proof.md](docs/m8/mainnet-proof.md).

**Checking our numbers?** `pnpm verify` checks every figure quoted in this README and the judges' guide against the records in [docs/](docs/), then runs all 1,056 unit tests. `pnpm verify --live` also checks the hosted hub, the stage, the newest goal's signed record, and the mainnet goals' records. For AI tools, the hub serves a plain-text guide with the live links and the read-only API at [/llms.txt](https://crowdcue.up.railway.app/llms.txt).

## What works today

The effects loop (milestone 1), a new viewer's onboarding (milestone 2), crowd goals (milestone 3), the failure handling (milestone 4) and the streamer's side (milestone 5) run end to end, with real Fiber nodes and real payments (test money only: [what is live and what is mocked](docs/live-vs-mocked.md)). Milestone 6, the evidence, is under way: the operator's side hosted on CKB testnet, a load run with 50 viewer nodes in three regions, the [benchmarks](docs/benchmarks.md) and [trust model](docs/trust-model.md), and a [public status page](https://crowdcue.up.railway.app/status). The status page reads the hosted hub's own node each time it refreshes, and lists every load run and failure drill with its raw record.

**The effects loop**, on a local chain and on the public CKB testnet:
- a pay page with a wallet in the browser: open a channel to the hub, tap effects, see receipts, withdraw. Its details sheet shows the viewer's channel and the transaction that opened it (linked in the explorer), how long a payment can stay locked, and who holds the money, in the trust model's own words;
- the relay, which hands each viewer one invoice per tap, and the cue agent, which holds the money until the overlay answers;
- the OBS overlay, which triggers VTube Studio hotkeys and shows an alert;
- "not charged" for every way an effect can fail: VTube Studio's queue is full, a hotkey is on cooldown, no model is loaded, the overlay is off air or gone, the agent crashed while money was held. An overlay left in a background browser tab can't play effects (browsers stop animating hidden pages), so taps pause until its page is shown again, and the studio says why;
- the guarantees on the page itself: the terms say the streamer gets the whole price and the hub adds 5% on top. "Your taps" adds up what fired and what stayed in the wallet, and each refused tap says how soon its hold was released. Prices also show in approximate dollars, at a CKB price the hub operator sets and dates (`CROWDCUE_CKB_USD`, `CROWDCUE_CKB_USD_AT`). The charge is always exact CKB.

**Onboarding**, on the local chain and on the public CKB testnet:
- the overlay shows a QR code for the streamer's pay page;
- a viewer's first tap makes a passkey, and the wallet's keys come from it, so there is no seed phrase and nothing stored;
- the first taps are free: the hub pays for them, and only for the ones that fire;
- meanwhile the operator's treasury funds the viewer's channel, which only the viewer's passkey controls;
- the viewer sets a spending limit once, and the page shows Spent · Held · Left;
- withdrawing closes the channel to the viewer's own address, or any address they give;
- the same passkey on another phone or computer opens the same wallet, and "Bring it here" has the hub close the channel the other device holds: together with it when it is online, or without it when it isn't, and then the watchtower returns the money. Either way it comes back to the wallet's own address, ready to open a channel on the new device;
- a browser whose passkeys can't hold a wallet gets a wallet kept in the browser instead, on test chains only;
- a link opened inside Instagram, TikTok and other apps says to open it in the browser.

**Prices in dollars**, on the local chain, with test-USD: a token the project mints, worth nothing.
- **Who prices in it:** a streamer can price effects in test-USD instead of CKB.
- **The channels:** the hub opens and tops up its channel to the streamer in the token, and the viewer's channel is in it too.
- **Starting with nothing:** the treasury can fund a viewer's channel in the token as well: $20, and the CKB the channel's cells take. A viewer with an empty wallet starts in dollars. The treasury signs only a transaction that puts no more than the grant's dollars into one channel in that token.
- **What viewers see:** cards, free taps, receipts, the limit and the balance all read in dollars, to the half cent. A $0.10 effect costs $0.105 with the hub's 5%.
- **Getting it back:** withdrawing returns the dollars left, to the unit, with the channel's CKB deposit. A channel on an offline device comes back too: the hub force-closes it, and the watchtower returns its dollars to the wallet's address.

In the test runs, a fresh browser profile goes from the QR code to a fired effect in under a second. Its funded wallet is ready about 10 to 14 seconds later on the local chain, and about 2 minutes later on testnet, where the funding transaction waits for real blocks.

**Crowd goals and votes** (milestone 3), on the local chain:
- the streamer starts a goal ("Hat rain: 3 CKB in 2 minutes") or a vote between effects. The overlay shows a bar for each, and each viewer page shows a card with one-tap amounts;
- a pledge is a payment held in the viewer's own channel until time's up:
  - a reached goal fires its effect, and only then are the pledges charged;
  - a missed goal releases every pledge, and nobody pays;
  - in a vote, only the picked option's pledges are charged;
  - an all-pay goal charges its pledges either way;
- when a goal ends, the streamer's node signs a public record of every pledge and its outcome, and the hub signs its own count of the payments it saw held. Each viewer's page checks both signatures, checks that the two agree, and checks its own pledges against what its wallet saw;
- every ended goal has a proof page at `/s/<streamer>/goal/<id>` that anyone can open without a wallet ([one on the hosted hub](https://crowdcue.up.railway.app/s/demo/goal/gmxri5x80)). It runs the same checks in the browser and lists every pledge. A viewer who follows the link from their own page sees their pledges marked: they are named after the `#`, so they never reach a server. While an ended goal's card is on stream, the overlay shows a QR code for its proof page, so anyone watching can check it;
- in the test run, 60 pledges from four viewers were charged together in about half a second, or released together in under a second, with none left stuck. With 12 pledges held, the streamer's agent was killed and restarted, and it finished the goal without losing one.

**When things break** (milestone 4), on the local chain. Each failure below has a drill: a script that causes it on purpose, then checks three things. Every tap and pledge ended either fired and charged once, or not charged. Nothing fired twice. Nothing is left held.
- **A viewer's page is hidden or frozen during a goal.** Fiber force-closes a channel whose peer stops answering for 30 seconds ([fiber#1791](https://github.com/nervosnetwork/fiber/issues/1791)). So the page leaves the hub when it is hidden, and the hub drops pages that go quiet. Without either, the drill shows the force-close 30.1 seconds after the pledge settled.
- **The streamer's agent is killed with money held.** The pages pause the effects within a second. After the restart, the tap whose effect may not have fired is released, and the held pledge is still charged.
- **The hub restarts during a goal.** The streamer's node and the viewer's page are back 3.1 seconds after the hub starts, with every channel kept.
- **The hub's link to the streamer's node is cut, or the streamer's node freezes, for 20 seconds.** A tap during the cut is not charged. A tap made just as the node froze fires once it thaws.
- **The browser's storage is wiped.** The hub force-closes the channel. The operator's watchtower takes the viewer's share and returns it to the viewer's wallet, about 20 seconds after the close.
- **The watchtower is down when wallets start.** A proxy in front of it keeps every update and forwards it once the watchtower is back.
- **More taps arrive than a stream can take** (80 at once, then 16 a second). The relay refuses the excess as "busy" before any money moves. The streamer's node never drops the hub.

The relay also closes viewer channels nobody has used for 5 days, before Safari's 7-day storage deletion can strand them. And it keeps the hub able to accept many new channels at once: each accept ties up one of the hub's cells until the new channel is on chain, so when the hub runs short of cells, the treasury sends it more ([m4/hub-float.json](docs/m4/hub-float.json)). If fnn's payment history writes off the hub's own channel to a streamer (one payment the streamer's node refused is enough, and it lasts hours), the relay notices from a dry run, drops the streamer's node, and lets it dial back, which clears it ([m4/hub-route.json](docs/m4/hub-route.json)). An operator who is live on camera can have errors, and the warnings that hold people up, posted to a webhook (`CROWDCUE_ALERT_WEBHOOK`). What an operator checks and does is in [docs/runbook.md](docs/runbook.md).

**More kinds of effect** (milestone 5, started), on the local chain. Besides hotkeys and on-screen alerts, an effect can be:
- **an expression** turned on for a few seconds, then off again;
- **a thrown item**: an image from VTube Studio's Items folder flies in from the left or right, hits the avatar's face, knocks its head back, falls away and is removed;
- **a colour tint** on the whole model, or on the parts whose names contain a word ("hair");
- **a post-processing preset** for a few seconds, after which the streamer's own setting comes back;
- **a move of the model**: a nod, a headbang, a tilt or a bounce, through VTube Studio's tracking parameters, added on top of the streamer's face tracking;
- in OBS:
  - **a filter** turned on for a few seconds (a shake, a colour, a blur);
  - **a source** shown for a few seconds (confetti, an image, a clip);
  - **a sound or clip** played from the start;
  - **a cut to another scene**, and back;
- **a combo** of up to four of these at once, from both apps. "Boss mode" is a red tint, a preset, an angry face and a red filter on the webcam.

An effect that would stack (two taps of the same expression) runs for the longer of the two. The rules for when a viewer is charged don't change. A tap is charged when VTube Studio or OBS confirmed the effect: the item hit, the expression, preset or filter is on, the move started, the sound is playing. A missing item, preset or filter, an open VTube Studio menu, or a filter the streamer already has on, releases the tap and tells the viewer why. A combo is charged if any of its parts ran. The page greys out effects the streamer's setup can't run, within a second of the streamer deleting a filter.

**Messages read aloud.** A viewer writes a message (up to 150 characters, no links) and pays for it like any tap. The payment is held while the streamer reads the message and approves or skips it; a message not approved within 2 minutes is released. Approved messages are read one at a time by the overlay, in a voice the browser source has, with a caption on screen. The viewer is charged once the voice starts reading. A skipped message is released, as is one not approved in time, one with a word the streamer blocked, or one the overlay couldn't read, and the viewer's page says which. While it waits, the page shows the time left for approval, then its place in line. A free tap can't carry a message. The cue agent keeps a message only until it is read or released. Whether OBS's browser source on macOS has the system's voices is still to be checked on a real setup. If it has none, the overlay tells the streamer and the effect greys out for viewers.

**Song requests.** A viewer picks a song from the streamer's list and pays for it like any tap. The list holds only music the streamer may play on stream, such as their own. Each song is a file in a folder on the streamer's machine; viewers see the titles, artists and lengths, never the files. Songs play one at a time, in the order they were requested, from an audio player in the overlay page, and OBS captures the sound. The viewer is charged once the song is playing. A request is released if the song won't load, if the overlay can't play sound, if the streamer skips it, or if it waits more than 30 minutes for its turn. The streamer can also choose to approve each request first. The cue agent serves a song's file only to the overlay (the URL carries the overlay's token), and only files on the list. A free tap can't request a song.

**The streamer's game.** An effect can make something happen in the game the streamer is playing: a viewer taps "Slime drop", and three slimes hop onto the lawn. The game, or a mod for it, listens on the streaming machine with Crowdcue Game Link, and the overlay signs in to it with a key the streamer pastes into the overlay's URL. The viewer is charged once the game says the action happened. A game that is busy, paused, not running, or not offering that action right now costs the viewer nothing, and its effects grey out on the viewer's page while it can't take them. [packages/game-link](packages/game-link/README.md) is the SDK for Node and the protocol for any other language. The demo comes with Slime Garden, a small game made to show it.

**Streamer.bot.** An effect can run a Streamer.bot action, and through it whatever Streamer.bot drives: VNyan or Warudo (which run only on Windows), sounds, scenes, lights. The overlay signs in to Streamer.bot's WebSocket server with its password and asks it to run the action by id, passing the effect's arguments and its name. Here the viewer is charged once Streamer.bot takes the request: Streamer.bot doesn't say whether the action then worked, so this is less than a game's "it happened", and the studio says so. An action Streamer.bot doesn't have or has turned off, a Streamer.bot that is closed, or one that doesn't answer costs the viewer nothing. It is built and tested against a stand-in that follows Streamer.bot's documentation, not yet against a real Streamer.bot.

**The streamer's studio.** The streamer's own page, served by their cue agent at `/studio/`. It shows what waits for approval, the goals and votes, each tap as it lands (charged, or not charged and why), the last 24 hours' takings (with approximate dollars, when the hub sets a CKB price), and whether the relay, the hub's channel, the overlay, VTube Studio, OBS, the voice, the music and the game are connected. From it the streamer approves or skips messages and song requests, starts a goal, an all-pay goal or a vote, decides one early or calls it off, and downloads the fired log: one CSV row per charged tap, with its time and payment hash, to line up with a VOD. The first sign-in takes the agent's setup code (its control token) and makes a passkey; after that the passkey alone signs in, on any device it syncs to. OBS's browser can't use passkeys, so the studio gives a dock link for OBS's Custom Browser Docks. The dock can approve and run goals but can't manage passkeys, and making a new link stops the old one. Stream-safe hides viewers' names and blurs their messages, for a studio that shows on stream.

**Chat names.** A tap shows on stream as "a viewer" until the viewer links their chat name. The streamer connects the chat bot from the studio: to Twitch and YouTube by typing a code on the platform's own page, and to Kick by opening a link and allowing it there. The bot runs in their cue agent and posts as them. In chat, `!cue` gets the pay page's link. On the pay page, "Get a code" gives a viewer something like `!cue 7KQ2` to type in the stream's chat, and their taps then show under that chat name: the name only, never which platform. A streamer who simulcasts ticks one box in the studio, and then only names linked from Twitch show on stream; everyone else shows as "a viewer". Twitch's terms (§11, read 17 Dec 2026) don't allow other platforms' chat activity on a Twitch stream that also goes elsewhere. A name goes on a tap only when the viewer's own signed-in page asked for it, so nobody can tap under someone else's name. The bot answers only when asked, only in the streamer's own channel, and at most once every 30 s per chatter. Twitch's and YouTube's tokens stay on the streamer's node. Kick sends chat only by webhook to one public address per app, so the operator's relay runs Kick's side: it holds the streamer's Kick token, checks every webhook's signature, and passes their chat to the agent, which still decides every reply. The studio sees each account's name and nothing more. Details in [docs/design.md](docs/design.md) §3 and §9.

**Editing effects live.** The streamer edits their effects in the studio: price, cooldown, a limit per viewer, name, emoji, description, the on-screen alert, and what the effect does, picked from the hotkeys of the model VTube Studio has loaded (and its expressions, items and presets, the browser's voices, the game's actions). Combos and song lists are edited as JSON. Saving applies at once: new prices, new effects and removed ones reach the overlay and every viewer's page, and the agent keeps the list over its config file across restarts. Nobody pays a price their page didn't show: a tap from a page with the old price is refused before an invoice is handed out, and an invoice made at the old price is never handed out. An effect a running goal still has to fire can't be removed. A limit per viewer ("3 times each per 10 minutes") is kept by the relay, the only part that knows which viewer a tap is from; taps still in flight count toward it, and taps that weren't charged don't. The viewer's card says how many are allowed and when theirs comes back. It counts per wallet, so a viewer with several wallets gets several allowances. Every effect has a **Test** button, in the studio and in the OBS dock, that fires it on stream with no payment and says what happened: "Fired on the overlay in 180 ms", or "Didn't fire: Your model has no such hotkey".

**Ending the stream, and cashing out.** "End stream", in the studio or the OBS dock, stops the taps at once: every viewer's page says "The stream has ended". A tap already firing finishes and is charged; a message or song still waiting for approval or its turn is released, not charged. It is refused while a goal or vote is open, so no pledge is left without an answer. The stream stays ended if the agent restarts, and the hub keeps no channel topped up for it. The studio then shows what this stream took (charged taps, takings, taps not charged, viewers who paid) and downloads this stream's fired log. **Cash out** closes the streamer's channels from the hub cooperatively: what they took, plus the 100 CKB their node put in to accept each channel, goes on chain to their node's own address or to any address they enter. On the devnet the money was on chain 4 s after pressing Cash out. "Go live" starts the next stream: the hub opens a fresh channel to the node, and taps fire again once it is ready.

If VTube Studio or OBS drops while an effect is on, the overlay turns the effect off once it reconnects. OBS saves filters and sources as they are, so the overlay also writes down what it has to undo: a reloaded overlay, or one in an OBS that restarted, still turns it off. The overlay signs in to OBS with the obs-websocket password, which the streamer adds to the overlay's URL after a `#`, so it never leaves the streaming PC.

**The streamer's node, in one container.** [infra/streamer](infra/streamer/README.md) builds one Docker image that holds the streamer's Fiber node and their cue agent. The agent also serves the studio and the overlay page. A streamer runs it with Docker Compose on their own PC or a server, or as one Railway service. It is set up with environment variables only: five values from the operator's invite, plus four secrets that `new-env.sh` makes.
- **Keys:** on first start the node makes its own key, and fnn encrypts it on the volume. Each of the two processes sees only its own secrets.
- **An empty wallet:** the node starts with nothing, and it can't accept the hub's channel until it can put in its side (100 CKB, and a 61 CKB change cell). So the hub waits until the node's wallet can pay before it opens the channel.
- **The start-up grant:** the operator's relay can send each new streamer's node a start-up grant from its treasury, once. The studio's Node wallet check shows the address, the balance and the grant on its way.
- **Restarts:** stopping drains the taps in flight first, and a restart brings back the same node, channel, studio sign-in and tap journal.

In the test runs, the container answered 1.5 to 2.5 seconds after `docker run`, with nothing but its variables and an empty volume. In the last run, the grant was on chain 5.3 seconds after `docker run`, and the hub's channel was ready at 13.8 seconds. A viewer's tap then fired on an overlay connected to it. After a `docker restart`, the relay waits until the node has reached the hub again, and taps fired again 4.1 seconds after the restart began. The run ended with a cash-out of the grant plus the takings to the node's wallet.

**Published.** The image is public as `ghcr.io/oojae/crowdcue-streamer` (amd64 and arm64), and a streamer can deploy it from the [Railway template](https://railway.com/deploy/MxXpWD). The template asks for three values from the invite and generates the node's secrets. `pnpm e2e:template` deploys it the way a new streamer does, on the CKB testnet. In the run on 2026-12-16, Railway's deploy passed its healthcheck 39.6 s after the request, and the studio signed in with the generated setup code at 42.9 s. The hosted hub's start-up grant of 270 CKB was in the node's wallet 19 s later, and the hub's channel to it was ready 154 s after the request, with nobody touching the node. A new viewer's taps then fired and were charged on it: the first free 7.0 s after opening the pay page, a paid one in 3.8 s.

**Always on.** The [stage](https://crowdcue-stage.up.railway.app) is a stand-in streamer that is live all the time, so anyone can try Crowdcue without waiting for a stream: scan its code or open the pay page, tap, and watch the effect happen. It is a page with a cartoon avatar, connected to a real streamer node (the demo node, deployed from the same template) as its overlay. The avatar and the scene are drawn by the page; VTube Studio and OBS are the same stand-ins the tests use ([tools/stage](tools/stage/README.md)). The payments are real, on the CKB testnet: each tap is paid through the hosted hub and settled only once the stage has run the effect. A button on the stage makes the next effect fail on purpose, so a viewer sees "not charged". It also keeps a crowd goal open: "Boss mode for everyone", 2 CKB in 5 minutes, refundable. `pnpm e2e:hosted` with `CROWDCUE_STAGE_URL` runs a new viewer through it ([m6/stage-hosted.json](docs/m6/stage-hosted.json); run again on 18 Dec on the short addresses, 11 of 11: [m6/stage-hosted-2026-12-18.json](docs/m6/stage-hosted-2026-12-18.json)). `pnpm e2e:hosted-goal` has a new viewer pledge to its goals on testnet ([m6/hosted-goal.json](docs/m6/hosted-goal.json)): a pledge of the whole target was held in 0.6 s, and charged 0.9 s after the goal closed, with Boss mode fired on the stage and the signed record checked on the page. A pledge to the next goal, closed short, was released, and the balance came back to the shannon.

**Load** (milestone 6, on the CKB testnet). Fifty viewer nodes in California, Amsterdam and Singapore paid five streamers' nodes through the hosted hub, over the public internet. In every run, every tap ended fired and charged once, or not charged. As deployed, at 2 taps a second, the hosted hub met every target, for five minutes and again for nine and a half (1,129 taps): a tap was on screen in 666 to 695 ms at the median (0.6 s from California and Amsterdam, 1.2 s from Singapore) and within 1.4 s for 95% of taps. Above that it slows down. At 6 taps a second, fnn on the hub stalled three times for 5 to 10 seconds after two clean minutes; offered 15, it carried about 8, because it waits for each write to reach its disk. On one machine, one hub and five streamers carried up to about 56 payments a second. Method, numbers and charts are in [docs/benchmarks.md](docs/benchmarks.md).

**Counting the pilot.** The relay keeps a pseudonymous activity record: when each stream takes taps, pay-page visits, sign-ins, how each tap ended (free or paid, fired or not charged), the channels the hub accepts, and how each goal ended. A viewer in it is a keyed hash of their wallet, so one wallet on two devices is one viewer, and no key, address or name is kept. `pnpm pilot:report --from <the record, or the hub's URL> --builder <the team's streams>` counts it against the build plan's pilot targets (streamers with two sessions, viewers who opened, tapped, funded and came back, goal hit rates, stuck pledges, letters of intent), with refundable and all-pay goals side by side and "x of y" under 20. The team's own streams and viewers are listed or left out, never counted. No pilot has run yet. [docs/m7/example-dollars-e2e.md](docs/m7/example-dollars-e2e.md) is a report made from a test run; how to read the hosted record is in the [runbook](docs/runbook.md#the-pilot-report).

Not built yet:
- passkey tests on real phones.

The plan is in [buildplan.md](buildplan.md).

## Run it on your machine

You need macOS or Linux, Node 22 or later, pnpm 11 and Chrome. With Node 22 or 24, `corepack enable` (with `sudo` on Linux) gives you the pnpm version the repository pins. Apart from git and curl, which most systems already have, nothing else needs installing first: the commands below fetch the rest.

```sh
pnpm install
pnpm build
pnpm devnet:setup      # once: downloads ckb 0.202.0 and fnn 0.10.1 into .bin/
pnpm devnet:b:init     # once: builds a local chain in .devnet-b/ and starts it (ckb and four Fiber nodes)
pnpm demo
```

These commands were run exactly as written on a clean Linux machine: a bare Node 22 container, a new user, nothing else installed. A script then drove the demo (a free tap fires, a refused hotkey isn't charged, the wallet is funded, a paid tap fires and the balance drops), and ran the unit tests and the typecheck. All 9 steps passed in 6.7 minutes; the record is [docs/m6/fresh.json](docs/m6/fresh.json). `pnpm e2e:fresh` runs it again (it needs Docker).

`pnpm demo` starts the relay, the cue agent, a stand-in VTube Studio and a small game, then prints five links:

1. **Overlay.** Add it to OBS as a Browser source, or just open it in a browser tab. Its QR code points at the next link.
2. **A new viewer** (`http://localhost:8787/s/demo`). Open it in Chrome or Safari and tap an effect. The tap makes a passkey (Touch ID, or your password manager) and fires free. About 15 seconds later the wallet's channel, funded by the local treasury, is ready. Choose a spending limit and tap more. Passkeys need a name like `localhost`, so a phone can't use this link until the relay is hosted.
3. **A viewer who brings CKB.** The link carries a test key that holds test CKB, and the wallet is kept in the browser. Choose how much to bring, press "Open my wallet", wait about 15 seconds for the channel, then tap an effect.
4. **The streamer's game** (`http://127.0.0.1:8791/`). Slime Garden, made for the demo: open it in a browser tab (arrow keys or WASD walk, P pauses) or add it to OBS. Slime drop and Garden rain play in it.
5. **Your studio** (`http://localhost:8788/studio/`). The first time, enter the setup code the terminal prints next to the link and make a passkey; after that the passkey alone signs in. Approve Shout-outs here (or in the terminal), start goals and votes, and watch the taps come in. Under "Devices and links" is the dock link for OBS (Docks > Custom Browser Docks).

The terminal shows each tap as it fires or is released: hotkeys, the thrown tomato, boss mode's tint and preset, and what the stand-in OBS does (Shake, Confetti, Horn, Jumpscare). Type `fail` and press Enter to make VTube Studio refuse the next hotkey: the next tap ends "not charged" and the balance doesn't move. `menu open` makes VTube Studio refuse thrown items, as it does while one of its menus is open. `obs off` quits the stand-in OBS (its effects grey out) and `obs on` brings it back; `obs scene Jumpscare` switches scenes, as the streamer would. `freeze`, `model off` and `drop` break it in other ways. `game pause` pauses the game, so it stops offering its actions and their effects grey out, and `game play` resumes it; `game off` quits the game's link and `game on` brings it back, and the overlay finds it by itself. `status` shows what is connected; `quit` stops.

Shout-out asks the viewer for a message. The terminal shows it with a number: `approve 1` has the overlay read it aloud, and `skip 1` releases it unread. `review` lists what is waiting. Song request offers three short tunes made for the demo, and the overlay plays the one picked. In a browser tab, click the overlay page once first: Chrome won't let a page speak or play sound before someone has clicked it. A browser source in OBS doesn't need this; tick its "Control audio via OBS" to hear the songs on stream.

To run a crowd goal, type `goal` (1 CKB in 2 minutes; if it's reached, the Hat effect fires, or with `--real-vts` your model's first hotkey) or, for example, `goal 3 120 Hat rain`. The goal appears on the overlay and on every viewer page, where viewers pledge to it. `vote` starts a vote between three effects. `allpay` starts a goal that charges its pledges whether or not it's reached. `close` ends the open goal at once, and `cancel` calls it off. The terminal shows the pledges coming in and how each goal ended.

**With your own VTube Studio.** In VTube Studio, turn on "Start API (allow plugins)" in Settings, load your model, then:

```sh
pnpm demo --real-vts
```

The demo asks VTube Studio for your model's hotkeys and makes one effect for each. It adds:
- up to three of the model's expressions;
- a throw of the first image in VTube Studio's Items folder;
- "Boss mode" (a red tint and your first saved post-processing preset), if you have saved one;
- Shout-out, a message read aloud once you approve it;
- Song request, with the demo's three tunes;
- Slime drop and Garden rain, in the demo's game.

VTube Studio asks you to allow two plugins, once each: "Crowdcue demo setup" (reads the lists) and "Crowdcue" (the overlay, which runs the effects). A tap on the viewer page then moves your model.

**With your own OBS.** In OBS 28 or later, turn on Tools > WebSocket Server Settings > Enable WebSocket server, and copy the password from Show Connect Info. Then:

```sh
OBS_PASSWORD=… pnpm demo --real-obs      # with --real-vts too, for both
```

The demo reads your live scene and makes effects from it: up to three of its filters that are off, up to two hidden sources, and up to two media sources. The overlay URL it prints carries the password after a `#`. Add that URL to the scene as a Browser source.

To choose names, prices and cooldowns yourself, pass `--effects my-effects.json`:

```json
[
  { "id": "wave", "name": "Wave", "emoji": "👋", "price": "10000000", "cooldownMs": 0, "target": { "kind": "vts.hotkey", "hotkeyName": "Wave" } },
  { "id": "smug", "name": "Smug face", "price": "15000000", "target": { "kind": "vts.expression", "expressionFile": "Smug.exp3.json", "durationMs": 6000 } },
  { "id": "tomato", "name": "Tomato", "emoji": "🍅", "price": "10000000", "target": { "kind": "vts.item", "fileName": "tomato.png" } },
  { "id": "boss", "name": "Boss mode", "emoji": "👹", "price": "50000000", "cooldownMs": 10000, "target": { "kind": "combo", "steps": [
    { "kind": "vts.tint", "color": "#ff2a2a", "durationMs": 8000 },
    { "kind": "vts.postprocessing", "preset": "Boss", "durationMs": 8000 },
    { "kind": "vts.expression", "expressionFile": "Angry.exp3.json", "durationMs": 8000 } ] } },
  { "id": "shout", "name": "Shout-out", "emoji": "📣", "price": "20000000", "target": { "kind": "overlay.tts", "voice": "Samantha", "rate": 1.1 },
    "message": { "maxChars": 150, "review": true, "reviewMs": 120000 } },
  { "id": "song", "name": "Song request", "emoji": "🎵", "price": "20000000", "target": { "kind": "overlay.track", "volume": 0.7 },
    "request": { "tracks": [ { "id": "intro", "title": "Intro theme", "artist": "Me", "durationMs": 95000, "file": "intro.mp3" } ] } },
  { "id": "slimes", "name": "Slime drop", "emoji": "🟢", "price": "10000000", "target": { "kind": "game.action", "action": "spawn-slime", "params": { "count": 3 } } },
  { "id": "cheer", "name": "Cheer", "emoji": "🎉", "price": "5000000", "target": { "kind": "overlay.alert" }, "alert": { "text": "Cheers!" } }
]
```

Prices are in shannons: 100,000,000 is 1 CKB. Every field and its limits are in [packages/protocol](packages/protocol/src/index.ts). A thrown item's `fileName` is a file in VTube Studio's Items folder, and a preset is one saved in VTube Studio's post-processing menu. A read-aloud effect can name a voice, such as one of macOS's, or a language such as `"lang": "en-GB"`; otherwise the browser source's default voice reads. With `"speak": false` it shows the message as a caption only. Without `"review": true` messages are read in turn without approval. To block words, the agent's config takes `"messages": { "blocked": ["word"] }`. A song's `file` is a path inside the agent's music folder (`"music": { "dir": … }` in its config; for the demo, `.devnet-b/demo/agent/music`), in MP3, OGG, WAV, M4A, FLAC or WebM. A song whose file is missing is left out of the list, with a warning. Its `durationMs` is shown to viewers, and is how long the overlay may hold the player if the song never ends. With `"review": true` in `request`, the streamer approves each request first. A game action names one of the game's actions and the game's own params; the overlay's URL then needs `&game=ws://127.0.0.1:7400` and, after the `#`, `gameKey=…` (the demo adds both for Slime Garden).

## Run it on the CKB testnet

The same demo runs on the public testnet with two Fiber nodes of your own, a hub and a streamer's node, both on your machine. Nothing is announced to the public Fiber network.

```sh
pnpm testnet:init      # once: makes the two nodes in .testnet/ and starts them
pnpm testnet:status    # their addresses, what each holds, and their channels
```

`testnet:init` prints four addresses: the hub's, the streamer's, a test viewer's and the treasury's. Paste the first three into the [testnet faucet](https://faucet.nervos.org) and claim 10,000 test CKB for each (it asks for nothing but the address). `pnpm testnet:status` shows when it has arrived, usually within a minute. The treasury, which funds new viewers' channels, then takes 2,000 test CKB from the test viewer's wallet:

```sh
pnpm testnet:fund-treasury
```

Then:

```sh
pnpm demo:testnet                # or: pnpm demo:testnet --real-vts
```

It works like `pnpm demo`, with testnet waits where a transaction has to confirm. A new viewer gets the free taps while the treasury funds their channel; without a funded treasury they get the free taps and then bring CKB of their own.

| Step | On the local chain | On testnet (measured) |
|---|---|---|
| The hub opens its channel to the streamer's node (first run only) | a few seconds | about 1 minute |
| A viewer's wallet opens its channel | 8 to 12 seconds | 1.5 to 2 minutes |
| A tap, from click to "Fired" | 0.15 to 0.25 seconds | 0.4 to 0.8 seconds |
| A withdrawal arrives at the wallet's address | about 5 seconds | 20 to 55 seconds |
| A new viewer: QR code to first fired tap (passkey, sign-in, free tap) | 0.7 to 0.9 seconds | 0.85 to 1.2 seconds |
| A new viewer's channel, funded by the treasury, is ready | 10 to 14 seconds | about 2 minutes (5 minutes in a run while the public CKB node was timing out) |

A tap is slower here because these two nodes write every change to disk before answering (`store_sync_writes`, which a real hub needs); the local chain's nodes don't. With that setting off, the same taps took 0.2 to 0.5 seconds.

The hub funds its side of each viewer's channel from one cell of its wallet, so while that wallet is a single cell the relay accepts one funded open at a time (it logs "split it"). `pnpm testnet:split-hub` splits it into 10 cells of 500 CKB; run it when no viewer's channel is opening.

The keys of these test nodes are in `.testnet/keys.json`, which git ignores. `pnpm testnet:stop` stops the nodes and `pnpm testnet:start` brings them back with their channels.

## The local chain after a reboot

`pnpm devnet:b:start` brings the same chain back; `pnpm devnet:b:stop` stops it. The demo and the end-to-end tests use this second chain (`.devnet-b/`, ports shifted by 100) so that they never disturb a spike running on the first (`.devnet/`).

## Tests

```sh
pnpm verify            # every figure in this README and docs/judges.md against its record in docs/, then the unit tests; --no-tests, --live
pnpm test              # 1056 unit tests
pnpm typecheck
pnpm --filter @crowdcue/e2e exec playwright install chromium-headless-shell   # once; on Linux add --with-deps (it uses sudo for the browser's system libraries)
pnpm e2e:demo          # 16 checks: runs `pnpm demo` and does what the steps above describe, in a browser with a passkey: a free tap fires, `fail` leaves the next tap not charged, the wallet is funded, a paid tap fires, `status`, `quit`
pnpm e2e:fresh         # needs Docker: packs this checkout into a bare Node 22 container and runs the commands above as a new user, then e2e:demo, the unit tests and the typecheck (about 7 minutes; --full adds the end-to-end runs and the drills)
pnpm e2e:native        # 121 checks: the whole loop with a native viewer node, including a crash with money held, a 30-tap overload, a thrown item, a headbang, boss mode, OBS effects, messages read aloud, song requests and a game's actions
pnpm e2e:browser       # 113 checks: the real pay page and overlay in headless Chromium, from a new wallet through taps, a message read aloud, a song played, slimes dropped into a game, a goal and a vote and the goal's public proof page (and the overlay's code for it), the wallet moved to a second tab and back, the receipts and details, to a withdrawal
pnpm e2e:onboarding    # 49 checks: from the overlay's QR code to a passkey, free taps, a funded channel, a limit, paid taps, a reload, two withdrawals, and a passkey the relay says gave other keys, chosen again
pnpm e2e:devices       # 23 checks: one wallet on three browser profiles; the second brings the first's channel over while it is online and opens its own, then its browser closes and the third brings that channel over without it, and the watchtower returns the money (local chain)
pnpm e2e:dollars:funded  # 24 checks: a viewer with an empty wallet gets a channel in test dollars the treasury pays for (the funding cell holds the $20; the address still holds nothing), paid taps, and a withdrawal that puts the dollars left and the 181 CKB on the viewer's own address (local chain)
pnpm e2e:real-money   # 28 checks: the relay under real-money caps (no treasury, no free taps): the pay page asks first, a channel holds at most the cap, three taps fire and the fourth is refused at the wallet's day cap with nothing paid, an open above the channel cap is never accepted, and the withdrawal returns the rest (local chain)
pnpm e2e:streamerbot   # 30 checks (local chain): a tap runs a Streamer.bot action and is charged once the stand-in Streamer.bot takes the request; an action it lacks or has turned off, and a Streamer.bot that is closed or hung, cost nothing; it signs in again after a restart
pnpm e2e:dollars       # 46 checks: a streamer pricing in test dollars; the hub's channel in the token, a free tap, $20 brought, paid taps charged to the half cent, a withdrawal to the unit, then another device's channel in dollars brought over while it is offline and returned by the watchtower; then the relay's activity record of the run, as the pilot report counts it (local chain; a devnet from before 6-decimal test-USD needs pnpm devnet:b:mint-usd once)
pnpm e2e:goals         # 54 checks: four viewer nodes, 60 pledges reached and 60 missed, a vote, a cancel, all-pay, and the agent killed with 12 pledges held; then every goal in the relay's activity record
pnpm e2e:studio        # 88 checks: the streamer's studio in Chromium with a passkey, while a viewer node pays: setup, sign-in, taps and takings in approximate dollars, approve and skip, a goal, stream-safe, the OBS dock, Fire test, the effect editor (a new price paid, a stale one refused, an effect added and one removed, the list kept over a restart), the fired log, passkeys added and removed, End stream (a waiting message released, still ended after a restart), cash-out on chain to a fresh address, and Go live with a fresh channel
pnpm e2e:chat          # 47 checks: the chat bot connected to Twitch, YouTube and (through the relay) Kick from the studio, against stand-ins that speak their APIs; a viewer's claim code typed in chat, their free tap on the overlay under their chat name, unlinked, the same from YouTube and Kick, a forged Kick webhook refused, the simulcast setting (a Kick-linked tap fires as "a viewer", a Twitch-linked one by name), then all disconnected
pnpm e2e:image         # 35 checks (needs Docker): builds the streamer's image and runs it the way a streamer would, with variables and a volume only. First-boot key, secrets kept apart, a setup code that isn't the overlay's token, the start-up grant, the hub waiting for the wallet, a tap on an overlay connected to the container, docker restart, End stream and cash-out
pnpm e2e:testnet       # the browser run on the public CKB testnet (about 3.5 minutes; needs the testnet setup above)
pnpm e2e:onboarding:testnet   # the onboarding run on testnet (about 5 minutes; needs the treasury funded)
pnpm e2e:hosted        # 11 checks against the hosted services, nothing local but two browser pages: a new viewer's free tap on the streamer's overlay, the treasury-funded wallet, a paid tap, a withdrawal (about 2 minutes; needs the streamer's overlay token, or CROWDCUE_STAGE_URL to watch the stage instead)
pnpm e2e:hosted-goal   # 14 checks on the same services, with the always-on stage as the overlay: a new viewer pledges to a goal that is reached and to one that is missed, then withdraws (about 5 minutes; needs the node's dock key, from prepare-node)
pnpm e2e:template      # 11 checks: deploys the Railway template into a new project as a new streamer would, waits for the hosted hub's start-up grant and its channel, then runs e2e:hosted on the new node (about 5 minutes; needs a Railway sign-in and an invite the relay knows; CROWDCUE_FUND=manual sends test CKB instead of the grant)
pnpm drills            # the seven failure drills, one after another (local chain)
pnpm drill:hide        # or one at a time: drill:hide, drill:agent, drill:hub, drill:cut, drill:wipe, drill:wdown, drill:overflow
pnpm drill:hide --control      # the same failure with the defence turned off, to show what it prevents (also drill:overflow --control)
pnpm e2e:hub-float     # 4 checks (local chain): the treasury tops the hub's wallet up to a target number of cells it can accept channels from, in one transaction, and then stops
pnpm e2e:hub-route     # 7 checks (local chain): one payment the streamer's node refuses writes off the hub's channel to it in fnn's history; the relay's check finds it, drops the node, and the route and a real payment are back
pnpm load              # the load run on the local chain: 50 viewer nodes, 5 streamers, one hub (a few minutes)
pnpm load:ramp         # the same, stepping the rate up to find where it tops out
pnpm load:wan          # the WAN run on testnet, through the hosted hub (needs the hosted services; see infra/loadgen)
pnpm charts            # draws docs/m6/charts from every load run's JSON
```

The end-to-end runs need their chain's nodes running and `pnpm build` done. They use the stand-in VTube Studio from [tools/mock-vts](tools/mock-vts/), the stand-in OBS from [tools/mock-obs](tools/mock-obs/) and the stand-in Streamer.bot from [tools/mock-streamerbot](tools/mock-streamerbot/), and the onboarding and studio runs use Chromium's virtual passkey authenticator; everything else is real. They write their numbers and screenshots to [docs/m1/](docs/m1/), [docs/m2/](docs/m2/), [docs/m3/](docs/m3/) and [docs/m5/](docs/m5/), the testnet runs to [docs/m1/testnet/](docs/m1/testnet/) and [docs/m2/testnet/](docs/m2/testnet/), and the drills to [docs/m4/](docs/m4/) (one file per drill, and `drills.json` for the whole set). The onboarding runs also keep the relay's and the agent's logs, in `e2e-onboarding-logs/` under the chain's folder. `e2e:image` also needs Docker running. Its container reaches the local chain and the hub at `host.docker.internal`, and the run keeps the container's and the relay's logs in `logs/` under the chain's folder.

## Where things are

| Path | What it is |
|---|---|
| [apps/pay](apps/pay/) | The viewer's page: passkey wallet, free taps, funded setup, spending limit, effects, goals and votes, receipts, withdraw |
| [apps/studio](apps/studio/) | The streamer's studio, served by their cue agent: passkey sign-in, messages and songs to approve, goals and votes, taps as they land, setup checks, the live effect editor and Fire test, End stream and cash-out, the OBS dock, the fired log |
| [apps/overlay](apps/overlay/) | The OBS browser source: runs VTube Studio hotkeys, expressions, thrown items, tints and presets, and OBS filters, sources, sounds and scene cuts, alone or as combos; turns timed ones off again, after a reload too; reads viewers' messages aloud and plays song requests; asks the streamer's game to run actions; shows alerts, goal and vote bars and the pay page's QR code; answers "fired" or "didn't" |
| [services/agent](services/agent/) | The cue agent, beside the streamer's node: invoice pool, hold until the overlay answers, settle or release, goals and their signed records, restart recovery; serves the overlay and the studio, and keeps the studio's passkeys and the fired log |
| [services/relay](services/relay/) | Beside the hub: hands out invoices, signs viewers in, pays free taps, funds channels from the treasury, rate limits per viewer and per streamer, accepts viewers' channels, drops quiet pages, closes idle channels, counts and publishes goals, serves the pay page |
| [services/watch-proxy](services/watch-proxy/) | In front of the operator's watchtower: keeps every wallet's updates on disk until the watchtower has them, and returns a force-closed viewer's money to their wallet |
| [packages/viewer](packages/viewer/) | What a viewer's side does: check the invoice, pay through the hub, retry, keep the receipt; sign in, free taps, a funded open; pledge, and check a goal's signed record |
| [packages/keys](packages/keys/) | Keys from a passkey's PRF output: the CKB key per passkey, the node key per device, the streamer's studio key; the sign-in messages |
| [packages/ckb](packages/ckb/) | CKB helpers on CCC: locks from keys, checking and signing a channel's funding transaction, the test-USD token |
| [packages/fiber-rpc](packages/fiber-rpc/) | Typed client for fnn 0.10.1; the only code that talks to a Fiber node |
| [packages/protocol](packages/protocol/) | The messages between the page, relay, agent, overlay and game |
| [packages/game-link](packages/game-link/) | Crowdcue Game Link for games and mods: offer actions, run them when a viewer's tap fires |
| [tools/e2e](tools/e2e/) | The end-to-end runs, the demo, and Slime Garden (the demo's game) |
| [tools/drills](tools/drills/) | The failure drills |
| [tools/mock-vts](tools/mock-vts/), [tools/mock-obs](tools/mock-obs/), [tools/mock-streamerbot](tools/mock-streamerbot/) | Stand-ins for VTube Studio's plugin API, OBS's obs-websocket and Streamer.bot's WebSocket server, for the tests and the demo |
| [tools/spikes](tools/spikes/) | The experiments that set the design's numbers |
| [tools/loadgen](tools/loadgen/) | The load runs: on the local chain, and across regions through the hosted hub; their JSON and charts go to [docs/m6](docs/m6/) |
| [tools/pilot](tools/pilot/) | The pilot report: the relay's activity record counted against the build plan's pilot targets, written to [docs/m7](docs/m7/) |
| [infra/streamer](infra/streamer/README.md) | The streamer's node in one container: fnn and the cue agent, Docker Compose (with HTTPS), and the settings for a Railway service |
| [infra/hub](infra/hub/README.md) | The operator's hub and relay in one container, and its Railway settings |
| [infra/watchtower](infra/watchtower/README.md) | The operator's watchtower and its proxy in one container, and its Railway settings |
| [infra/loadgen](infra/loadgen/README.md) | The WAN load run's worker: a region's viewer nodes and the overlays, in one container |
| [infra/railway](infra/railway/) | Spike 15's fnn on Railway, with its store on a volume |
| [infra/devnet](infra/devnet/) | Scripts for the local chain |
| [infra/testnet](infra/testnet/) | Scripts for the two testnet nodes |

## Further reading

- [docs/design.md](docs/design.md): components, Fiber parameters, the tap and goal flows as built, the trust model.
- [docs/spikes/README.md](docs/spikes/README.md): what was measured, and the findings that changed the design.
- [docs/upstream/README.md](docs/upstream/README.md): seven fnn 0.10.1 behaviours we found and worked around. One is already fixed on fnn's develop branch; the other six are filed as nervosnetwork/fiber#1878 to #1883.
- [docs/runbook.md](docs/runbook.md): what to check and do when part of a deployment fails, with each drill's numbers.
- [docs/benchmarks.md](docs/benchmarks.md): the load runs, how they were measured, and what they found.
- [docs/trust-model.md](docs/trust-model.md): who holds which keys, where the money sits, and what each party could do wrong.
- [docs/live-vs-mocked.md](docs/live-vs-mocked.md): which parts are real, which are stand-ins, and what hasn't been tried.
- [buildplan.md](buildplan.md): the milestones.

## License

MIT. See [LICENSE](LICENSE).
