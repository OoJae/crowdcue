# Crowdcue runbook

What to check and what to do when something goes wrong with a running deployment. Most failures fix themselves; this page says which ones do, how to confirm it, and the few that need an operator.

The parts: **H** (the hub's fnn), the **relay** next to it, **S** (the streamer's fnn) with its **agent**, **W** (the watchtower's fnn) behind the **watch proxy**, and **V**, the viewer's node in their browser. See [design.md](design.md) §1.

## Health at a glance

| Part | Check | Healthy |
|---|---|---|
| Relay and H | `GET <relay>/api/health` | `ok: true`; `hub.pubkey` set; `streamers.<slug>.hubChannel` is `"ready"` (`"wallet_empty"` for a new streamer, until its node can pay its side); `treasury.slotsFunded` above 0; `idle.failed` and `hub.acceptFailed` not climbing; with a Kick app, `kick.listening` equal to `kick.accounts` and `kick.badSignatures` not climbing |
| Agent and S | `GET <agent>/health`; for the container, also `docker compose ps` or the Railway service's status | `relay.connected: true`; `hub` present; no taps stuck in `firing`; `stream` is `"live"` while the streamer is on; `chat.listening: true` if the streamer connected a chat bot (each platform's state beside it); the container `healthy` |
| Everything, at a glance | `<relay>/status`, or `GET <relay>/api/status` | The public view: `hub.up` and `watchtower.up` true; `channels.closed.force` not climbing, and `watchtower.recovered.waiting` back to 0 after one; `channels.opening` and `channels.closing` back to 0 between streams |
| Watch proxy and W | `GET <proxy>/health` | `upstream: "up"`; `queued: 0`; `lastError: null`; `sweep.owed: "0"` and `sweep.inFlight: 0` most of the time; `sweep.held: 0` |
| What W returned | `GET <proxy>/sweeps` | every settlement has a sweep that is `done` |
| A goal's record | `GET <relay>/api/s/<slug>/goals/<id>/log` | signed by S, with H's count, and the counts agree |
| The streamer's view | `<agent>/studio/`, signed in | every dot in the Setup panel is green; the status pill says "Taking effects"; an effect's Test says "Fired on the overlay" |

Logs are JSON lines. Lines with `"level":"anomaly"` are never expected: each one is worth reading.

**Alerts.** With `CROWDCUE_ALERT_WEBHOOK` set (Discord, Slack, ntfy), the relay also posts every error and anomaly there, and the warnings that hold viewers or streamers up: the hub dropping a streamer's node to clear its route, the hub short of cells, the treasury unable to top it up, a streamer's channel running low that can't be refilled, the watchtower not answering. The same alert goes at most once in 10 minutes, with a count of the repeats in the next one, and at most 20 an hour. `alerts` in `/api/health` counts what was sent, held back and failed. The list of warnings is `ALERT_WARNINGS` in `services/relay/src/alerts.ts`.

## Versions are pinned together

fnn **0.10.1**, fiber-js **0.10.1**, CKB **0.202.0**.

- Every image pins fnn by the same digest: the hub's (`infra/hub`), the watchtower's (`infra/watchtower`), the streamer's (`infra/streamer`), the load workers' (`infra/loadgen`) and spike 15's (`infra/railway/fnn`). The pay page pins `@nervosnetwork/fiber-js` exactly.
- Each image writes fnn's config from its own template on every start, so a new image brings the config that matches its fnn.
- Upgrade fnn and fiber-js together, never one alone. The relay and agent match fnn's error strings and RPC shapes (`packages/fiber-rpc`), and the viewer works around two 0.10.1 router behaviours (design.md §3).
- Before an upgrade: run every e2e suite and every drill on a devnet with the new versions (`pnpm e2e:*`, `pnpm drill:*`).

## H restarts or crashes

**What happens by itself.**
- fnn keeps channel state on disk (`store_sync_writes: true`). Held payments survive the restart.
- Native nodes dial H again on their own (H is their bootnode). A browser node doesn't: fiber-js gives up on a bootnode that was down when the link dropped. The pay page checks its link every 5 s and dials H itself once H has been missing twice in a row.
- The relay's accept loop and the agent's hub link (it dials H from S every 5 s while the link is down) reconnect.
- A goal that closes while H is down is decided without H's count once `goals.countWaitMs` has passed. Its public record then shows no hub count.

**Check.** `list_channels` on H shows the same ready channels as before. The relay health shows `hub.pubkey`. Taps work from a pay page.

Measured: `pnpm drill:hub` (H stopped for 15 s mid-goal). S and the viewer's page were back 3.1 s after H started. Every channel was kept, a tap tried during the outage was not charged, and the held pledge was charged when the goal hit.

**Do not** start a second H on the same data, or an H with an older database: a broadcast old state is punished, and the money goes to the viewer.

## The agent (next to S) crashes

**By itself.** On start it reconciles (design.md §8):
- a tap held without a journalled ack is released (`restart`): the viewer isn't charged on a guess;
- a held pledge stays held, and its goal carries on;
- a decision journalled before the crash is carried out, never taken again.

**Check.** The agent log after start: `reconciled` with counts. Then `anomaly` lines, if any (for example `fired_not_charged`).

Measured: `pnpm drill:agent` (agent killed while VTube Studio was slow to answer a fire). Viewers' pages showed effects paused 59 ms and 802 ms after the kill (two runs). The held tap was released (not charged) 85 ms and 154 ms after the restart, and nothing fired twice. The pledge held across the crash was charged, and the goal's reward fired once.

**Watch the clock.** If the agent stays down for hours with money held, fnn fails held TLCs back near their expiry (spike 11c). For effects that means "not charged". For pledges, a goal that ends while the agent is down is decided when it comes back. Run the agent under a supervisor that restarts it.

## S loses its link to H

