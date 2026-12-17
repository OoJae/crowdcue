# Crowdcue: decision document

*Prepared 9 Dec 2026. Sources: the research brief (wiyvv92l7), the six-judge simulated panel, and the red-team reports on F1, F2 and F5. Figures come from those sources. "(unverified)" marks claims nobody checked against a primary source, and "(assumption)" marks inputs the pilot must replace. As the founder asked, the submission deadline is ignored.*

---

## 1. Top five finalists

Composite = 0.40 × official average × 10 + 0.25 × first-place probability + 0.20 × share of judges' first picks + 0.15 × wow × 10. Six simulated judges scored every finalist.

| | Composite | Official avg | First picks | Panel P(1st) | Red-team P(1st) | Wow |
|---|---|---|---|---|---|---|
| F1 Crowdcue | 71.3 | 7.9 | 6 of 6 | 25.7% | 22% tech, 14% market | 8.8 |
| F5 Kibblecast | 44.4 | 7.0 | 0 | 11.3% | 8% tech; **killed** by market (5%) | 9.0 |
| F2 Gavel | 42.0 | 7.0 | 0 | 8.7% | 12% tech, 9% market | 7.9 |
| F3 Heard | 40.5 | 7.1 | 0 | 8.5% | not red-teamed | 6.7 |
| F4 Slop Bond | 39.8 | 6.8 | 0 | 8.7% | not red-teamed | 7.0 |

**No swap.** The market red team killed Kibblecast. The next finalists, Matchpot (37.9) and Tally (37.6), have the same weak demand evidence, and several judges called each of them a feature of Crowdcue. Swapping one in would not add a viable option, so Kibblecast stays on the list with its verdict.

### F1 Crowdcue
- **One-liner:** viewers approve a budget once, then pay per tap to fire effects on a streamer's overlay or VTuber model. They also back crowd goals that charge them only if the goal is hit. Everything settles over Fiber to the streamer's own node.
- **Target user:** VTubers and indie streamers averaging about 5-100 viewers who already run viewer-triggered effects, plus their regular viewers.
- **Fiber mechanic:** each effect is one invoice issued by the streamer's node and paid many-to-one through the team hub. Each pledge is one hold invoice, settled if the goal is met and cancelled if it is missed.
- **Why it could win:** every judge picked it first. It scores highest on Fiber relevance (9.1), technical soundness (8.3) and wow (8.8). GitHub and Nervos Talk searches on 9 Dec found no visible entry in its category. Its loop is sub-second, many-to-one and conditional at once, which answers quake's "when and why Fiber" and RetricSu's interest in creator control.
- **Why it might not:** market viability is only 6.1. Crowd Control already sells cross-platform effects and has a refund button. Twitch's Piñatas (7 Dec) are all-pay, and nothing shows crowds want refunds. Test money cannot prove willingness to pay. Fees come to about $1.50 per streamer-month. The build is broad, mobile viewers run into #1791, and a private rival is likely.

### F5 Kibblecast
- **One-liner:** viewers pay per portion on a rescue's feeder cam. A hold invoice on the rescue's Raspberry Pi settles only when the feeder's sensor confirms the drop, and a jam releases it.
- **Target user:** small rescues with cams, and Western feeder-cam fans (DeMiaowa Discord, 13,657 members).
- **Fiber mechanic:** a device-settled hold invoice for each portion, with one TLC per feeder.
- **Why it could win:** the most memorable demo (wow 9.0), and short holds avoid Fiber's fragile paths.
- **Why it might not:** the market red team killed it. Feeding is mostly free or ad-funded: about 60 of 500 recent US Purrrr reviews mention free coins or ads, and feed-the.cat is free. It is not first: Purrrr sells a $438 feeder into the US, UK, EU and Australia, and Lightning Cats and Pollofeed did paid feeding over Lightning. toastmanAu's Pi-plus-fnn outlet already holds the hardware slot in this hackathon. It also needs hardware and animals, which an online-only founder cannot supply.

### F2 Gavel
- **One-liner:** auctions where every bid is money held in the bidder's own channel. An outbid bid is released in about a second, and the artist is paid first at the hammer.
- **Target user:** adopt and YCH artists and their bidders, plus CKB DOB creators on mainnet.
- **Fiber mechanic:** one hub-terminated hold invoice per bid, using hashes the artist supplies. Outbid holds are cancelled. The artist is paid first on the same hash. An optional DOB is delivered through a CKB HTLC under the winning hash.
- **Why it could win:** it is the most CKB-native finalist (payment for a cell, atomically) and has a real mainnet CKB track.
- **Why it might not:** BidLock is a visible entry with the same mechanic, and judges penalise overlap. YCH.Commishes rules ban NFTs and on-site advertising. A 9 Dec snapshot showed a median of 2 bids and 1.5 unique bidders per auction. VGen lists auctions on its roadmap. The tech red team found three breaks: random expiry padding voids its lock bounds, external funding cannot open one-way channels, and synced passkeys break the channel state across devices.