**By itself.** The agent's hub link dials H every 5 s while the link is down. Payments already on H's channel to S finish once the link is back.
- **Pages pause.** The relay counts H's channel to S as a route only while S is connected to H. At its next check of the route (every 30 s, then every 2 s until it is back), `streamers.<slug>.hubChannel` turns `"not_connected"`, and pages stop offering paid taps (`paused: "starting"`).
- **Taps before that** find no route to S and end "not charged".
- **After S or its container restarts,** the agent is often back before S has dialled H. The relay keeps the streamer paused until S is H's peer again, so the first taps after a restart fire, instead of ending "not charged".

**The 30 s limit (fnn #1791).** If S stops answering mid-update without closing the link (a frozen machine, a cut cable), H force-closes its channel to S after 30 s. Keep S on a host that doesn't sleep. Restart S only when no payments are in flight: the agent's `/health` shows them.

Measured: `pnpm drill:cut`.
- **Clean cut for 20 s:** the tap tried meanwhile was not charged (1.9 s). The next tap after the link came back fired.
- **S frozen for 20 s** just as a viewer tapped: H's channels to S stayed open. The tap fired 0.2 s after S thawed.

## H can't route to S over a ready channel

fnn's payment history can write off H's own channel to S. One payment S refuses outright is enough: a payment for less than its invoice asks, say, refused as `FinalIncorrectTlcAmount`. fnn then fails S's whole node in H's history, at amount 0, and for hours (about 8 h for a 0.1 CKB tap) every tap to this streamer fails at H with "no path found", though the channel is ready and funded.

**By itself.** Every 30 s, the relay's route check also asks H for a dry run of one of S's pooled invoices (nothing is sent). After two "no path found" answers in a row, 5 s apart, H drops S's node. The agent dials H back within seconds, the channel comes back up, and fnn forgets its history. It waits while anything is in flight on the channel, and does this at most once every 5 minutes per streamer.
- **Check:** `/api/health`: `hub.routeFailures` and `hub.routeResets`. The log says "the hub still can't route to a streamer over its own ready channel: dropping the streamer's node…".
- **If `routeResets` keeps climbing** for one streamer, something keeps causing the refusals. Read S's fnn log for the refused TLCs' error.
- **By hand:** `disconnect_peer` on H for S's pubkey; the agent dials back.

Measured: `pnpm e2e:hub-route` on the local chain ([m4/hub-route.json](m4/hub-route.json)). After one payment S refused, H found no route to S, with 343 CKB on its side of a ready channel. The relay's check found it twice and dropped S. S was back in 0.5 s, the route was clear, and a real payment went through in 0.26 s.

## More taps than a stream can take

Admission happens in layers. The first one with no room says no, and nothing behind it sees the request.

| Layer | Limit | What the viewer sees |
|---|---|---|
| Relay, per viewer | `limits.tapsPerSecond` 2 (burst 4); per address 10 (burst 30) | "Slow down a little", nothing paid |
| Relay, per streamer | `limits.streamerTapsPerSecond` 4 (burst 16); pledges 10 (burst 30) | "The streamer is busy; try again", nothing paid |
| Agent | 4 fires a second; a paid tap that waits 5 s for its turn is released; at most 60 held | "busy": released, not charged |
| fnn on S | drops a peer that sends more than 200 messages a second (burst 400); 20 drops in 10 min ban it for 10 min | the link to H goes |

The per-streamer cap is there for the last row. One tap is roughly five messages from H to S. A crowd at its per-viewer limits could pass fnn's limit, and a ban outlasts fnn's 30 s limit (#1791), so H would force-close its channels to S.

Measured: `pnpm drill:overflow`. Four viewer nodes stood in for forty.
- **80 taps at once:** the relay let 16 through and refused 64 as busy before any money moved.
- **16 a second for 10 s:** 55 of 160 got through, and all 55 fired. VTube Studio peaked at 7 effects in a second.
- **The link held:** S's link to H never dropped, and every viewer was charged exactly for what fired.

Without the cap, with S's fnn limit cut to a tenth (40 messages at once, 20 a second): `pnpm drill:overflow --control`.
- Bursts of 4, 8 and 16 taps went through. A burst of 32 made S drop H once.
- The link was back 2.0 s later, and H's channel to S stayed open.
- All 32 taps ended fired (29) or released (3), with nothing stuck. There was one drop and no ban.
- Scaled to fnn's default limit, that is between 160 and 320 taps arriving together. The cap lets 16 through at once.

**Check.** Relay health `admission.streamerTapsRefused`. If it climbs during every stream, the streamer is more popular than 4 effects a second. Raise the agent's `limits.firesPerSecond` and the relay's `streamerTapsPerSecond` together. Past about 20 a second, also raise `peer_message_policy` on S.

## A viewer's channel was force-closed

Whoever closed it, the viewer's share is recovered by W and returned to the lock their wallet registered.

1. W sees the commitment transaction on chain and settles the viewer's share to W's own lock, after the commitment delay.
2. The watch proxy's sweep finds W's settlement, matches it to the viewer by the channel's funding keys, and pays it to the viewer's lock, less the transaction fees.
3. `/sweeps` and the viewer's own health URL (`recovered`) show it.

Measured: `pnpm drill:wipe` (storage wiped, H force-closes). Settled and returned about 20 s after the close on devnet, and the viewer lost under 0.0001 CKB to fees.

**If `sweep.held` is not 0.** W settled a channel the sweep won't return by itself. `GET /sweeps` says which and why:
- **No owner:** the proxy has no owner for the channel. It was never registered through the proxy (registered with W directly, or before the proxy existed).
- **An unknown token:** the channel is in a token whose script the sweep doesn't know. On a dev chain, set `sweep.xudt` to the token's code cell; testnet and mainnet know xUDT.

The settlement stays in W's lock. Look up the channel's funding keys in the proxy's journal and on H, and pay the viewer by hand. There is no tool for this yet. A channel in test-USD is returned like a CKB one, as a token cell carrying the CKB owed.

**If `sweep.lastError` stays set.** Usually the CKB node is unreachable, or W's float is empty. The sweep pays its fees from W's own cells, and keeps the float split into cells of about `floatCellCkb`. Top up W's lock if its balance is under a few hundred CKB.

## W is down, or the watch proxy restarted

**W down.** The proxy keeps taking each viewer's updates, writes them to its journal, and answers. It forwards them when W is back, in order. Viewers notice nothing.
- Check: proxy health `upstream` goes back to `"up"`, and `queued` drains to 0.

**Proxy restarted.** Every viewer's socket to it is gone, and fiber-js never reopens one. The proxy has a new `bootId`, so each page:
1. pauses paid taps ("Reconnecting your wallet's protection…");
2. stops and starts its node with the same keys and data, which re-registers everything with W;
3. resumes.
- Measured in `pnpm e2e:browser` step 9: protection back in about 4 s.

**Proxy unreachable when a page loads.** The page doesn't start its node until the proxy answers, and says protection is offline.

## A channel open is stuck

- **Unsigned opens** (the viewer's page went away before the treasury signed): the relay abandons them on H after `accept.staleOpenMs` (6 min). Nothing was spent.
- **A treasury-signed funding transaction that never reached the chain:** after `treasury.signedTtlMs` the relay spends that slot's cells to a fresh output ("rotating"), so the old signature can never be used. The viewer's grant shows `cancelled`, and they can ask again.
- **By hand**, if one is still listed: `abandon_channel` on H for a channel in `NegotiatingFunding`, `CollaboratingFundingTx` or `SigningCommitment`. These states cannot have a funding transaction on chain. Never abandon a channel past `SigningCommitment`.
- **"…'s feature not found, waiting for peer to send Init message"** in a viewer node's log: it asked to open before the hub's Init message arrived, which over a slow link can be a few hundred milliseconds after the connection is up. The viewer asks again for up to 15 s, so this is harmless unless it lasts that long, which means the connection to H isn't really up.

## Viewers' pages hidden or frozen (fnn #1791)

fnn force-closes a channel when an update to it goes unanswered for 30 s, and the clock keeps running while the peer is away. A phone freezes a hidden page, node and all. Two defences, both measured by `pnpm drill:hide`:

1. **The page leaves the hub when hidden**, once nothing of its own is in flight (at most 5 s), and comes back when shown. Updates for it wait at H with no clock running. Drill: left in 24 ms. The channel was still open 40 s after the goal hit, and the pledge was charged 1 s after the page came back.
2. **The relay drops quiet nodes.** A page that says nothing for 30 s (`presence.staleMs`) has its node disconnected by H. Pledgers' nodes are also checked right before a goal is counted. Drill: dropped 32.5 to 33 s after the page froze; it redialled on its own 2 to 5 s after thawing, and was charged.

Without either (`pnpm drill:hide --control`), H force-closed the frozen viewer's channel **30.1 s** after settling the pledge to it. W then returned the viewer's balance.

**Check.** Relay health `presence.dropped` counts the drops. A rising count of force-closes on H with `#1791`-like timing (about 30 s after a settle) means pages are freezing without leaving: look at which browsers.

## Idle viewer channels

Safari deletes a site's storage after 7 days without a visit, and with it the wallet's side of the channel. Each open channel also holds 100 CKB of H's. The relay (`idle` config) therefore:
- **cooperatively closes** a channel nobody paid over for 5 days, if the viewer's node is connected. The balance goes straight to the viewer's wallet;
- **force-closes** a channel whose viewer hasn't been seen for 7 days (no payment, no page on screen). W returns their share as above;
- **never** closes a channel with a payment in flight;
- **without a watchtower configured**, doesn't force-close. It logs once per channel instead, because the share would wait for a node that may never come back.

**Check.** Relay health `idle.coopClosed`, `idle.forceClosed`, `idle.failed`. A viewer whose channel was closed sees the page go back to setup, with their money in the wallet.

## A viewer's wallet on another device

A viewer whose passkey synced to a new phone or computer opens the same wallet there, with a node of its own. The pay page lists the channel the other device holds, and "Bring it here" asks the relay to have H close it (`services/relay/src/devices.ts`):
- **the other device online:** H closes cooperatively with it, and the money reaches the wallet's address in seconds;
- **offline, with a watchtower configured:** H force-closes, and W returns the viewer's share after the commitment delay (one epoch, about 4 hours on testnet), as for idle channels;
- **offline, without a watchtower:** refused (409); the viewer withdraws from the other device;
- **a payment pending on that channel:** refused (409) for now; the page says to try again in a minute.

The money only goes to the lock the wallet set when it opened the channel. A node counts as the viewer's only if it signed for them at sign-in, so nobody can have H close a channel that isn't theirs.

**Check.** Relay health `devices.coopClosed`, `devices.forceClosed`, `devices.refused`, `devices.failed`. A climbing `failed` means H's `shutdown_channel` is erroring: read the relay's log for "couldn't close a viewer's channel on their other device".

## Inviting a streamer

With the relay's invite token (`CROWDCUE_INVITE_TOKEN` on the hub), nothing restarts:

1. Put the token in your environment without typing it into a command (`read -rs CROWDCUE_INVITE_TOKEN && export CROWDCUE_INVITE_TOKEN`, then paste it), so it stays out of shell history. Then `pnpm invite add <slug> --name "Their name" --relay https://<hub>`. A slug is 3 to 32 characters: a to z, 0 to 9 and `-`. The relay makes the streamer's relay token, keeps only its hash, and takes their agent at once. The hub and every other stream carry on.
2. Send the streamer what it prints (slug, name, relay token) privately, with the [Railway template](https://railway.com/deploy/MxXpWD). For Compose or another hub, it also prints the relay's agent address and the hub's key. The token is shown this once; if it is lost, revoke the slug and invite them under another.
3. **Check:** `pnpm invite list --relay …` shows them online once their node is up. `/api/health` lists `streamers.<slug>`. Its `hubChannel` reads `"wallet_empty"` until the node has CKB (see the next section), then `"ready"`.
4. **Taking one away:** `pnpm invite revoke <slug> --relay …` disconnects their node and refuses it from then on. The slug is never given to anyone else, because viewers' pages and the goal record know it. Their session stays until the relay next restarts, so taps in flight still end.

Invites are kept in the relay's data folder (`relay-state.json`) and survive restarts. A relay without a data folder says so, and forgets them when it stops.

**Without the invite token:** add `slug:token` to the relay's `CROWDCUE_STREAMERS` (`openssl rand -hex 24` makes a token), comma-separated after the others. On Railway, pipe the whole value into `railway variable set CROWDCUE_STREAMERS --stdin`, so the tokens stay out of your shell's history. Setting it redeploys the hub, which stops every stream's taps while fnn restarts. A streamer in the config can't be revoked with `pnpm invite`; remove them there.

`pnpm e2e:template` runs the steps from the template on, and checks each one.

## A new streamer's hub channel doesn't open

To accept the hub's channel, the streamer's node puts in 100 CKB of its own (181 for a token channel), and it needs a change cell of at least 61 CKB. A new node's wallet is empty, so the relay waits until the node's plain cells hold 161 CKB before it opens.
- **Check:**
  - in the streamer's studio, Setup says "Node wallet: … send at least X CKB more to your node's address", and Hub channel says "none yet: your node needs CKB to accept it";
  - `/api/health` shows `streamers.<slug>.hubChannel` as `"wallet_empty"`;
  - the relay's log says "not opening the hub's channel to this streamer yet: its node's wallet can't pay its side", once until the shortage ends.
- **With start-up grants on** (`treasury.streamerGrant` above 0), the treasury sends the grant when the streamer's agent first connects:
  - the agent's log says "the operator is sending this node a start-up grant", then "the operator's start-up grant is in this node's wallet". `treasury.streamerGrants` in `/api/health` counts the grants sent;
  - a grant waits while a slot top-up is in flight, and while the treasury is short (see "The treasury runs dry");
  - a grant not on chain 10 minutes after it was sent is sent again;
  - each streamer gets one grant, ever. To give more, send CKB by hand to the node's address, which the studio shows.
- **Without grants**, the streamer sends at least the amount the studio shows to that address. On testnet, use the faucet.
- **Once the money is on chain**, the relay opens the channel at its next check of the route, within 30 s. The agent's log says "accepted the hub's channel".
- **The wallet check needs `hub.ckbRpcUrl`** in the relay's config. Without it, or when the read fails, the relay opens anyway. An empty node then can't accept, and the agent logs "accept_channel failed".

## The hub's channel to a streamer runs low

Every tap moves the hub's CKB to the streamer's side of their channel for good. Below 30% free (`hub.streamerChannel.refillBelowPercent`), the relay opens a new channel beside the old one, then closes the old one once nothing is in flight on it. The streamer's takings go on chain at their node's lock.
- **Check:** `/api/health`:
  - `hub.streamerRefills` and `hub.streamerDrainedClosed` count up together;
  - `streamers.<slug>.hubChannel` stays `"ready"` throughout.
- **If no new channel opens:** the hub's wallet lacks `fundingAmount` plus fees. The log says "couldn't top up the hub's channel to a streamer". Send CKB to the hub's address; the next check (every 30 s) opens it.
- **If the old channel never closes:** something is still held on it, such as a goal's pledges or a message waiting for approval. It closes once those end.
- **A token (UDT) channel** is not topped up automatically. The relay logs "the hub's token channel to this streamer is running low; open another by hand" once.

## The treasury runs dry

The relay tops up its funding slots from the treasury key. When it can't, it logs the error once, `treasury.slotsFunded` in `/api/health` falls to 0, and channels can't be funded until it can. Viewers who fund their own channel are not affected.
- Fix: send CKB to the treasury address. The next pass (every few seconds) refills the slots.
- **Token slots** (`treasury.udt`): `treasury.token` in `/api/health` shows the treasury's own token balance, the token slots ready, and any problem ("couldn't top the token slots up"). Out of the token, the CKB slots carry on, and viewers of a dollar streamer can still bring their own. Fix: send the token to the treasury address; it tries again within 5 minutes. A token slot needs 244 CKB besides its $20: send CKB too if `treasury.slotsFunded` is fine but `treasury.token.slotsFunded` stays at 0.

## The hub runs short of cells

Each accept ties up one of H's cells until the viewer's funding transaction confirms, so H accepts at most as many opens at once as it has cells of `hub.minCellCkb` (200 CKB). `hub.heldBackForCells` in `/api/health` counts opens that waited for one.
- **By itself,** with `treasury.hubFloat.cells` set (`CROWDCUE_HUB_FLOAT_CELLS` on the hosted hub): the treasury pays H's lock the missing cells in its next transaction. `treasury.hubFloat` shows the target, H's last count and any problem; `treasury.hubFloatCells` counts the cells sent.
- **"the treasury can't spare … CKB for another of the hub's cells"**: it keeps enough to refill every slot once. Send CKB to the treasury address.
- **By hand:** `pnpm testnet:split-hub [cells] [CKB each]` splits H's own wallet, and also gathers its small leftover cells (the 100 CKB each closed channel returns). It needs H's key, so it runs from the operator's machine, never from the relay.

## The streamer can't get into the studio

The studio is at `/studio/` on the streamer's agent. Its passkeys, and the dock link's generation, are in `studio.json` in the agent's data folder.
- **Every passkey device is lost.** Sign in with the setup code, press "Add a passkey here", then remove the old passkey under "Devices and links". The setup code is the agent's `goals.controlToken`, or `overlay.token` if that isn't set. In the container, those are `CROWDCUE_CONTROL_TOKEN` and `CROWDCUE_OVERLAY_TOKEN`.
- **One device is lost.** From another signed-in device, remove its passkey. Its sessions end at once.
- **The setup code leaked.** Set a new `goals.controlToken` in the agent's config, or a new `CROWDCUE_CONTROL_TOKEN` on the container, and restart. Sessions opened with the old code end; passkey sessions stay. Prefer the control token to changing the overlay token, which would also change the overlay's URL in OBS.
- **The dock link leaked.** Press "New link" in the studio and paste it into OBS (Docks > Custom Browser Docks). The old dock says the link no longer works.
- **Start over.** Stop the agent, delete `studio.json`, start it. Every passkey, session and dock link ends, and the studio asks for the setup code again.
- **"This browser can't use passkeys on this address."** WebAuthn needs a domain name. Open the studio as `localhost` or by the agent's domain, not by IP address, or use the setup code.
- **"Too many tries."** The agent takes 30 sign-in attempts a minute, from everyone together. Wait a minute.

## An effect doesn't behave after the streamer edited it

The studio's effect editor saves the streamer's list as `effects.json` in the agent's data folder. While that file is there, the agent uses it instead of the effects in its config file.
- **Find out why an effect doesn't fire.** Press its Test button in the studio or the dock. It fires the effect on the overlay with no payment and says what happened, for example "Didn't fire: Your model has no such hotkey". Fix that in VTube Studio, OBS or the game, then test again.
- **Go back to the config file's effects.** In the editor, press "Use the config file's". Or stop the agent, delete `effects.json`, and start it.
- **The agent logs "the effects saved by the studio don't check out; using the config file's".** The file was edited by hand, or a song's file left the music folder. The agent runs on the config file's list. Open the editor, fix what it lists, and save again.
- **"… fires when … ends, so it can't be removed yet."** A running goal or vote will fire that effect. End or call off the goal, then save.
- **Viewers see "The streamer just changed this effect's price".** That is expected right after a price change: the page fetches the new list and the viewer taps again at the new price.

## A Streamer.bot effect is greyed out or released

The overlay's setup text, shown only off air, says what it sees; the studio's Setup panel has a "Streamer.bot" line too.
- **"Looking for Streamer.bot on ws://127.0.0.1:8080/ …"** (reason `sb_offline`). In Streamer.bot, Servers/Clients › WebSocket Server: start the server, and tick auto-start. If it listens elsewhere, add `&sb=ws://host:port/` to the overlay's URL.
- **"Streamer.bot wants a password" or "refused the password"** (`sb_unauthenticated`). Copy the password from the same window into the overlay URL as `#sbPassword=…` (`&sbPassword=…` if the URL already has a `#`). The overlay retries a refused password every 30 s.
- **"Streamer.bot has no action turned on for these: …"** (`sb_not_found`). The effect names an action Streamer.bot doesn't have, or has turned off. Names must match exactly, group aside. The overlay reads the list every 30 s, so a fix shows within that.
- **Released as `sb_error`.** Streamer.bot refused the request or didn't answer within the effect's budget (at most 4 s). An action turned off less than 30 s ago also ends here, once.
- **Charged, but nothing happened on stream.** A Streamer.bot effect is charged once Streamer.bot takes the request; a sub-action that fails inside Streamer.bot (VNyan closed, say) isn't seen. Check Streamer.bot's action history and log. The studio's Test button runs the action with no payment.
- **Set a password and turn on Enforce.** Without it, any page in a browser on that machine can ask Streamer.bot to run the same actions without paying.

## The streamer ended the stream, or cashed out

"End stream" (studio or dock) is recorded in `stream.json` in the agent's data folder. Until "Go live", viewers' pages say "The stream has ended", taps are refused, and the relay leaves the hub's channels to the streamer alone. A restarted agent stays ended.
- **"Close or call off … first."** End stream waits for open goals and votes. Close one (charged if it hit) or call it off (every pledge released), then end.
- **It stays "Ending the stream".** A tap is still firing, or being settled. It ends within the ack timeout (10 s). If it doesn't, check `/health` for taps stuck in `firing` and the agent's log.
- **Viewers still see "The stream has ended" after Go live.** Their pages poll; they update within a few seconds. If the relay says `paused: "starting"` instead, see the next point.
- **After Go live it stays "Getting ready…".** After a cash-out the hub has to open a new channel to the streamer's node, and the node must accept it, which puts 100 CKB of its own in (181 for a token channel).
  - The agent's log says "accepted the hub's channel" once it does.
  - If the cash-out went to another address, the node's own address may be empty: send it CKB (the studio shows the address under Cash out).
  - The relay's log says why it isn't opening, as for "The hub's channel to a streamer runs low".
- **A cash-out channel says "Didn't close".** fnn refused the close, with the reason shown, most often because the hub wasn't connected. Wait until the Setup panel shows the relay and the hub connected, then press Cash out again. Only ready channels are closed, so a retry never closes one twice.
- **"Closing" for more than a few minutes.** A cooperative close needs both nodes online to sign. Check the hub is up. The agent never force-closes from the studio; if the hub is gone for good, close it by hand on S (`shutdown_channel` with `force: true`) and wait out the delay.

## The streamer's container

The streamer's node is one container: fnn and the agent, on the volume at `/data`. Its setup is in [infra/streamer/README.md](../infra/streamer/README.md).
- **"accept_channel failed … No channel with temp id" right after "accepted the hub's channel"** (image 0.1.0). fnn renames a channel when it is accepted, and the agent tried to accept it again under its new id. fnn refuses that, and the channel opens as normal. The repo's agent no longer does it, and the next image picks that up.
- **It exits at once with code 64.** A variable is missing. The log names each one: the invite's values, the seed, the tokens, or `FIBER_SECRET_KEY_PASSWORD`.
- **It restarts over and over.** If either process exits, the entrypoint stops the other and exits, so read the log just before the "stopping" line:
  - "Secret key file error: decryption failed", then "fnn exited (1); stopping the agent": `FIBER_SECRET_KEY_PASSWORD` changed since the first start, and fnn can't open its key. Put the old one back;
  - the agent exits on a bad config. Its log says "agent failed to start", and names the setting.
- **The logs:** `docker compose logs -f node`, or the Railway service's deploy logs. The agent's lines are JSON. fnn's are its own multi-line format, without colour.
- **A clean stop:** on SIGTERM the log says "stopping: the agent finishes the taps in flight, then fnn stops", then "stopped". That takes up to 25 s with taps in flight, so give the container at least 40 s: Compose's `stop_grace_period` is set to that, and on Railway it is the draining seconds.
- **An update:** pull or rebuild the image and start it again on the same volume. The node, its channels, the studio's passkeys and the tap journal stay.
- **A backup:** stop the container, then copy the volume. Keep `CROWDCUE_SEED` and `FIBER_SECRET_KEY_PASSWORD` with it: the volume's key can't be opened without the password, and the seed is needed to settle taps that were held when it stopped.
- **Losing the volume** loses the node's channel state, and its key too unless the key came from `CKB_SECRET_KEY`. The streamer's side of their channels can be lost with them. Cash out before moving a node to another host, or move the volume with it.
- **A new address for the hub.** The agent dials the hub at the address the relay names (`hub.p2pAddress` in the relay's config). `CROWDCUE_HUB_P2P_ADDRESS` on the container overrides it.

## The chat bot

The chat bot runs in the streamer's agent. Its state is in the studio's **Chat bot** panel. Its Twitch and YouTube tokens are in `chat.json` in the agent's data folder. Kick's side runs on the relay (design §3), which keeps each streamer's Kick token in `relay-state.json` in its data folder.

**Setting up the apps (the operator, once).**
- **Twitch:** register an application in the Twitch developer console with client type **Public** (the device flow then needs no secret), and any redirect URL, for example `http://localhost`; it is never used. Give streamers the client id as `CROWDCUE_TWITCH_CLIENT_ID`. Twitch registers apps only for accounts with two-factor sign-in turned on.
- **YouTube:** in a Google Cloud project, enable the YouTube Data API v3 and set up the consent screen with the `youtube` scope.
  - On the **Branding** page, give the relay's address as the home page, `<publicUrl>/privacy` as the privacy policy, and the relay's domain as an authorized domain. Google won't publish an app with the `youtube` scope without them.
  - Set the publishing status to **In production**: while it is "Testing", Google's refresh tokens die after 7 days and the bot signs out.
  - Make an OAuth client of type **TVs and Limited Input devices**. Its id and secret are `CROWDCUE_YOUTUBE_CLIENT_ID` and `CROWDCUE_YOUTUBE_CLIENT_SECRET`. Google shows the secret only once, when the client is made: keep it then.
  - Until Google verifies the app, streamers see Google's "unverified app" warning, and at most 100 accounts can sign in.
  - The project has 10,000 units a day for every node together, and a 2-hour stream costs about 3,600 (design §3). Ask Google for more before several streamers use it, or have streamers use projects of their own.
- **Kick (on the relay):** create an app in Kick's developer settings. Kick asks for two-factor sign-in first.
  - Set its redirect URL to `<publicUrl>/kick/callback`, turn on webhooks, and set the webhook URL to `<publicUrl>/kick/webhook`. Both must be the relay's public HTTPS address (`CROWDCUE_PUBLIC_URL`), reachable from the internet.
  - Tick the scopes **Write to Chat feed** and **Subscribe to events** ("Read user information" is always on): `user:read chat:write events:subscribe`. The relay subscribes each connected streamer to `chat.message.sent` itself.
  - Give the relay the client id and secret as `CROWDCUE_KICK_CLIENT_ID` and `CROWDCUE_KICK_CLIENT_SECRET`. Streamers' nodes need nothing for Kick.

**Simulcasting.** A streamer who streams to Twitch and another platform at the same time ticks "I stream to Twitch and other platforms at the same time" in the Chat bot panel. Twitch's terms (§11) don't allow other platforms' chat activity on a Twitch stream that also goes elsewhere. Ticked, only names linked from Twitch show on stream, and the rest show as "a viewer". The studio's Taps panel still shows every name, so if the studio is ever on screen, turn stream-safe on: it shows every name as "a viewer". Untick the box for a stream on one platform.

**What the panel says.**
- **"Not offered on this node":** the platform's variables aren't set on the container.
- **Kick "Not offered by this stream's relay":** the relay has no Kick app (its two variables), or the agent hasn't reached the relay since it started.
- **"Signing in…" with a code:** the streamer types the code on the page shown, signed in as themselves. Do it off stream: whoever types the code first connects their own account. Stream-safe hides it.
  - "The code ran out: connect again": the code lasts 30 minutes (Twitch) or about as long (Google).
  - "You said no on Twitch's page": the streamer refused there.
  - **Kick shows a link, not a code:** "Open Kick", hidden while stream-safe is on, for the same reason. It lasts 10 minutes ("The link ran out: connect again"). After allowing Crowdcue on Kick's page, the streamer lands on a relay page saying "Kick is connected".
- **"Connecting…" for more than a minute:** the agent can't reach Twitch. Its log says "twitch chat subscription failed" with the status; it retries, backing off to 30 s.
- **"Twitch signed Crowdcue out", "Twitch withdrew Crowdcue's access", "Google signed Crowdcue out":** the streamer removed the app from their account, changed their password, or the refresh token expired. Press Connect again.
- **"Crowdcue's Twitch access can't read chat":** Twitch refused the subscription (403). Press Connect again; check the app wasn't changed.
- **Kick:**
  - **"Kick hasn't let Crowdcue read your chat yet":** Kick refused the relay's subscription, and the relay tries again every minute. Its log says "Kick refused a chat subscription" with Kick's error. Usually the app's webhook URL or `chat.message.sent` event isn't set up in Kick's developer settings.
  - **"Kick signed Crowdcue out", "Crowdcue's Kick access can't read and answer chat", "That Kick account was connected to another stream":** press Connect again. The last one means a second stream on this relay connected the same Kick channel; it answers to one stream at a time.
  - **"Connecting…" with a Kick account:** the agent's link to the relay is down, and Kick's chat reaches the agent only through it.
  - **Chat never arrives although the panel says "Reading chat":** look at the relay's health. `kick.badSignatures` growing means deliveries fail the signature check: someone else is posting to the webhook, or Kick changed how it signs. `kick.orphans` counts chat from channels nobody here has connected (a subscription left from before). The relay checks every subscription hourly and makes it again if Kick dropped it.
- **YouTube "Connected … reads chat once you're live there":** it looks for a live broadcast once a minute, only while the stream isn't ended and the overlay is connected. The YouTube stream must be live, not scheduled.
- **"YouTube's daily allowance is used up":** this node used its `dailyUnits` (default 4,000), or Google says the project's quota is gone. Chat is read again after midnight Pacific time. The count is in `chat.json`.

**Viewers' codes.**
- **The pay page has no "Your name on stream" card.** No chat is being read: the relay offers codes only while the agent reports a connected chat. Check the panel says "Answering !cue in your chat".
- **"That code didn't work."** The code ran out (10 minutes), was typed for another streamer, or was mistyped. After 5 wrong codes in 10 minutes a chatter is refused for the rest of the window ("too many codes").
- **"Names can't be linked right now."** The agent's link to the relay is down, or the relay didn't answer within 5 s. The relay's codes live in memory: after a relay restart, viewers get new ones.
- **A viewer's name is wrong on stream.** They unlink on the pay page, or link another chat account with a new code. A chat account belongs to one viewer per streamer: linking it from another wallet moves it.
- **The bot doesn't answer someone.** It answers each chatter at most once every 30 s, only `!cue` messages, and only in the streamer's own channel (not from other channels in a Twitch shared chat). The agent logs "twitch dropped a reply" with Twitch's reason when Twitch refuses a message.

**Disconnect** revokes the token at the platform and deletes it from `chat.json`. Deleting `chat.json` with the agent stopped does the same without revoking: remove the app from the account on the platform too. For Kick, Disconnect makes the relay end its subscription and revoke both tokens.

## The pilot report

The relay keeps an activity record in its data folder, `activity.jsonl`, one JSON line per event:
- a stream starting or stopping taking taps, with the unit its prices are in;
- a pay page loaded (once per address, streamer and day) and a viewer signing in (once per viewer and day);
- how each tap ended: free or paid, fired or not charged, and why;
- each viewer channel the hub accepts;
- how each goal ended: its mode, result, pledges, pledgers, what was charged, and any pledge left out of the record.

It holds no keys, addresses or names. A viewer is a keyed hash of their wallet's lock args (of their node's key until they sign in), and an address is a keyed hash too. Without a data folder there is no record. A write that fails is logged once a minute and never holds up a tap.

- **Reading it.** Set `CROWDCUE_PILOT_TOKEN` on the hub (24 characters or more; fnn never sees it). The relay then serves the record at `GET /api/pilot/activity`, to that token only. Then:
  ```sh
  CROWDCUE_PILOT_TOKEN=… pnpm pilot:report --from https://<hub> --builder demo,<the team's slugs> --exclude <pseudonyms> --letters docs/m7/letters.json
  ```
  It writes `docs/m7/pilot-report.md` and `.json`: the build plan's pilot targets (§8), each streamer's row, refundable against all-pay goals, and how each number is counted. `--from` also takes a copy of the file; `--since` and `--until` take dates.
- **What doesn't count.** `--builder` streams (the founder's own, the stage, dev, test and load-run streamers) are listed, not counted. `--exclude` drops the team's viewers and alt accounts everywhere. To find your own pseudonym, sign in on a pay page: the newest `signin` line in the record is yours.
- **Letters of intent** go in by hand, as a JSON list: `[{"from": "…", "date": "2027-01-20", "fee": "5%", "currency": "USD"}]`. Add `"builder": true` to the founder's own; it is shown and not counted.
- **Don't rotate the relay's secret during the pilot.** Pseudonyms are keyed with it: a new secret gives every viewer a new pseudonym, and a viewer who comes back counts as new.
- **Size.** About 200 bytes a tap. A load run through the hub adds a line for each of its taps; mark its streamers as builders.

## The hosted services (Railway)

The hosted deployment is one Railway project, CKB testnet, environment `production`: `hub` (H and the relay), `watchtower` (W and the watch proxy), and for load runs `load-1`…`load-5` (streamer images) and `wan-us`, `wan-eu`, `wan-asia` (viewer workers). Each service's settings are in its folder's README: [infra/hub](../infra/hub/README.md), [infra/watchtower](../infra/watchtower/README.md), [infra/streamer](../infra/streamer/README.md), [infra/loadgen](../infra/loadgen/README.md).

- **Deploying a change.** Upload only what `.dockerignore` lets into an image, so no key or local file goes with it: build that context into a folder (`printf 'FROM scratch\nCOPY . /\n' | docker build -q -f - --output type=local,dest=<dir> .`), then from that folder `railway up --detach -s <service> -m "<what changed>"`. An upload sometimes fails; run it again. A deploy is done when `railway deployment list -s <service> --json` shows `SUCCESS` for the newest one, not when the upload returns.
- **Settings live on the service.** Railway stopped reading `railway.json` on 2026-12-01: builder, Dockerfile path, healthcheck, volume, draining seconds and restart policy are set on each service. Set `PORT` as a variable on every service: Railway gives each one `PORT=8080`, which overrides the image's own.
- **Logs and load.** `railway logs -s <service> --since <ISO time> --json`; agents' and the relay's lines are JSON, and `"level":"anomaly"` is never expected. `railway metrics -s <service> --since <time> --cpu --memory --raw --json` gives 30-second samples.
- **How much one H carries.** Measured on a Railway volume with synced writes ([benchmarks.md](benchmarks.md)):
  - **2 taps a second** across all its streamers, for five minutes: inside every target.
  - **6 a second:** fnn stalled for 5 to 10 seconds at a time after two minutes, and taps waited up to 23 s.
  - **15 a second:** it carried about 8. Taps queued, and the relay refused them as `too_many_open` before any money moved.

  More load than a few busy streams needs another hub. In `railway logs -s hub`, a stall shows as fnn writing nothing for several seconds, followed by a burst of `WaitingTlcAck` errors.
- **Restarting H** stops taps for the few seconds fnn takes to start (see "H restarts or crashes"); viewers' and streamers' channels are kept. Don't redeploy H during a load run.
- **Funding H.** H funds its side of each viewer channel from one cell, so give it many cells (`pnpm --filter @crowdcue/loadgen send`, one output per `--to`). Its address is `hub.walletLockArgs` in `/api/health`.

## Running a capped mainnet stream

Real CKB. Only with the founder's yes, after the drills pass and counsel has reviewed it (the watchtower's hold on a force-closed balance included). What the caps do is in [design.md](design.md) §12.

1. **Try it on testnet first.** Set `CROWDCUE_REAL_MONEY=1` on a testnet hub, unset `CROWDCUE_TREASURY_KEY` and `CROWDCUE_FREE_TAPS`, and open the pay page: it should ask before anything else, and `/api/health` should show `realMoney`. Locally, `pnpm e2e:real-money` does the same on devnet B.
2. **A separate deployment.** Mainnet gets its own hub, watchtower and streamer node, never a testnet one switched over: their keys, stores and channels are per chain. Set `CROWDCUE_NETWORK=mainnet` and `CKB_RPC_URL` (a mainnet CKB node with the indexer that you trust; there is no default) on all three. Leave `CROWDCUE_TREASURY_KEY` and `CROWDCUE_FREE_TAPS` unset: the hub's config writer stops at start if either is set.
3. **The caps.** On the hub: `CROWDCUE_CAP_CHANNEL_CKB` (default 300), `CROWDCUE_CAP_PRICE_CKB` (20), `CROWDCUE_CAP_VIEWER_DAY_CKB` (60), `CROWDCUE_CAP_STREAMER_DAY_CKB` (1000). Keep the streamer's prices under the price cap, or those effects show as above the limit.
4. **Real CKB for the nodes.** H funds its side of each viewer channel (100 CKB each, plus fees) and the streamer channel; S puts 100 CKB into accepting H's channel and keeps a 61 CKB change cell; W needs a little for fees. Fund them from the founder's own wallet. Nothing here is given away, so nothing refills them by itself.
5. **On stream:** say it is real CKB, capped, for adults, and not offered in Indonesia, Nigeria or the Philippines; the pay page says the same before any money moves. Keep it short (one goal, a few effects) and watch `/api/health`: `realMoney.today`, `refusedViewer`, `refusedStreamer`, `hub.overCapRefused`.
6. **Afterwards:** end the stream and cash out (see "The streamer ended the stream, or cashed out"), report the stream separately from the testnet numbers (live-vs-mocked), and keep the caps' totals from `/api/status` with the report.

If anything looks wrong, pause the stream in the studio: new taps stop, and any tap whose effect doesn't fire is released, not charged.

## Secrets

- H, S and W keys live only where their nodes run (Railway variables for S0). In the streamer's container, fnn's key is on the volume, encrypted with `FIBER_SECRET_KEY_PASSWORD`. fnn never sees the agent's seed or tokens, and the agent never sees the key password. The watch proxy's sweep key comes from `CROWDCUE_WATCHTOWER_KEY`; that is W's key, so the proxy and W share one wallet.
- The relay's secret signs viewer sessions and H's goal counts, and keys the pseudonyms in the activity record. Rotating it signs every viewer out, changes the key H's counts are checked against, and gives every viewer a new pseudonym (see "The pilot report").
- `CROWDCUE_PILOT_TOKEN` reads the relay's activity record. `CROWDCUE_INVITE_TOKEN` adds and revokes streamers. Both are kept out of fnn's environment. The relay keeps only a hash of each invited streamer's relay token.
- `watchtower.secret`, shared by the relay and the watch proxy, keys each viewer's watch URL. Rotating it changes every URL: the proxy refuses the old ones, and pages pick up the new URL when they next sign in.
- The chat bot's Twitch and YouTube tokens are in `chat.json` on the streamer's volume, readable by the agent's user only, and never sent to the studio or the relay. `CROWDCUE_YOUTUBE_CLIENT_SECRET` is kept out of fnn's environment. The relay holds the chat-name links (which chat account is which viewer, per streamer). It also holds the Kick tokens of streamers who connected Kick, in `relay-state.json` (0600) in its data folder, and the Kick app's secret, `CROWDCUE_KICK_CLIENT_SECRET`.
- The studio's sessions are sealed with a key derived from the agent's seed; `studio.json` holds only public keys. The setup code is the agent's control token: keep it in the config, not on stream.
- Never paste a key into a log, an issue or a chat. `.devnet*/keys.json` and `.testnet/keys.json` are local test keys only.