### F3 Heard
- **One-liner:** a musician's review fee stays held in their own channel and settles only when the track is played or reviewed. Unreached tracks are released as money, not platform credit.
- **Target user:** music-review stream hosts who sell $5-20 skips over CashApp, Venmo or TikTok gifts, async curators, and producers.
- **Fiber mechanic:** one hub-terminated hold per submission, using hashes the reviewer generates. The reviewer is paid first on the same hash, under Fiber's cross-chain-hub (CCH) rule that the outgoing leg gets at most half the incoming leg's remaining time. Ending the stream releases every unplayed track.
- **Why it could win:** it has the cleanest trust design in the set, every payment is a single hop, no music entry is visible, and hosts have a concrete pain (matching CashApp names to queue entries by hand).
- **Why it might not:** the "heard" trigger is attested by the operator and can be faked. Incumbents rate 4.2 on Trustpilot and already refund in credits. The market is about $16-35M a year in fees (estimate). It carries pay-to-play stigma. It has not been red-teamed, so the expiry-padding flaw found in F1, F2 and F5 almost certainly applies to it too.

### F4 Slop Bond
- **One-liner:** unknown reporters to an open-source security inbox lock a small refundable bond. A good-faith report gets it back automatically, and only the maintainer's key can forfeit it, to a named charity.
- **Target user:** OSS maintainers and security teams, and the people who report to them.
- **Fiber mechanic:** one hold invoice per report, using hashes the maintainer holds. A refund is a cancel. accept_channel limits cap each reporter's concurrent bonds.
- **Why it could win:** it has the most acute verified pain. GitHub private vulnerability reports reached 85,520 in Jan-Aug 2026, 8.4 times the 2025 total, with 40,440 awaiting triage. Cantina, HackenProof and Immunefi already charge deposits.
- **Why it might not:** curl's maintainer calls refundable fees hostile. Testnet cannot show deterrence. Reporters need a funded Fiber wallet and there is no ramp. Bonds held for days rely on Fiber's least-tested paths. One judge asked "why not L1". It has not been red-teamed.

---

## 2. The champion: Crowdcue

**Decision: build Crowdcue.**

- **Panel.** Crowdcue was the first pick of all six judges, and its composite of 71.3 is 27 points ahead of the next finalist. Past panels tallied each judge's picks, and Clasp won because "more judges pointed to" it. Crowdcue is the only finalist any judge named first.
- **Red team.** Both lenses returned "survives with changes" with no fatal flaw. Its revised first-place probability (22% tech, 14% market) still beats every alternative: Gavel 12%/9%, Kibblecast 8%/5% and killed. The red team found real errors, but they change the design (section 3), not the choice:
  - the hub could charge a failed pool on its own;
  - random expiry padding stretches pledge locks from hours to days;
  - the streamer's home link is fragile;
  - the hub cannot accept a viewer's channel without putting in its own reserve;
  - the "cheap taps" thesis is contradicted by Twitch switching off Combos.
- **Crowding.** It is the only finalist in a category with no visible entry. Five ideation lenses converged on it, so assume a private rival, and win on depth: measured WAN data, real streams and a pool trust design that can be checked.
- **Regulation.** It is non-custodial and non-wagering (no payout to participants, no element of chance). Indonesia is excluded, Nigeria needs a licensed partner, and testnet is the default.
- **Fiber limits.** Effects are small and many-to-one, and goals resolve within minutes, inside the 125-TLC cap. The largest exposure is force-closes from #1791 (mobile app switches) and from streamer-link drops. Both are mitigated, counted and disclosed below.
- **Founder fit.** Every recruiting channel is online (VTube Studio HQ, 33,349 members; Streamer.bot, 32,001; Crowd Control, 74,147). Build capacity is not the constraint. The one gap is credibility with streamers, so recruit a VTuber community lead first.

**What the red team changed:**
- Lead with refundable crowd goals and settlement to the streamer's own node.
- Streamers set their own prices (about 25¢-$5).
- The streamer's node decides each pool's outcome, and the hub publishes its own count of the pledges.
- Pin `tlc_expiry_limit` on every payment.
- Run the streamer's node on an always-on host, and use a zero-install OBS browser source on the streaming PC.
- Run the pilot desktop-first.
- Treat refundability as an experiment, not an assumption.

**Fallback: Heard (F3).** Gavel scores 1.5 points higher, but it faces a visible entry with the same mechanic, and its beachhead venue bans NFTs and on-site advertising in its written rules. Heard reuses most of what Crowdcue builds: the hub, the passkey wallet, the hold-invoice engine, the OBS overlay, the Streamer.bot hotkeys and the streamer-community recruiting. Its payouts are single-hop to reviewers who are online at the moment of review, so it does not need an always-on receiver node. Give Heard its own red-team pass before switching.

**Switch triggers (any one):**
1. Fewer than 3 of 40 contacted streamers agree to a pilot stream, or VTuber communities reject the tool as crypto.
2. No pilot streamer will run an always-on node, and the zero-install receiver spike (fiber-js in an OBS dock) fails.
3. A public entry appears with a working, measured Fiber stream-effects loop that is more complete than ours.
4. After two sessions with at least 6 streamers, fewer than 15% of session-1 tappers come back unprompted, and streamers prefer all-pay goals.

These are not triggers:
- one-way last-hop forwarding failing (the fallback is a two-way streamer channel);
- mobile force-closes alone (Heard's live mode has the same exposure, and the answer is desktop-first).

---

## 3. Champion blueprint

### a. Positioning

**Name:** Crowdcue.

**One-liner:** "Crowd goals your chat pays for only if they hit, plus paid on-stream effects, settled over Fiber straight to the streamer's own node."

**The problem, in the words we expect from streamers.** This is a hypothesis; no streamer has been interviewed yet, so replace it with pilot quotes: "My regulars want to make things happen on stream and push goals together. Bits only work on Twitch, and a big slice of what viewers pay never reaches me. Payouts wait for a threshold, a disputed tip costs me $15, and when a goal falls short, everyone's money is gone anyway."

**Evidence.**

Demand:
- Crowd Control reports 10M effects and 70K users at an 80:20 split (self-reported).
- One Twitch Custom Power-up priced at 1,000 Bits was redeemed 8 times in a single stream.
- Twitch says more than a third of viewer spending goes to Hype Trains.
- Piñatas launched on 7 Dec, with about 50% more chat activity during a Piñata.

Cost:
- Viewers pay $1.40 per 100 Bits. The streamer gets $1.00 when Bits are cheered and $0.80 inside extensions.
- Sound Alerts Coins pay out only above $100.
- A Streamlabs chargeback costs the tip plus $15.

Counter-evidence we must answer:
- Twitch switched off Combos (tap-to-send) on 31 Mar 2026.
- Twitch removed Bits voting from Polls in Aug 2023.
- Piñatas are all-pay.
- Crowd Control already has an Interaction Portal, Global Coins, free coins each session, and a refund button for effects that didn't trigger.

**What holds as different:**
- Pledges are locked in the viewer's own channel until the streamer's node settles or cancels them, and cancelling costs nothing. They are not a revocable allowance or a custodial coin balance.
- Every action settles to the streamer's own node, with no payout threshold and no chargebacks.
- There is no on-chain fee or public record per tap.
- One viewer channel pays any Crowdcue streamer.

**What we concede:**
- Base produces a block every 200 ms and offers Spend Permissions with real USDC.
- Lightning has hold invoices and real liquidity.
- Fiber's stable-unit advantage exists only on testnet today.

### b. Target users and the first 50

**Beachhead:** VTubers. Streams Charts counted fewer than 6,000 active livestreaming VTubers in Q1 2025. That is enough for a pilot and small as a market. Indie variety streamers who run effects come next.

**Communities:**
- Discord (invite API, 9 Dec): Crowd Control 74,147; VTube Studio HQ 33,349; Streamer.bot 32,001; Mix It Up 13,931; Lumia Stream 6,520.
- Reddit (unverified directory counts): r/vtubers about 86k, r/SmallStreamers about 46k.
- The VTube Studio README integrations table, which accepts pull requests.
- For a real-money stream: Nervos Talk and the Nervos Discord (about 10.6k), and Nostr/zap.stream streamers if we can reach them (unverified).

**Steps:**
1. Recruit the community lead first.
2. List 100 streamers who visibly run effects, and check their average viewers.
3. Get the overlay listed in VTube Studio's integrations table and contact plugin developers. Post only where the rules allow it, and avoid cold DMs: the red team found they read as scams.
4. Offer each streamer a custom effect, a 30-minute setup call, two testnet streams and one interview.
5. Before each stream, share a lobby link. During it, show a QR code on the overlay and run a `!cue` chat command.
6. Schedule pilot streams back to back and encourage raids between them.

**Funnel:** 40 contacted → 10 agree → 8 onboarded → 6 finish both sessions. At about 8 regulars each, that gives 50+ viewers.

**Distribution loop:**
- On-stream attribution ("@nick · Tomato").
- A viewer's wallet works on every Crowdcue stream, so raids carry viewers across.
- Goals recruit in chat.
- Published session numbers recruit the next streamer.

### c. Product scope, in build order

**Core loop. Every step must be real:**
1. Testnet hub, treasury, test-USD mint and public status page.
2. Streamer node:
   - a one-click deploy template (fnn 0.10.1 plus the cue agent) to an always-on host the streamer controls;
   - an OBS browser-source overlay that drives VTube Studio on localhost:8001;
   - an effect editor, health gating and cash-out.
3. Viewer pay page:
   - passkey sign-in, and a channel funded by the treasury through external funding;
   - budget approved once, with a live meter;
   - tap → invoice → pay → fire → receipt, plus withdraw.
4. Crowd goals:
   - one streamer-side hold invoice per pledge;
   - a goal engine with a hub-attested tally and a public log;
   - refundable and all-pay modes.
5. Reliability:
   - pinned expiries and event subscriptions;
   - #1791 handling;
   - a standalone watchtower for viewers, if the spike passes;
   - force-close counters and reconciliation on restart.
6. Evidence:
   - WAN benchmarks, failure drills and the dashboard;
   - a README tested from a fresh checkout;
   - the live-vs-mocked table and a runbook.

**Wow features, in order, each only once the core is solid:**

7. Sponsored first taps that fire while the first channel opens.
8. A 50-node WAN load harness with a live latency histogram, labelled synthetic.
9. Paid polls where only the winning side pays, kept only if the pilot shows uptake.
10. Pay-on-render premium effects: a hold settled only when the render is acknowledged (no novelty claim).
11. A game hook through Streamer.bot.
12. A capped mainnet CKB stream with crypto-native viewers.
13. A physical effect settled by a device sensor (Kibblecast's surviving beat), only if a partner streamer or sanctuary volunteers.

**Out of scope:** a Twitch Extension (Extension Guidelines 5.2 bar non-Bits commerce), a custodial "simple mode", TikTok, native mobile, the Hosted LSP and Lightning-in.

### d. User flows

**Viewer (payer):**
1. **Join** from the lobby link, the overlay QR or the `!cue` link. Watching needs no sign-in.
2. **Passkey.** Keys are derived in the browser, so there is nothing to write down.
3. **First taps.** Up to 5 sponsored taps, paid by the operator and labelled, fire immediately. Meanwhile the screen shows "Setting up your wallet, about 2 min" while the treasury funds the viewer's own channel in one transaction. Returning viewers reconnect in about 6 s (LessonFare's measurement).
4. **Approve once:** "Allow up to $5 for this stream." The viewer's own node enforces the cap, and the channel balance is the hard ceiling. The meter reads "Spent $1.25 · Held $0.50 in goals · $3.25 left". There is no per-tap prompt.
5. **Tap.** The button moves through "Firing…", then shows one of:
   - "Fired", with a short hash;
   - "Didn't go through, not charged";
   - "Checking…", resolved through get_payment.

   "Fired" appears only after the overlay confirms the effect and the viewer's channel has no pending TLCs. Taps pause while the page is hidden.
6. **Goals.** "Boss mode if $10 arrives in 3:00". Pledges are 25¢ to $2. Each shows "Held", then either "Charged, boss mode fired" or "Released, not charged". If the viewer left, the release applies when they return.
7. **Receipts.** Effects show amount, fee, hash, preimage and time. Pledges show hash and outcome, plus the preimage if charged. Sessions export as CSV or JSON, linked to the public goal log.
8. **Withdraw.** A cooperative close sends the balance to the viewer's own address, with an explorer link. Idle balances are withdrawn automatically after a set period (assumption: 14 days) to survive WebKit storage eviction.

Advanced mode shows the channel, route, fee and TLC expiries.

**Streamer (receiver):**
1. Sign up with a passkey, then deploy a node with one click to a cloud account in the streamer's own name, or to an always-on wired machine. Keys are generated on that host. The hub opens two one-way channels to it, one for effects and one for goals.
2. Paste the OBS browser-source URL and click Allow in VTube Studio. Nothing is installed on the streaming PC.
3. Configure each effect: price, cooldown, per-viewer limit and the VTube Studio item, hotkey or parameter. "Fire test" checks it.
4. Set up goals: target, window of up to 30 minutes, refundable or all-pay.
5. The live dashboard shows each effect (handle, effect, hash), the totals, and the health of the node, overlay, VTube Studio and hub link. It also counts force-closes. If the overlay or VTube Studio is down, the node stops issuing invoices and the pay page greys the effects out.
6. "End stream" stops issuing invoices and waits for in-flight payments to finish. Cash-out is a cooperative close to the streamer's address, after which the hub opens a fresh channel. A log maps each payment hash to its VOD timestamp.

**Operator:**
- Runs the hub, relay, treasury and mint.
- Runs a watchtower on a separate host.
- Runs the public dashboard.
- Accepts viewer channels manually, with grant limits per passkey, IP and day.
- Opens a new hub-to-streamer channel when the hub's side drops below 30%. There is no splicing.
- Co-signs each goal's outcome with its own pledge count.
- Earns a 5% forwarding fee.
- Runbooks cover force-close, a stuck channel open (#1785, #1560; abort by spending one of the funding inputs), hub restart and version pinning.

### e. Fiber architecture

**Topology.** Every node runs fnn 0.10.1 or fiber-js 0.10.1, pinned to an exact Docker digest. Nothing runs a v0.11 release candidate.

- **H (hub):** a public VPS.
  - P2P over WSS through nginx stream TLS, with worker_connections raised.
  - RPC on loopback, with Biscuit tokens if ever exposed.
  - `pubsub` enabled in `rpc.enabled_modules`.
  - Not announced, and does not dial public bootnodes, so random peers cannot take onboarding slots.
  - `store_sync_writes: true`.
- **S (streamer node):** fnn plus the cue agent on the always-on host.
  - `store_sync_writes: true`, with the built-in watchtower on.
  - The agent pushes "fire" events over an authenticated WebSocket to the OBS browser source, which calls VTube Studio locally.
- **V (viewer):** fiber-js in a Web Worker, on a pay page served with COOP/COEP headers.
  - Connects only to H, over WSS.
  - `standalone_watchtower_rpc_url` points at W (spike 9).
  - The pay page works as a phone or second-window remote, because COOP/COEP probably blocks embedding the stream player (unverified).
- **W (watchtower):** a separate host, process and key from H. It is ours in the pilot, disclosed as such.
- **T (treasury):** testnet CKB and the test-USD mint. It signs external funding only after checking the inputs, the funding output and the change.

**Channels and funding.**
- **V↔H** is a private two-way channel, opened with `open_channel_with_external_funding` (which has no `one_way` field in v0.10.1).
  - The treasury funds each concurrent open from its own pre-funded slot lock, so transaction builds cannot collide.
  - `shutdown_script` is a lock derived from the passkey alone, so funds can be recovered on any device.
  - The node identity uses the passkey plus a per-device salt, and the Web Locks API allows one node per browser profile.
  - Auto-accept is off. The relay calls `accept_channel` with the hub's required reserve (about 100 CKB, or the reserve CKB on a UDT channel) and `max_tlc_number_in_flight: 20` per viewer.
- **H→S** are two private one-way channels:
  - an **effects** channel, which also carries sponsored taps;
  - a **goals** channel, capped at 60 concurrent pledges, with more channels opened for bigger crowds.

  The hub fee is set to 50,000 millionths (5%) with `update_channel`. Spike 2 settles whether S can accept with an empty wallet; if not, the treasury grants S about 250 CKB and counts it in CAC. If one-way last-hop forwarding fails (spike 1), these become private two-way channels.

**Asset.** A self-minted test-USD xUDT with at least 6 decimals, whitelisted on H and S and in the fiber-js YAML config, and labelled mocked. UDT channels reserve 185 CKB per side (from the fiber.world guide; not re-verified). The fallback is CKB with a fixed display rate.

**Effects flow (one invoice per action).**
1. S's agent keeps a small batch of invoices per effect:
   `new_invoice {amount, currency Fibt, udt_type_script, hash_algorithm sha256, allow_trampoline_routing true, expiry 600 s, final_expiry_delta 4 h}`.
   v0.10.1 rejects hop hints on invoices created without trampoline routing allowed.
2. The relay hands V a fresh invoice plus a hop hint (H's pubkey, the effects channel outpoint, fee rate and `tlc_expiry_delta`, all read from H's `list_channels`).
3. V checks the invoice with `parse_invoice`: the payee must be S's pinned key and the amount must match. It runs `dry_run` after each reconnect, then calls:
   `send_payment {invoice, hop_hints, max_fee_rate 60, max_fee_amount ceil(5%)+1, tlc_expiry_limit 15 h}`.
   `timeout` does nothing in v0.10.1, so the app keeps its own timers.
4. S sees `PutCkbInvoiceStatus → Paid` through `subscribe_store_changes` and fires once per payment hash, recorded in a persisted set. A `get_invoice` sweep every 2 s catches missed events.
5. V polls its own `get_payment` with backoff until it reads Success (the preimage is the receipt) or Failed.

**Goals flow (the streamer's node decides).**
1. When a goal opens, S derives one preimage per pledge slot, P_i = HMAC-SHA256(seed, goal ‖ i), and for each pledge calls:
   `new_invoice {payment_hash H_i, amount tier, sha256, allow_trampoline_routing true, expiry goal_end + 2 min, final_expiry_delta 3 h}`.
2. V pays it through H, hinting the goals channel, with `tlc_expiry_limit 14 h`.
3. S marks the pledge Held when it reads Received. It cancels any pledge whose incoming TLC expiry, read from `pending_tlcs`, is later than now + 8 h, which catches clients that did not pin the limit.
4. H keeps its own count from the pending TLCs on the goals channel.
5. At the deadline, the relay first cleanly disconnects viewers who are hidden or whose heartbeat is stale.
6. S then calls `settle_invoice` on every pledge if Received pledges ≥ goal, or `cancel_invoice` on every pledge otherwise. Foreground viewers resolve within about a round trip. Disconnected viewers resolve when they reconnect.
7. S signs the outcome, H co-signs its own count, and the log publishes hashes, the two counts and the outcome. A settle against a count below the goal is visible to anyone. Settled pledgers also hold the preimage as proof.

This replaces the same-hash hub design, which the red team showed lets the hub settle a failed pool on its own.

**Expiry.** Route building adds k × 4 h of random padding, k ≥ 1, to every hop. Only `tlc_expiry_limit` bounds k, and it defaults to 14 days. The pinned limits above force k = 1, which gives these figures (derived by the red team from the v0.10.1 source; spike 7 confirms them):

| Payment | Viewer→hub TLC | Hub→streamer TLC | Backstops |
|---|---|---|---|
| Effect | ~12 h | ~8 h | H force-closes the effects channel ~5 h 20 m after an effect gets stuck (S offline mid-round) |
| Pledge | ~11 h | ~7 h | The app cancels at goal end (≤30 min). S's node fails an untouched pledge ~4 h 19 m after it arrives. If S is dead, H force-closes at ~4 h 20 m. If H is dead, V force-closes at ~8 h 20 m, then waits ~4 h |

Expiry paths are tested with the fiber repo's cfg(test) harness, plus one overnight run at release timings. A debug build cannot shrink the 4 h padding, so the earlier "test in seconds on a debug build" plan does not work. `tlc_expiry_delta` stays at the 4 h default, because routing skips channels with longer deltas (#1841).

**Events and polling.** Native nodes use `subscribe_store_changes`. That endpoint is undocumented, so a slow `get_invoice`/`get_payment` sweep runs as well. Browsers have no subscription and poll their own node. The relay keeps one RPC queue of at most 20 concurrent calls, because the RPC returns 429 above about 100 (#1742).

**Hub tuning and limits.**
- `max_inbound_peers` raised to about 512. It counts only peers without channels.
- `peer_message_policy` raised on both H and S to values set by the load test. The default allows about 36 payments/s per link, and 20 violations bring a 10-minute ban.
- Relay caps: 10 effects/s per streamer and 2/s per viewer.
- At most 60 pledges per goals channel, against the 125-TLC hard cap and the ~90-pending point where routing abandons a channel.

**Idempotency and failure handling.**

| Case | Handling |
|---|---|
| Duplicate fire | Effects are keyed by payment hash in a persisted set |
| Pledge states | OPEN → HELD → SETTLE_SENT or CANCEL_SENT → final state. These are one-way doors. `InvoiceAlreadyPaid` and `AlreadyCancelled` count as done |
| Restart (S or H) | Reconcile from `get_invoice` and `list_channels`. Before a planned restart, stop issuing invoices and wait for in-flight rounds to finish |
| Viewer tab hidden, app switch (#1791) | Heartbeat about every 1 s. On hide or a stale heartbeat, H calls `disconnect_peer` once no round is in flight, so later updates queue instead of starting the 30 s ack deadline. Screen Wake Lock while a tap is in flight. Desktop-first pilot. Phones only in a controlled demo segment. Force-closes counted on the dashboard |
| Streamer link cut | Always-on host, OS sleep blocked, two channels so one force-close does not stop the stream, "End stream" waits for quiescence |
| Unknown payment state | "Checking…" until `get_payment` returns a final state |
| Stuck external-funding open | Cannot be abandoned after submit. Abort by spending one of its inputs (runbook) |
| Force-close | Funds locked about 4 h, then returned on-chain to the passkey-derived address. Shown in the UI |

**Trust model (shown in the UI).**
- **Viewers.** Old channel states only favour the viewer, because payments flow toward H, so H gains nothing by broadcasting one. H can delay or censor payments. A settled pledger who never returns is force-closed by H about 8 h later. The watchtower is separate from H.
- **Streamers.** Old states favour H, so the streamer's always-on node and its built-in watchtower protect them. The streamer trusts their own hosting provider.
- **Goals.** The streamer decides the outcome, H publishes an independent count, and viewers keep the preimages.

### f. Live vs mocked

| Item | Status |
|---|---|
| Hub, streamer and viewer nodes; channel opens and closes (explorer links) | Live, testnet |
| One invoice per effect; effects fire only on Paid | Live |
| Pledges as real hold invoices, settled or cancelled; dual-signed goal log | Live |
| Receipts with hashes and preimages; dashboard computed from node RPC | Live |
| Failure drills against real nodes | Live |
| "Dollars" | Mocked: self-minted test-USD with no value (no mainnet stablecoin; RUSD faucet broken, #1826) |
| Viewer budgets and sponsored taps | Treasury test money, limited per passkey, IP and day; excluded from retention figures |
| 50-node load harness | Synthetic; reported separately from real viewers |
| Fiat ramps, price oracle | None |
| Capped mainnet CKB stream | Real money, if it runs; reported separately |

### g. Measurement plan

| Metric | Method | Target or publish |
|---|---|---|
| Tap-to-effect latency | WAN invoice payments, real viewers plus a harness in 2-3 regions, at least 1,000 taps | p50 ≤ 800 ms, p95 ≤ 2 s. Claim "under a second" only if measured |
| Payment success | Excluding user aborts | ≥ 99% |
| Goal resolution | Deadline to "Released" or "Charged", foreground vs reconnecting viewers | Publish both distributions |
| Throughput | (1) aggregate across 3+ streamer nodes; (2) single-link ceiling with raised limits and two channels | Burst curves, default vs tuned `peer_message_policy` |
| First channel open | One-transaction external funding, 20 opens | p50/p95 vs LessonFare's 120-140 s |
| Force-closes | Per 100 mobile app switches; per streamer-link cut | Counted and explained |
| Outage drills | Kill S's agent, restart H mid-goal, cut the streamer link for 20 s, hide a tab | Recovery time; stuck pledges = 0 |
| Hub load | CPU and RAM per peer; 429s; admission bans | Raw JSON in the repo |

### h. Day-1 spikes

| # | Spike | Pass, or fallback |
|---|---|---|
| 1 | Hop-hinted invoice payment V→H→S over a one-way H→S channel | 50/50 succeed; otherwise a two-way private H↔S channel |
| 2 | S accepts a one-way channel (CKB and UDT) with an empty wallet | Otherwise the treasury grants ~250 CKB |
| 3 | 10 concurrent treasury-funded opens using slot locks | No collisions; record time to ChannelReady |
| 4 | Real iOS Safari and Android Chrome: tap then immediate app switch; goal resolution with phones in the background | Force-close count over 100 events decides the phone scope |
| 5 | Cut the streamer link for 20 s mid-stream | Force-close behaviour, and stream continuity on the second channel |
| 6 | `subscribe_store_changes` delivery | Event latency and loss vs the sweep |
| 7 | 60 held pledges on one goals channel; cancel-all and settle-all; TLC expiries under the pinned limit (cfg(test) harness) | Timings, and confirmation of the expiry table |
| 8 | Test-USD whitelisted in fiber-js; 5% fee with `max_fee_rate 60` | Fee shown by `dry_run`; otherwise CKB |
| 9 | Standalone watchtower from fiber-js: CORS and per-user tokens | Otherwise disclose it and move it to the roadmap |
| 10 | OBS browser source → VTube Studio on Windows and macOS; fiber-js in an OBS dock | Zero-install overlay confirmed |
| 11 | WAN load: 50 headless nodes | Tuned limits and published curves |

### i. Demo video (3:45)

- **0:00-0:15. Cold open.** A pilot streamer's goal bar, "Boss mode: $10 in 3:00", stops at $8.60. At the deadline the dashboard counts 23 pledges released, and viewers' pay pages flip to "Released, not charged".
- **0:15-0:40. The problem.** A recorded clip of a pilot streamer in their own words, then a data card: Bits $1.40 → $0.80-$1.00, a $15 chargeback fee, payout floors, all-pay Piñatas.
- **0:40-1:10. Onboarding.**
  - Desktop: lobby, passkey, a sponsored tap fires while "Setting up your wallet" counts down.
  - Budget approved once, then the meter appears.
  - Advanced view: the funding transaction on the explorer.
- **1:10-1:45. Effects over WAN.**
  - Taps land on the VTuber model, and the overlay shows the handle and a short hash.
  - Clicking a hash shows Paid on the streamer's node, the route viewer → hub → streamer and the 5% fee.
  - A live p50/p95 histogram, with the synthetic panel labelled.
- **1:45-2:25. The goal hits (wow).**
  - The rerun crosses $10, all pledges settle at once and boss mode fires.
  - The streamer-signed outcome sits beside the hub's own count.
  - A card shows pilot results for refundable vs all-pay goals.
- **2:25-3:05. Failure and recovery.**
  - A viewer hides their tab mid-goal and is cleanly disconnected. The goal resolves, the viewer returns, the release applies, and the force-close counter stays at 0.
  - The streamer's agent is killed. Effects grey out, the agent restarts and reconciles, and the goal cancels at its deadline.
  - The hub restarts with goals in progress, and the reconciliation log scrolls.
- **3:05-3:35. Proof.**
  - Counters and explorer links.
  - The live-vs-mocked table.
  - Pilot numbers reported as x of y, and real-CKB stream numbers.
- **3:35-3:45.** Team and repo.

### j. Validation plan

**Sessions.** At least 6 streamers each run two testnet streams of 60 minutes or more, about a week apart, with no reminder to viewers before session 2.

**Experiment.** Alternate refundable and all-pay goals of equal size, and report for each:
- pledgers and amount pledged;
- completion rate;
- which format the streamer prefers.

**Targets:**
- At least 60 distinct viewers open the pay page.
- At least 40 tap.
- At least 25 fund a channel and make 3 or more taps of their own.
- At least 30% of session-1 tappers return unprompted in session 2.
- At least 10 goals, with a completion rate between 30% and 70%.
- Zero stuck pledges.

**Real-money signals:**
- At least 5 streamer letters of intent naming the fee and currency they would accept.
- A survey question: "Would you pay real cents for this?"
- One capped mainnet CKB stream with at least 15 paying viewers.

**Honest reporting:**
- Label all testnet engagement as funded by the treasury.
- Exclude sponsored taps from retention.
- Report the mobile vs desktop split and how many viewers needed a second device.
- Show how "not created for the demo" was checked: passkeys created through each streamer's link during their stream, matched against chat names the streamer confirms as regulars.
- Publish counts Dular-style (invited, answered, would use again), with consent.

### k. Go-to-market and business model

**Revenue:**
- A 5% hub forwarding fee on the hub-to-streamer channels. No custody is needed, and released pledges pay nothing. For comparison: Bits keep about 29% when cheered and about 43% inside extensions, Crowd Control keeps 20%, and TikTok about 50% (unofficial).
- Later, a Pro tier at about $5.99 a month (assumption).
- Real revenue depends on a mainnet stablecoin and a ramp.

**Unit economics (assumptions):**
- GMV per streamer-month: about $30 (3 paying viewers × $0.85 × 12 streams), giving $1.50 in fees.
- Adding 10% Pro attach brings this to about $2.10 a month, or about $38 over 18 months.

**CAC per streamer:**
- Sponsored taps for about 20 new viewers: $5-25, depending on prices.
- A treasury grant of about 250 CKB (about $0.33), if spike 2 requires it.
- Working capital in the hub's channels of about $30-50, recovered later.
- A hosting fee if we sponsor the streamer's node (assumption: about $5 a month).
- 30-45 minutes of concierge time.

**CKB locked per viewer:** the viewer's own 100-185 CKB reserve plus their budget, and the hub's matching reserve of about 100 CKB (about $0.13). Both come back when the channel closes.

LTV/CAC rises above 1 only with self-serve onboarding.

**Market size (bottom-up):**

| Level | Basis | Value |
|---|---|---|
| Beachhead | <6,000 VTubers × 10% × $30 × 12 | ~$216K GMV, ~$11K in fees a year |
| SAM | Crowd Control's 70K users (proxy) × $30 × 12 | ~$25M GMV, ~$1.26M in fees a year |
| SOM, 24-36 months after a stablecoin exists | 1,500 streamers | ~$38K a year |

The dossier's 1M-streamer TAM is dropped because it was not sourced. On its own this is a small business. The case rests on the mechanism and on expansion (a game-developer SDK, charity matching), which is untested.

### l. Regulatory posture and per-market switches

**Default:** testnet only, with no value at stake.

**Hard blockers avoided:**
- No promise of stable value on mainnet.
- Indonesia excluded (cash-out-able gifts and crypto payment are barred).
- Nigeria only through a CBN-licensed partner. The 5 Nov 2026 rules cover non-custodial routing, and we disclose that a hub able to delay payments may meet CBN's "Control" definition.
- The Philippines stays testnet-only while new licences are frozen.
- No wagering: goals and polls pay no participant and involve no chance.

**Switches:**
- Geo-gating plus self-declared country for funding, cash-out and real money.
- Goals and polls switchable per market.
- An 18+ attestation for funding. Twitch admits users from 13, so this excludes a share of the audience.
- Counsel review before any mainnet launch: US routing, and MiCA's non-custodial exclusion (recital not re-verified).

**Platforms:**
- Crowdcue runs as an OBS overlay plus an external pay page, not a Twitch Extension.
- Twitch's simulcast and branded-content rules, and Kick, YouTube and TikTok policies on crypto-funded overlays, are unverified. Check them before naming platforms in the pitch.
- YouTube's link policy bars uncertified gambling sites, so the design stays non-wagering.

### m. Team to recruit

1. **Streamer community lead and effect designer.** Ideally a small VTuber who builds or uses VTube Studio plugins. Owns recruiting, interviews and effect design. Where: VTube Studio HQ Discord, developers listed in the VTS integrations table, Streamer.bot Discord, r/vtubers.
2. **Fiber/Rust reliability engineer.** Owns hub operations, load tests, expiry tests and upstream issue reports. Where: people who reported or commented on #1791, #1615 and #1742; authors of the Infrastructure Hackathon winners (Clasp, fiber-forge, Fiber Test Lab, Lightr, Fiber LSP Kit); Nervos Talk.
3. **Motion and overlay artist** (Live2D, VTube Studio items, OBS). Where: VGen and Ko-fi commission listings, r/VirtualYoutubers.

A team of 2-4 qualifies for the Best Team prize ($1,000) and for post-hackathon support.

### n. Roadmap, gated on real dependencies

| Phase | Scope | Gate |
|---|---|---|
| 0 | Testnet core loop, pilot, benchmarks | Spikes 1-7 pass |
| 1 | 25 streamers; second hub; open effect SDK; viewer watchtower made robust | WAN p95 ≤ 2 s at 100+ concurrent viewers; ≥ 30% unprompted session-2 return |
| 2 | Capped mainnet CKB streams through our own mainnet WSS hub (mainnet bootnodes are TCP-only) | 30 days of mainnet stability; counsel review |
| 3 | USD mode; Lightning-in through a cWBTC hub | A mainnet stablecoin with Fiber liquidity, and a ramp that lists CKB or that stablecoin |
| 4 | Game-developer SDK, charity matching (Matchpot as a feature), platform partners | 500 active streamers |

**Watch list:** the v0.11 Hosted LSP leaving release candidate (offline receive for streamers, mobile payers), a fix for #1791, splicing or Loop In/Out (#1541).

### o. Judging-criteria map

| Criterion (panel score) | What lifts it to 8+ |
|---|---|
| Functional completeness (8.4) | The whole loop live on our own nodes, explorer links, the live-vs-mocked table |
| User flow (8.3) | Lobby plus sponsored taps hide the first open; budget approved once; plain-language states; desktop-first pilot |
| Fiber/CKB relevance (9.1) | Streamer-issued invoices, streamer-side hold pledges, many-to-one routing through the hub; burst data the core team does not yet have; an honest "why Fiber" section |
| Technical soundness (8.3) | Pinned expiries, event subscriptions, #1791 handling, force-close counts, separate watchtower, upstream issue reports |
| User friendliness (7.9) | Zero-install overlay, one-click streamer node, prices in dollars, simple and advanced modes; time-to-first-tap measured in usability sessions |
| Market viability (6.1) | Corrected competitor table; refundable-vs-all-pay results; letters of intent naming fee and currency; a real-CKB stream; small SOM stated plainly. This is the hardest criterion to lift: 8 needs a real-money signal |
| Documentation (8.4) | README tested from a fresh checkout, benchmark method, runbook, trust model, spike results |
| Practical usefulness (7.0) | Real streamers' regulars; session-2 return rate; Dular-style survey |
| Further development (7.7) | Gated roadmap, named post-pilot streamers, team of three |

### p. Top risks and mitigations

| Risk | Mitigation |
|---|---|
| Willingness to pay unproven | Real-CKB stream, letters of intent, every testnet figure labelled as treasury-funded |
| Crowds may not want refunds (all-pay Piñatas; the streamer is the customer) | Run the A/B; offer both modes; switch trigger 4 |
| Mobile force-closes (#1791) | Desktop-first; clean disconnects; Wake Lock; counted and published; filed upstream |
| Streamer-link force-close | Always-on node, two channels, quiescence before stopping |
| Incumbents copy refunds (Crowd Control already refunds coins) | Claim only the non-custodial edges: locked pledges and settlement to the streamer's own node |
| Streamer setup and aversion to crypto | Zero-install overlay, concierge setup, community lead, no crypto wording |
| One-way last hop untested | Spike 1, with a two-way fallback |
| Lock surprises | Pinned limits, streamer-side expiry check, disclosed backstops |
| Private rival | Depth: WAN data, real streams, the trust design |
| Hub as single point of failure, and its capital needs | Restart drills, a second hub in phase 1, liquidity alerts |
| Platform rules | External pay page, non-wagering, rules checked before naming platforms |
| Small market | State the SOM; expansion paths are hypotheses |