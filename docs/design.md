# Crowdcue design

Crowdcue lets a stream's viewers pay for on-stream effects and crowd goals over Fiber. Money goes straight to the streamer's own node.

- **Effects:** an effect is charged only if it actually fires.
- **Goals:** a pledge to a goal is charged only if the goal is reached. Otherwise it is released back to the viewer, as money rather than credit.

This file is the engineering reference: components, Fiber parameters, flows and the trust model. Where it differs from the research files, this file takes precedence. Evidence for each parameter is in [research/verification/synthesis.md](research/verification/synthesis.md), and measured results are in [spikes/README.md](spikes/README.md).

Pinned versions:
- fnn 0.10.1 and `@nervosnetwork/fiber-js` 0.10.1;
- CKB 0.202.0;
- OBS ≥ 33.0.2;
- VTube Studio (macOS).

## 1. Components

| Name | Runs where | What it is |
|---|---|---|
| **H** (hub) | Operator VPS A | fnn, not announced to the network. Viewers reach it over WSS (nginx stream TLS). RPC only on loopback. |
| **Relay** | Operator VPS A | Hands out invoices. No hop hints: every payment goes through H as a trampoline node (§3). Also runs the `accept_channel` policy, rate caps, heartbeats, treasury co-signing, the hub's pledge count, the public goal log, the status API, and Kick's side of the chat bots (§3). |
| **W** (watchtower) | Operator VPS B, different provider | fnn behind `watch-proxy`, plus the sweep-back job (§6). |
| **S** (streamer node) | Always-on host in the streamer's name: Docker Compose on their PC or a server, or one Railway service | fnn plus the **cue agent**, in one container ([infra/streamer](../infra/streamer/), §5). The agent runs the invoice pools, hold-on-ack, the goal engine, the outcome signer and restart reconciliation, and serves the studio and the overlay page, and runs the chat bots for Twitch and YouTube (§3, "Chat bots and chat names"). Spike 15 ([infra/railway/fnn](../infra/railway/fnn/)) ran the pinned official image on Railway with a volume. The store survived restart, redeploy and a fresh build, with 3.5–5.6 s from stop to ready and no overlap. |
| **Overlay** | OBS browser source on the streaming PC | Keeps an outbound WSS connection to the agent. Drives VTube Studio (`ws://localhost:8001`) and obs-websocket (`ws://localhost:4455`). Holds no keys and listens to nothing on the internet. |
| **V** (viewer) | Browser, on the pay page | fiber-js node on the main thread. Keys come from a passkey's PRF output (§7). On test chains a browser without PRF can keep a wallet in the browser's storage instead, and the page says so. |

Repo map (pnpm monorepo, TypeScript):

```
apps/{pay,overlay,studio}
services/{agent,relay,watch-proxy}
packages/{fiber-rpc,protocol,viewer,keys,ckb,game-link}
infra/{devnet,testnet,railway,hub,streamer,watchtower,loadgen}
tools/{spikes,mock-vts,mock-obs,mock-streamerbot,e2e,drills,loadgen}
```

Built (M1–M5, and M6 in progress):
- `apps/{pay,overlay,studio}`, `services/{agent,relay,watch-proxy}`, `packages/{fiber-rpc,protocol,viewer,keys,ckb,game-link}`, `tools/{spikes,mock-vts,mock-obs,mock-streamerbot,e2e,drills,loadgen}`;
- `infra/devnet` (the local chains) and `infra/testnet` (a hub and a streamer's node on the public testnet, on one machine);
- one image per hosted piece: `infra/hub` (H and the relay), `infra/watchtower` (W and the watch proxy), `infra/streamer` (the streamer's node and cue agent) and `infra/loadgen` (the load run's viewer workers). `infra/railway` is spike 15's node.

The plan's `infra/config` and `tools/bench` were folded in: each image carries its own fnn config template, and `tools/loadgen` writes the latency and throughput JSON and charts ([benchmarks.md](benchmarks.md)).

`packages/viewer` is the paying logic (checks, pay, retries, receipts, sign-in, free taps, funded opens); the pay page and the tests run the same code.

`packages/fiber-rpc` is the only code that talks to fnn. Every numeric field is a 0x-hex string. Invoice `expiry` is in **seconds**; `final_expiry_delta`, `tlc_expiry_limit` and `tlc_expiry_delta` are in **milliseconds**. The package's constants (`CROWDCUE.*`) are the single source for the values below.

## 2. Channels

| Channel | Opened by | Settings |
|---|---|---|
| V↔H | V: `open_channel_with_external_funding`, funded from a treasury slot: one slot lock per open in flight, never a shared lock (spike 7: 2 of 10 succeeded from a shared lock, and the losers got no error). Signed and submitted within 300 s. The relay refuses to sign a funding tx whose slot input is already claimed by another open. | Two-way. `public:false`. `shutdown_script` = the viewer's passkey-only lock. |
| V↔H, accept | H relay: `accept_channel` | `funding_amount` 0x2540be400 (100 CKB) for a CKB channel, or 0x0 for UDT (fnn adds the 181 CKB reserve). `max_tlc_number_in_flight` 0x14 (20). |
| H→S **effects** and H→S **goals** | H: `open_channel` | `public:false`, `one_way:true`, `tlc_fee_proportional_millionths` 0xc350 (5%). Fees on private channels can't be changed with `update_channel`. To change the fee, open a new channel and close the old one, because H's trampoline routing would keep using any open channel. |
| H→S, accept | S: `accept_channel` | `funding_amount` 0x2540be400 for CKB or 0x0 for UDT. `max_tlc_number_in_flight` 0x7d (125). The app caps the goals channel at 60 held TLCs. |

**CKB each party needs** (measured in spikes 2 + 12):

| Party | CKB channel | UDT channel (32-byte args) |
|---|---|---|
| Reserve per side | 100 CKB | 181 CKB |
| Streamer grant: 2 accepts + ≥61 CKB change cell | 261 CKB measured; budget ~270 | 423 CKB measured; budget ~430 |
| Hub capital per viewer | 100 CKB | 181 CKB |

**Hub float (spike 7).** Each accept funds H's 100 CKB side from one of H's own cells. That cell stays spent in the mempool until the funding tx confirms, so concurrent opens need as many free H cells as there are opens in flight.
- With H's wallet in a single cell, 1 of 10 concurrent opens succeeded. fnn retried each of the others 5 times, then aborted with `capacity not enough`.
- With the wallet split into 40 cells of 1,000 CKB, 10 of 10 succeeded in 12.2 s.

So the relay:
- keeps H's wallet split into at least 4× the peak number of concurrent opens, in cells of at least 200 CKB (built). With `treasury.hubFloat.cells` set, the treasury tops H's wallet up: when H has fewer cells of `hub.minCellCkb` than that, its next transaction also pays H's own lock the missing cells, of `hubFloat.cellCkb` (300 CKB) each. It never spends what refilling every funding slot once needs, a payment that fails is tried again in 5 minutes without holding up the slots, and it waits 30 s after each top-up commits before counting again, so the indexer has caught up. It doesn't split H's own cells: that needs H's key, which stays with fnn (the hub's entrypoint gives the relay none of fnn's secrets). `pnpm testnet:split-hub` still consolidates H's leftover small cells by hand. `pnpm e2e:hub-float` checks it on a local chain ([m4/hub-float.json](m4/hub-float.json): 58 cells to 61 in 4.1 s, one transaction, nothing more after);
- accepts only as many channels at once as there are free cells, and queues the rest (built, M2). With `hub.ckbRpcUrl` set, the accept loop counts H's plain cells of at least `hub.minCellCkb` (200 CKB) through the CKB indexer and holds back accepts beyond that count, never more than `accept.maxConcurrent`. A cell an unconfirmed open has spent still looks live to the indexer, so the loop compares the count with its own count of opens in flight. It logs once when H has fewer cells than `maxConcurrent`.

W's fee float follows the same rule (§6).

**Two H→S channels.** With trampoline routing, H chooses which H→S channel carries each payment, so the channels no longer separate effects from goals by themselves. The agent does that instead: it caps effects in flight at 60 and pledges at 60, out of 250 TLC slots across the two channels. Originally we kept them apart so that a burst of effects can't use up the TLC slots a goal needs. They are not redundancy: both depend on the same H↔S link.

As built, the relay opens one H→S channel per streamer. Its 125 TLC slots fit the agent's caps of 60 effects and 60 pledges in flight.

**Topping up the H→S channel (M5, as built).**
- **Why:** the channel is one-way, so every settled tap moves H's CKB to S's side for good. A busy streamer drains it. At 500 CKB of funding, about 2,800 taps at 0.175 CKB use it up.
- **When it runs dry:** H can't forward a payment it has no balance for. Taps then fail at H and are not charged, and a goal can't hold all its pledges.
- **First found on devnet B:** after many test runs, H had 4.69 CKB left on its side. 28 pledges of a 60-pledge goal held, and the rest couldn't.

The relay checks each streamer's route every 30 s, and every 2 s while it is topping up:
1. **Refill.** When H's free balance across its ready channels to S falls below `streamerChannel.refillBelowPercent` (default 30%) of `fundingAmount`, it opens another channel beside them. It uses the same settings: private, one-way, the same fee. Taps go on over the old channel meanwhile, since H, as the trampoline node, routes each payment over whichever channel has room.
2. **Close the drained one.** Once a channel above that line is ready, the relay closes each channel below it cooperatively, once nothing is in flight on it:
   - no live TLCs, so a held pledge or message stays where it is until it ends;
   - fnn keeps a removed TLC listed (`RemoveAckConfirmed`) until the channel's next commitment, which a drained channel may never get, so the relay counts only live ones. The first devnet run waited forever on 12 such leftovers until this was fixed;
   - S's side, its takings and its reserve, goes on chain at S's own lock;
   - H's leftover comes back to H.
   - It never closes the last ready channel, or one with no fuller channel beside it.
3. **Limits.** S's agent accepts at most 2 channels from H (`hub.maxChannels`), and the refill never needs more than the old channel and the new one.
4. **Token channels** (a streamer pricing in test dollars) are opened and topped up the same way, in the token, apart from any CKB channel: see "Prices in dollars", below.
5. **Counters:** `hub.streamerRefills` and `hub.streamerDrainedClosed` in the relay's health.

Tests:
- [services/relay/test/hub.test.ts](../services/relay/test/hub.test.ts) covers the refill, holding the close while payments are in flight, never closing without a fuller channel, token channels, and the 0% switch.
- On the local chain, the e2e stack waits until the route has settled, to one ready channel with room, before a run measures any balance (`settleRoute`).

**The streamer's wallet and the start-up grant (M5, as built).**
- **Why.** To accept H's channel, S puts in 100 CKB of its own (181 for a token channel) and needs a change cell of at least 61 CKB: 161 CKB in plain cells. A new streamer's node starts with an empty wallet. Before this was built, H opened the channel anyway, S's fnn couldn't fund its side, and the studio said only "none yet".
- **S names its wallet.** The agent reads its node's `default_funding_lock_script` from `node_info` and sends it in its hello to the relay.
- **H waits for it.** With `hub.ckbRpcUrl` set, the relay reads S's plain cells (no type script, no data) through the CKB indexer (`get_cells_capacity`) before it opens or refills the H→S channel.
  - Below 161 CKB it doesn't open. The route is `wallet_empty`, and the relay logs once per shortage: "not opening the hub's channel to this streamer yet: its node's wallet can't pay its side".
  - It reads again at its next check of the route.
  - If the read fails, it opens anyway, and fnn's own refusal is the backstop.
- **The treasury can send a start-up grant** (`treasury.streamerGrant`, in shannons; 0, the default, turns it off). When an agent connects and names its wallet, the treasury tops that wallet up to the grant, once per streamer:
  - it pays the grant less what the wallet already holds, and at least 62 CKB. If the wallet already holds the grant, nothing is sent;
  - grants go out in the same transaction as the slot top-ups, and wait while a top-up is in flight, because the treasury spends its own cells one transaction at a time;
  - the relay's store keeps each grant's record: `pending`, then `sent`, then `done`. A sent grant is followed by its own transaction. Committed means done. Rejected, or not on chain after 10 min, sends it back to pending, to be sent again. A relay restart carries on from the record;
  - the agent is told (a `grant` message: amount, transaction, sent or done), again on every reconnect, and the studio's Node wallet check says so;
  - `/api/health` shows `treasury.streamerGrant` (the amount) and `treasury.streamerGrants` (how many were sent).
- **Budget.** 270 CKB covers the first accept, its change cell, and the second accept during a refill ("Topping up the H→S channel", above), as in the table above. What S puts into a channel comes back to it at cash-out.
- **S watches its wallet.** The agent reads its spendable CKB the same way, through `ckbRpcUrl`, at most once every 15 s. By default that is the network's public RPC; a devnet has none. The studio shows the address, the balance, what accepting needs, and the grant.
- **Tests:**
  - [hub.test.ts](../services/relay/test/hub.test.ts): the wait, the 61 CKB change cell, a failed read;
  - [treasury.test.ts](../services/relay/test/treasury.test.ts): once per streamer, the top-up maths, the 62 CKB floor, waiting for a top-up, sending again after a reject or a timeout, finishing after a restart, off by default;
  - [viewers.test.ts](../services/relay/test/viewers.test.ts), on devnet B: sent, then done, then told again on reconnect without paying twice;
  - the agent's [hub-address.test.ts](../services/agent/test/hub-address.test.ts) and [wallet.test.ts](../services/agent/test/wallet.test.ts);
  - `pnpm e2e:image`: a container with an empty wallet got the whole 270 CKB grant 5.3 s after `docker run`, and the hub's channel was ready at 13.8 s (last run).

### Prices in dollars (test-USD, as built)

A streamer can price effects in a token instead of CKB. On the local chains that token is **test-USD**, an xUDT the devnet mints, worth nothing (spike 12 first paid 50 of 50 taps in it).

**6 decimals, as USDC has.**
- **Why:** Fiber rounds a forwarding fee up to a whole unit of the channel's asset. At 2 decimals the hub's 5% on a $0.10 effect would be a whole cent, so 10%.
- **At 6 decimals:** $0.10 is 100,000 units and the fee is exactly 5,000.
- **What a viewer sees:** receipts keep the half cent ("$0.105").
- **Existing devnets:** `pnpm devnet:b:mint-usd` tops up a devnet made before this (its holders had 100,000,000 units, $100 at 6 decimals) to $1,000,000 each, and records the decimals.

**Who does what:**

| Party | Role in a dollar streamer's session |
|---|---|
| **The agent** | `asset: {kind: "udt", script, symbol: "USD", decimals: 6}`. Every invoice it issues names the token (spike 12). |
| **The hub** | Opens a channel in the token to the streamer's node (`hub.streamerChannel.udtFundingAmount`, default $500), beside any CKB channel it has there. It tops it up below 30% exactly as it does a CKB one. Each opening takes 181 CKB of H's wallet plus a 61 CKB change cell. When it can't open, it says so once. |
| **The pay page** | Shows dollars everywhere: cards, balance, meter, receipts, goals, free taps. The setup asks for test dollars and some CKB: a channel in a token takes the viewer's 181 CKB deposit (returned at withdrawal), and the address needs about 400 CKB for the opening (the deposit, a cell for the token change, a change cell and the fee). The viewer brings $1 to $100 at once, $20 by default. The spending limit is what they bring, since the deposit is CKB beside it. |
| **Free taps** | Work in the token: the hub pays them over its token channel. |
| **The treasury** | Funds a channel in the token too, when `treasury.udt` names it: $20 by default, and the 181 CKB, so a viewer with an empty wallet starts in dollars. See "Funded channels in a token", below. |

**One channel can hold at most this much** (both currencies):
- **The cap:** 2,000 CKB for a CKB channel, $100 for a channel in test dollars.
- **Why:** a wallet in a browser holds a stream's spending, not savings. If the browser's storage is lost while a channel is open, the money in it waits for the watchtower.
- **The rest:** stays on the address, and another channel can be opened later.

**A channel in a token on another device**, force-closed:
1. The relay names each listed channel's token (`udt`), and the page lists only channels in this streamer's currency.
2. "On its way back" waits for the tokens to arrive, not the CKB.
3. fnn's watchtower settles the viewer's tokens into a token cell on W's lock. W pays that cell's room from a fee cell (`watchtower/actor.rs`, the UDT branch).
4. The sweep sends the tokens on to the viewer in a token cell of their own, carrying the CKB owed. W takes back the room it paid.
5. A token cell is spent only by its own viewer's sweep, never to pay for another's, because that would burn the tokens. A sweep's tokens out must equal its tokens in; the sweep tests check that on every transaction.
6. A share too small to pay for a token cell (about 142 CKB) waits, and W rounds it up after `dustAfterMs`, as for CKB.
7. **Tokens the sweep can't send:** a token whose script the sweep doesn't know is held, with the reason in `/sweeps`. On a dev chain the sweep is told the xUDT script (`sweep.xudt`); testnet and mainnet know theirs.

**Measured** by `pnpm e2e:dollars` on devnet B ([m6/dollars-e2e.json](m6/dollars-e2e.json), 46 checks):

| What | Result |
|---|---|
| Opening $20 | Ready in 8.2 s |
| A free tap and three paid taps | Charged $0.105, $0.2625 and $0.0525 |
| The streamer's node | Received exactly the prices: $0.50 with the free tap |
| Withdrawal | Returned the $19.58 left, to the unit, in 3.4 s. The wallet's CKB was down 0.00001698 CKB, the two transaction fees. |
| A $5 channel on another device, offline | Brought here: the hub force-closed it, and W's sweep returned all $4.895 and 180 CKB of its deposit 22.8 s later. No one did anything. |

**Funded channels in a token** (`treasury.udt`, built 17 Dec 2026).
- **Slots of their own.** Token slots (`udt.slots`, keys from index 1000) hold `udt.fundingAmount` of the token ($20) and, in plain CKB, the 181 CKB the channel's cells take from the opener's side, the fee allowance and the 62 CKB change floor: 244 CKB. The treasury tops them up in the same transaction as the CKB slots, each token amount in a cell of its own, from the treasury key's own token cells. The CKB slots never hold the token.
- **The grant.** `POST /api/viewers/funding` with `{"asset": "udt"}` gives a grant with `udt` (the token's type script). The viewer's node opens with `funding_udt_type_script` set to it. The account says what is on offer in `fundingToken`, beside `funding`. A viewer may have one of each. The page asks for the token grant only when its `udt` is the streamer's token.
- **What the treasury signs.** The checks above, and: the funding cell must carry the token's type; the slot may lose at most the grant's amount of the token (its token inputs less its token change) and at most 182 CKB. A CKB grant's transaction may spend none of a slot's typed cells, and its funding cell must carry no type ([funding.ts](../packages/ckb/src/funding.ts)).
- **Rotation** moves a token slot's token cells too, into one token cell.
- **Short of the token.** If the treasury's own token runs out, the CKB slots are still topped up; token offers say `limit`; the problem shows in `treasury.token` in `/api/health`; the treasury tries again in 5 minutes.
- **Balances come from the indexer.** ccc's cell cache counts a cell its client just sent (not yet on chain) and one a viewer's transaction already spent, so a token slot looked full before its top-up had landed. The first rerun of the e2e caught it: the slot was granted, and the viewer's node couldn't find the token. The treasury now reads token balances with `findCellsOnChain`, as it reads CKB.
- **Measured** by `pnpm e2e:dollars:funded` on devnet B ([m6/dollars-funded-e2e.json](m6/dollars-funded-e2e.json), 24 checks): a wallet with nothing on its address was ready with $20 in 9.3 s. Its funding cell was a test-USD cell holding the $20, and the address still held nothing. After two paid taps, the withdrawal put the $19.6325 left and 180.99999218 CKB on the viewer's own address. The treasury refilled the slot, refused nothing, and counted one channel in the token. Screenshots: [opening](m6/pay-dollars-funded-opening.png), [ready](m6/pay-dollars-funded-ready.png), [after withdrawing](m6/pay-dollars-funded-withdrawn.png).

**Not built yet:**
- test-USD on testnet and the hosted hub (it needs the token deployed there and whitelisted on H);
- a real stablecoin on mainnet (roadmap phase 3).

## 3. Payments

### Effects: hold-on-ack

1. **Invoices.** The agent keeps a pool of hold invoices:
   ```
   new_invoice {amount, currency, payment_hash: sha256(P_e), hash_algorithm: "sha256",
                udt_type_script?, allow_trampoline_routing: true,
                expiry: 0x258 (600 s), final_expiry_delta: 0xdbba00 (4 h)}
   ```
   with P_e = HMAC-SHA256(seed, "fx" ‖ invoice_id).
2. **Route: trampoline through H, not hop hints.** V routes only over its own V↔H channel and names H as the trampoline node. H picks its own H→S channel.

   With hop hints, a single tap that failed while S was away locked that viewer out of S for hours (spike 9b: 0 of 18 hint taps in the next 3 minutes, still locked after a node restart). H had answered `UnknownNextPeer`, and fnn's payment history then recorded the H→S hop with `fail_amount = 0`. The amount it believes can pass grows only as e^(t / 30 min) shannons, so it stays below a 0.01 CKB tap for about 7 h. Even congestion (`TemporaryChannelFailure`) blocks taps of the same or larger size for about 21 min.

   Failures beyond a trampoline node are never recorded against the payer's route. Over trampoline, 18 of 18 taps in the same window went through, and a tap made while S was down failed in 72 ms with no penalty.
3. **Pay.** V checks the invoice with `parse_invoice`; the payee must be S's pinned key. Then V sends:
   ```
   send_payment {invoice, trampoline_hops: [H], max_fee_rate: 0x3c,
                 max_fee_amount: ceil(5%), tlc_expiry_limit: 0x5265c00 (24 h)}
   ```
   - In trampoline mode V pays `max_fee_amount` in full, so it must be exactly ceil(5%) (`trampolineHubFee()`). One shannon less fails with `FeeInsufficient`; more would overpay H.
   - V sends the same invoice again when its own router gives up before any money moved, up to 5 times. See "Two router behaviours the viewer works around" below.
4. **Fire or release.** When the invoice reaches `Received`, the agent pushes `fire` to the overlay. Then:
   - the overlay acks → `settle_invoice`;
   - VTube Studio refuses (queue full, cooldown, error), or there's no ack within 10 s → `cancel_invoice`, and the viewer sees "Didn't fire, not charged".
5. **Receipt.** V polls its own `get_payment`. The preimage is the receipt.

Measured on devnet over trampoline (spike 4): hold-on-ack adds 13.0 ms at p50. Across 500 taps with 100 forced failures, there were 0 charges without a fire and 0 fires without a charge.

### Effects as built (M1)

```
pay page --HTTP--> relay <--WS-- cue agent <--WS-- overlay --> VTube Studio
 (V's node)        (beside H)    (beside S)        (in OBS)
```

**One tap, end to end.**

1. The agent keeps a pool of hold invoices per effect and sends them to the relay ahead of time, so a tap never waits for `new_invoice`.
2. The page asks `POST /api/s/:slug/taps`. The relay hands over one invoice. **An invoice goes to at most one viewer**, and only to a node that has a ready channel with H.
3. The viewer's own node parses the invoice and the page checks it before paying (`checkGrant`). It refuses unless all of these hold:
   - the payee is the streamer's node key this browser pinned the first time it saw the streamer;
   - the amount is the price the page showed, and the fee is the hub's published rate, which may never exceed 10%;
   - the hash is the one the relay named, the algorithm is sha256, and the invoice allows trampoline routing;
   - the asset is the one shown, and the invoice has at least 30 s left.
4. The page pays through H. When the money is held at S, the agent sends `fire` to the overlay with `ttlMs`, the time the overlay has to answer. The overlay gives VTube Studio that long minus a 750 ms margin (4 s at most), so its answer arrives inside the agent's window.
5. The overlay triggers the hotkey and answers `ack` or `nack` with a reason. Asked twice for the same tap, it repeats its answer and never fires twice. The agent journals the answer, then settles or cancels. An ack that arrives after the tap was released changes nothing: the viewer stays not charged, and the agent logs it.
6. The page reads the outcome from its own node (`get_payment`: `Success` with the preimage, or failed), and the reason for a release from `GET /api/taps/:hash`. It checks sha256(preimage) = payment hash in the browser and keeps the receipt.

If the page gives up before paying (a failed check, a closed tab), it calls `POST /api/taps/:hash/abandon` and the agent cancels that invoice at once instead of leaving it to expire.

**Tap states on the agent**, kept in an append-only journal (`taps.jsonl`):

```
pooled -> handed -> received -> firing -> acked -> settled
                       \-----------\------> released (money went back, with a reason)
pooled / handed -> dropped (never paid)
```

`firing`, `acked`, `settled` and `released` are fsynced before the agent acts on them: after a crash it must know which effects fired.

**Limits, and why each has its value.**

| Limit | Value | Why |
|---|---|---|
| Overlay must answer a `fire` | 10 s (`ackTimeoutMs`) | After that the tap is released. A tap that could not even be sent within half of it is released as `busy`. |
| Effects sent to the overlay | 4/s (`firesPerSecond`) | VTube Studio runs one queued hotkey every 5 frames. |
| The same hotkey twice | at least 250 ms apart (`sameHotkeyGapMs`) | VTube Studio refuses a hotkey triggered again within 5 frames (error 203). Other effects aren't held up meanwhile. |
| Taps held or firing at once, per streamer | 60 (`maxInFlight`) | Above it, new taps are released as `busy`. fnn's router also gives up on a channel with about 90 payments pending (probability × 0.95 per pending attempt, cut off at 0.01). |
| TLCs in flight on one viewer's channel | 20 (`max_tlc_number_in_flight`, set at accept) | Measured: of 30 taps sent at once, exactly 20 went through on the first send. |
| Unpaid invoices one viewer may hold | 6 (`maxOpenPerViewer`) | Keeps a real viewer well under the 20. |
| Taps per viewer | 2/s, burst 4 | Per IP address: 10/s, burst 30. |
| One effect, per viewer | set by the streamer, per effect (`viewerLimit`: at most `count` fired in any `windowMs`, 1 to 1,000 in 1 minute to 24 hours) | Kept by the relay, the only part that knows which viewer a tap is from (S never learns). Taps that fired count, and so do the viewer's taps of it still in flight; taps not charged don't. Past it the answer is 429 `viewer_limit`, with `retryAfterMs` when the wait is known. The count is in memory, so a relay restart forgets it, and it is per wallet node: a viewer with several wallets gets several allowances. A paid tap names its viewer node, and the relay checks only that the hub has a channel with it, so someone could use up another viewer's allowance by paying for taps in their name, one paid tap each. The pay page keeps its own count from its receipts, so the card says "Yours again in …" before a tap is refused. |

**VTube Studio.** A `HotkeyTriggerResponse` means the hotkey went into VTube Studio's queue (32 slots, one run every 5 frames). That is what the overlay reports as fired. Errors map to release reasons the viewer sees in plain words: queue full (200), no model (201), hotkey not in this model (202), cooldown (203). The overlay reports the loaded model's hotkeys, so an effect whose hotkey the model lacks is shown as unavailable instead of failing when tapped.

**The stream pauses itself.** The relay stops handing out invoices, and the page shows why, when the agent is offline, no overlay is connected, the overlay's OBS source is off air (`obsSourceActiveChanged`), or VTube Studio can run none of the effects. An overlay opened outside OBS can't tell, and counts as on air.

**Relay and agent find each other.** The agent dials the relay (`WS /agent`) with its streamer token. The relay's welcome names the hub's node key and address and a boot id; the agent refuses a hub other than the one in its config, and sends its whole pool again when the boot id changes (the relay keeps invoices only in memory). With `hub.streamerChannel.open`, the relay has H open the H→S channel once the agent's node is connected, and the agent accepts a channel only from that hub. The relay offers a streamer's taps only while its route is ready: a ready H→S channel, with S connected to H. After S restarts, its agent is usually back before S has dialled H. A ready channel alone once let a tap through in that gap, and it ended "not charged" (`TemporaryNodeFailure` at H); `pnpm e2e:image` found it.

**The pay page gets its node config from the relay** (`GET /api/node`): the fiber-js YAML with H as bootnode, the chain, and a CKB RPC URL for the wallet's on-chain balance. The page is served with COOP/COEP (the node needs `SharedArrayBuffer`) and a CSP that allows scripts only from itself, WebAssembly, and the node's blob workers.

**Measured (devnet, `pnpm e2e:native` and `pnpm e2e:browser`; numbers in [m1/](m1/)).**
- Browser, on one machine: effects visible 0.1–0.2 s after opening the link, the wallet's node started in 0.6–0.7 s, the channel ready in about 12 s (waiting for the chain), tap to "Fired" in 0.15–0.2 s, a returning viewer ready in about 0.5 s.
- Burst of 16 taps at once over four effects, with VTube Studio refusing some: every tap ended fired or not charged; p50 1.4 s, p95 3.1 s.
- Overload of 30 taps of one effect at once from one viewer: 30 of 30 fired, the last after 6 sends.
- Balances matched to the shannon in every run: the viewer paid price + 5% for each fired tap and nothing for the rest; the streamer received exactly the price.

**Measured on the public CKB testnet (`pnpm e2e:testnet`, the same 39 browser checks; numbers in [m1/testnet/](m1/testnet/)).** H and S are two fnn nodes on one Mac (`pnpm testnet:init`), with `store_sync_writes` on and no bootnodes; V is the browser wallet; the chain is reached through `https://testnet.ckbapp.dev/`, which allows browser requests from any origin.
- H's channel to S ready 59 s after `open_channel`. The wallet's channel ready in 88–126 s (four runs). A withdrawal back at the wallet's address in 20–53 s.
- The wallet's node started in about 2 s; a returning viewer was ready in 1.3 s.
- Tap to "Fired" in 0.40–0.76 s. About 0.25 s of that is the two nodes' synchronous writes: with `store_sync_writes` off the same taps took 0.17–0.50 s.
- A forced VTube Studio refusal ended "not charged", and the balances matched to the shannon, as on devnet.

### More kinds of effect (M5, as built)

An effect's `target` in [packages/protocol](../packages/protocol/src/index.ts) is one of fifteen kinds (the table, then `overlay.tts`, `overlay.track` and `game.action` below). Each VTube Studio or OBS kind is a short sequence of API requests. "Fired", which is what makes the agent settle, is the moment the app confirmed the visible change.

| Kind | Requests | Fired when | Afterwards |
|---|---|---|---|
| `vts.hotkey` | `HotkeyTriggerRequest` | The hotkey is in VTube Studio's queue | Nothing |
| `vts.expression` | `ExpressionStateRequest`, then `ExpressionActivationRequest` | It is on | Off again after `durationMs` (default 5 s) |
| `vts.item` | `CurrentModelRequest`, `ItemLoadRequest`, `ItemMoveRequest` | The item is moving towards the face | The head knock, the fall, then `ItemUnloadRequest` |
| `vts.tint` | `ColorTintRequest` (all parts, or parts whose names or tags contain a word) | At least one part of the model matched | Back to white after `durationMs` |
| `vts.postprocessing` | `PostProcessingListRequest`, then `PostProcessingUpdateRequest` with a saved preset | The preset is on | The streamer's earlier preset comes back, or post-processing goes off |
| `vts.parameter` | `InjectParameterDataRequest` on tracking parameters (FaceAngleY, FacePositionY, a custom one), `add` on top of face tracking or `set` with a weight that eases it in and out | VTube Studio took the first frame (an unknown parameter, or one another plugin holds in `set` mode, is refused) | A wave, a hold or a fade for `durationMs`, re-sent every 50 ms, then the parameter is handed back at once |
| `obs.filter` | `GetSourceFilter`, then `SetSourceFilterEnabled` | The filter is on | Off again after `durationMs` |
| `obs.source` | `GetSceneItemId` and `GetSceneItemEnabled` in the named or live scene, then `SetSceneItemEnabled` | The source is shown | Hidden again after `durationMs` |
| `obs.scene` | `GetCurrentProgramScene`, then `SetCurrentProgramScene` | The scene is live | Back to the streamer's scene after `durationMs`, unless the streamer has switched meanwhile |
| `obs.media` | `GetSourceActive`, then `TriggerMediaInputAction` (restart) | OBS reports it playing (`MediaInputPlaybackStarted`, or a status poll near the start) | It plays to its end |
| `combo` | Up to four of the above, VTube Studio and OBS mixed, run at the same time; one scene switch at most | Any of them fired | Each part as above |
| `overlay.alert` | None: the overlay draws it | It is drawn | Nothing |

**The thrown item.**
1. The overlay reads the model's position.
2. It loads the image just off the left or right edge, chosen at random, at about head height. It sets `unloadWhenPluginDisconnects`, so a dropped overlay leaves nothing on screen.
3. It moves the image to a point a little above the model's centre in 0.45 s.
4. On impact it adds a head turn (`InjectParameterDataRequest`, mode `add`, on `FaceAngleX` and `FaceAngleZ`, 12° by default). The turn fades to zero over 0.6 s. `add` mode sums with face tracking rather than replacing it. It runs on the same code as `vts.parameter`: every running move is re-sent every 50 ms, because VTube Studio drops an injected value after a second without one, and all of them go out in one request per mode, because a plugin's later value for a parameter replaces its earlier one. Moves on one parameter in `add` mode are summed, so two headbangs swing twice as far; in `set` mode the latest one replaces the others.
5. The image then falls off the bottom in 1.1 s and is unloaded.

The viewer's tap is answered as soon as the move towards the face is accepted. The knock, the fall and the clean-up don't hold the money any longer.

**Timed changes are reference-counted by what they change.** A second tap of an expression, a tint or a preset while the first is still on extends it to whichever ends later, and turns it off once. Both taps are charged: both changed what the stream showed.

If VTube Studio drops before an undo runs, the undo is kept and retried as soon as the overlay is authenticated again. VTube Studio itself resets tints and unloads the plugin's items when a plugin disconnects.

**OBS, through obs-websocket 5.** It is built into OBS 28 and later, and listens on `ws://localhost:4455` with a password it generates.
- The streamer puts the password in the overlay URL's fragment, `#obsPassword=…`. Browsers never send the fragment to a server, so it stays on the streaming PC. The overlay signs in as the protocol describes: `base64(sha256(base64(sha256(password + salt)) + challenge))`.
- The overlay connects to OBS only while an effect uses OBS. It subscribes to scene, input, filter, scene-item and media events. When one of them says the setup changed (a filter deleted, the live scene switched), it checks the effects' steps again within 300 ms.
- A wrong or missing password shows on the overlay's setup text; the overlay tries again every 30 s.

**OBS remembers.** OBS saves a filter's and a source's state in the scene collection. If OBS closed, or the browser source reloaded, while an effect had a filter on, the filter would stay on for good. So both clients write each timed change to the browser source's `localStorage` until it is undone. The next page, or the same page once OBS is back, undoes what is left: at once if its time is up, or when it would have ended. An undo that OBS or VTube Studio refuses for now (not ready, a menu open) is tried again every 5 s.

**What the overlay won't touch.** Each of these is refused as busy (`vts_busy` or `obs_busy`) and not charged:
- an expression, a filter or a source the streamer already has on: turning it on again would show nothing, and turning it off afterwards would undo the streamer's own choice;
- a scene that is already live;
- post-processing that is on with unsaved settings, because the overlay could not put them back afterwards;
- anything while a VTube Studio menu or window blocks items or post-processing (`canLoadItemsRightNow`, `canSendPostProcessingUpdateRequestRightNow`).

**Errors the viewer sees.**

| VTube Studio errors | Meaning | Release reason | The viewer reads |
|---|---|---|---|
| 651, 751, 1203; a tint that matched nothing | The expression, item file or preset doesn't exist | `vts_not_found` | "The streamer's avatar doesn't have that effect" |
| 753, 754, 800, 903, 1200 | Items or post-processing can't be changed right now, or the scene is full | `vts_busy` | "The streamer's avatar app is busy right now" |
| 250, 652 | No model is loaded | `vts_no_model` | As for hotkeys |
| OBS 600, 602; media not in the live scene | The scene, source, filter or media source doesn't exist, or nobody would see or hear it | `obs_not_found` | "The streamer's OBS doesn't have that effect set up" |
| OBS 207, 604, 701, 703 | OBS isn't ready (loading a scene collection) or can't act | `obs_busy` | "The streamer's OBS is busy right now" |
| OBS sign-in refused (close 4009), or no password | | `obs_unauthenticated` | "The overlay can't sign in to the streamer's OBS" |

**Greying out.** When the agent welcomes an overlay, it sends the effects. The overlay works out which lists those effects need, and reads only those:
- expressions (`ExpressionStateRequest`);
- the Items folder (`ItemListRequest` with `includeAvailableItemFiles`, which reads the disk);
- saved presets (`PostProcessingListRequest`).

It reads them again on a model change, every 5 minutes, and after any "not found". The agent greys out an effect whose expression, item or preset is missing, comparing names case-insensitively. A tint is never greyed out, because which parts match is only known when it runs.

For OBS, the overlay checks each OBS step in the effects against OBS itself, and reports the ones OBS lacks as `missing`. Each is written as a key both sides compute (`obsKey`). A media source counts as missing while it isn't in the live scene.

A combo is greyed out only when every part is. When nothing can run, the stream pauses with the app that is the reason: "The streamer's avatar app isn't ready", "The streamer's OBS isn't ready", or, when both are, "None of the streamer's effects can run right now".

**A combo is charged if any part fired.** A boss mode whose preset is refused because a menu is open still turned the avatar red and angry on stream. If no part fires, the tap is released with the first part's reason.

**Scene switches follow the last effect.** A second scene effect while one is on switches to its scene, and the switch back still goes to the scene the streamer had. The back switch happens only if the last effect's scene is still live. If the streamer switched scenes by hand meanwhile, their choice stands. An effect's scene should contain the overlay's browser source, as a nested scene for example. Otherwise the overlay is off air until the scene switches back, and taps pause meanwhile.

**Tested.**
- [apps/overlay/test/steps.test.ts](../apps/overlay/test/steps.test.ts) has 11 tests against the stand-in VTube Studio: each kind, extension, undo after a reconnect, each refusal, and the throw's exact positions and knock values.
- [apps/overlay/test/obs.test.ts](../apps/overlay/test/obs.test.ts) has 12 tests against a stand-in obs-websocket ([tools/mock-obs](../tools/mock-obs/src/index.ts), which follows the protocol document: Hello, Identify with the password, request statuses, close codes, events per subscription). They cover:
  - signing in, and a wrong or missing password;
  - the missing list, and re-checks after setup events;
  - each kind, extension and the streamer's own filters;
  - scene switches that follow the last effect but respect the streamer's own switch;
  - media that isn't live;
  - refusals;
  - undo after OBS drops, and after a reload, from `localStorage`.

  Removing the undo-on-reconnect call fails 2 of them.
- `pnpm e2e:native` step 4b runs a thrown tomato and boss mode through real Fiber payments. It checks that the item was loaded, moved, knocked and unloaded; that the tint, preset, expression and OBS filter went on and off; that a tomato thrown while a menu is open is released and not charged; and that the viewer paid exactly for the two that fired.
- Step 4c runs a filter, a source, a sound and a scene through OBS. It also checks that:
  - the streamer's own filter is left alone, and that tap is not charged;
  - a deleted filter greys out within a second and comes back with the filter;
  - a filter that was on when OBS quit is turned off once OBS is back;
  - the viewer paid exactly for the effects that fired.
- `pnpm e2e:browser` opens the real overlay page with the password in its fragment, and fires an OBS effect from the pay page.
- Not yet run against the real VTube Studio or OBS: that is spike 5, which needs the founder's Mac.

### Messages read aloud (M5, as built)

A read-aloud effect (`overlay.tts`) carries a message the viewer writes. **The viewer is charged when the voice starts reading it.** The overlay acks when speech starts, not when the message arrives. Until then the payment stays held, through the streamer's review and the wait for its turn.

**A message's path.**
1. **The pay page** cleans the text exactly as the relay will (`cleanMessage` in [packages/protocol](../packages/protocol/src/index.ts)):
   - Unicode NFC;
   - control, private-use and unassigned characters become spaces;
   - invisible format characters are removed, except the joiner inside emoji;
   - at most two combining marks per letter;
   - spaces collapsed.

   It then checks the text: not empty, at most `maxChars` characters (code points), no links. A problem stops the tap before any invoice, and the page says which.
2. **The relay** checks again and refuses with `bad_message` (400) before it hands out an invoice. A free tap can't carry a message (409): the hub would be paying for a viewer's words. The relay passes the message on to the agent with `handed` and doesn't keep it.
3. **The agent** journals the message with the tap. When the payment arrives:
   - a word the streamer blocked (whole words, any case, any script) releases it at once (`blocked`);
   - with `review` on, it waits in the review list (`GET /review`, control token) until the streamer approves it, skips it (`skipped`), or `reviewMs` passes (`review_timeout`);
   - then it joins the line. One message is read at a time.
4. **At its turn**, the agent sends it to the overlay. Speech starts, the caption shows, the overlay acks, and the agent settles. When the reading ends the overlay sends `ended`, and the next message goes. If `ended` never comes, the agent frees the speaker after `readingCapMs`: 5 s plus 120 ms a character, at most 60 s.
5. **While a message waits**, the agent tells the relay where it is: review with its deadline, or the line with how many are ahead. The viewer's page polls that and shows "Waiting for the streamer to approve · 1:59 left", "In line to be read · 1 ahead", "Up next", then "Reading…". It follows the tap for as long as the payment may be held (`lineHoldMs`: `reviewMs`, then `turnMs`, then a minute of reading) plus a minute, not the 10 s an effect gets. The relay remembers where a waiting tap stands for that long too, plus 15 minutes, so a long line never looks like a lost tap.

**The hold covers the wait.**
- A message in review keeps its payment held along V→H→S. The effect expiries (12 h and 8 h) leave hours; `reviewMs` is at most 10 minutes.
- The line holds `maxWaiting` messages (default 20). Past that, a new message is released as busy, not charged.
- An approved message waits at most `turnMs` (default 10 minutes) for its turn. Past that it is released (`turn_timeout`).
- An agent restart releases messages that were waiting, as it does any tap it holds.

**Speech** is the browser's own `speechSynthesis`, so nothing leaves the streaming PC.
- **Choosing a voice:** an effect can name a voice or a language. The overlay picks the named voice; else the exact language and region; else the language; else any voice. Among those it prefers the default voice on this machine, because network voices cut out after about 15 s in Chromium.
- **No voices:** the overlay reports `available: false` and read-aloud effects grey out for viewers.
- **Failed speech:** a voice that errors, or doesn't start within the ack budget, releases the message (`tts_failed`).
- **Browser tabs:** Chrome refuses to speak in a tab nobody has clicked (`not-allowed`). The overlay then counts its voices as unavailable and asks the streamer to click the page once; a browser source in OBS doesn't need the click.
- **Caption only:** `speak: false` skips speech and shows the caption for long enough to read it (4–20 s).

Whether OBS's browser source on macOS has the system voices, and whether OBS captures what they say, is spike 5's to check on the founder's Mac.

**Privacy.** The agent keeps a message only while its tap is open:
- a released or settled tap drops it from memory;
- the journal's compaction writes it only for open taps;
- the review list, which shows messages nobody has approved yet, needs the control token.

**Tested.**
- **Unit tests:**
  - [packages/protocol/test/protocol.test.ts](../packages/protocol/test/protocol.test.ts): cleaning, length and links;
  - [services/agent/test/messages.test.ts](../services/agent/test/messages.test.ts): review, skip, timeout, blocked words, one at a time, a missing `ended`, and restarts. Removing the one-at-a-time guard fails 3 of them;
  - [apps/overlay/test/speech.test.ts](../apps/overlay/test/speech.test.ts): voice choice, start and end, errors, and the unclicked tab;
  - the relay, viewer and pay tests: the refusals, the waiting lines, and no free taps for messages.
- **`pnpm e2e:native` step 4d** runs 19 checks through real Fiber payments, against a stand-in voice that reads for a set time. It covers:
  - approve: read, shown as a caption, charged, with a valid receipt;
  - skip, and an 8 s review window running out: both released;
  - a blocked word: released in under 0.1 s and never shown for review;
  - a link: refused on the page and by the relay;
  - two messages at once: the second read only after the first ended (it waited 3.5 s), its page showing "1 ahead";
  - a voice that errors, and an overlay with no voices: not charged, and greyed out;
  - the exact total charged for the three messages read.
- **`pnpm e2e:browser` step 7b** writes a message in the real pay page, approves it through the agent's review API, and checks that the real overlay page reads it (with a stand-in `speechSynthesis`), shows the caption and removes it after. It also checks that the viewer was charged once, to the shannon.

### Song requests (M5, as built)

A song-request effect (`overlay.track`) lets the viewer pick a song from the streamer's list (`request.tracks`). **The viewer is charged when the song is playing.** The overlay acks on the audio element's `playing` event, not when the request arrives. Songs reuse the messages' machinery: the same review list, the same waiting line (a second line, "music", beside the voice line), and the same reports to the viewer's page.

**The songs.**
- **Ownership:** the list holds only music the streamer may play on stream. Each song is a file in the agent's music folder (`music.dir`); the config names it by a relative path. The schema refuses an absolute path, `..`, `.`, empty segments and backslashes.
- **What viewers see:** `publicEffect` strips the files, so viewers see id, title, artist and length.
- **Missing files:** at start the agent drops a song whose file is missing, with a warning, and drops an effect left with no songs, with an error.
- **Serving:** the agent serves a song at `/overlay/music/<effect>/<song>?token=…`, only with the overlay's token, and only files on the list. It answers byte ranges (206), as an audio element asks. The token is in the URL because an audio element can't send a header.

**A request's path.**
1. **The pay page** shows the list, with a search box past 8 songs. A request names a song (`trackId`); the page refuses one with no song or one not on the list before any invoice.
2. **The relay** checks again (`bad_track`, 400), and refuses a free tap for a song (409). It passes `trackId` on with `handed`.
3. **The agent** journals the song with the tap. With `request.review` on (off by default), the request waits for the streamer's approve or skip, as a message does; then it joins the music line. One song plays at a time.
4. **At its turn**, the agent sends the song (title, artist, length) to the overlay. The overlay fetches the file into an audio element, starts it, shows "now playing" and acks once it is playing. When the song ends the overlay sends `ended`, and the next song goes. If `ended` never comes, the agent frees the player after `playingCapMs`: the song's length plus 15 s (10 minutes if no length is given), at most 30 minutes.
5. **A request waits at most `turnMs`** (default 30 minutes) for its turn, then is released (`turn_timeout`). The line holds `music.maxWaiting` requests (default 10).

**Not charged when:**
- the file won't load or decode (`track_failed`);
- the overlay can't play sound (`player_unavailable`);
- the streamer skips it, or doesn't approve it in time;
- it waits too long for its turn;
- the song isn't on the list (`unknown_track`; the page and the relay refuse it first).

**Sound.**
- **Browser tabs:** Chrome refuses `audio.play()` in a tab nobody has clicked (`NotAllowedError`). The overlay then counts its player as unavailable, song requests grey out, and the overlay asks the streamer to click the page once. OBS's browser source plays without a click.
- **Getting the sound on stream:** OBS captures the sound when "Control audio via OBS" is ticked on the source, or from the desktop otherwise. Spike 5 checks this on the founder's Mac.
- **The hold time** is at most 30 minutes of turn plus 30 minutes of song: far inside the effect expiries (12 h and 8 h).

**Tested.**
- **Unit tests:**
  - [packages/protocol/test/protocol.test.ts](../packages/protocol/test/protocol.test.ts): file paths, stripping files, pairing songs with `overlay.track`, and the hold times;
  - [services/agent/test/music.test.ts](../services/agent/test/music.test.ts): play and charge, an unknown song, one at a time, the cap, `turn_timeout`, review and skip, no player, the two lines kept apart, and a full line;
  - [services/agent/test/static.test.ts](../services/agent/test/static.test.ts): byte ranges, and paths that try to leave the folder;
  - [apps/overlay/test/music.test.ts](../apps/overlay/test/music.test.ts): `playing`, `ended`, errors, a song that doesn't start, and the unclicked tab;
  - the relay, viewer and pay tests: `bad_track`, how long a waiting request is remembered and followed, and no free taps for songs.
- **`pnpm e2e:native` step 4e** runs 18 checks through real Fiber payments, with a stand-in player that downloads the song from the agent and plays it for its length. It covers:
  - a request: played (the whole file downloaded) and charged, with a valid receipt; it fired 63 ms after the tap;
  - two at once: the second played only after the first ended (it waited 4.0 s), its page showing "1 ahead";
  - a song not on the list: refused on the page and by the relay;
  - the file route: 401 without the token or with a wrong one, 404 for a song not on the list and for `../`, 206 for a byte range;
  - a file that won't play, and an overlay that can't play sound: not charged, and greyed out;
  - review: a skip releases the request, an approval plays it;
  - the exact total charged for the four songs played.
- **`pnpm e2e:browser` step 7c** picks a song in the real pay page. It checks that the real overlay page fetches the WAV with its token and plays it in a real audio element in Chromium (launched with OBS's autoplay rule). It also checks that "now playing" shows and then leaves, that the activity list names the song, and that the viewer was charged once, to the shannon.

### Game actions (M5, as built)

A game-action effect (`game.action`) makes something happen in the streamer's game. **The viewer is charged once the game says the action happened.** The game speaks **Crowdcue Game Link**, a small JSON-over-WebSocket protocol. [`@crowdcue/game-link`](../packages/game-link/README.md) is the Node SDK, and its README is the guide for game developers.

**Why the game listens.**
- The overlay is a page in OBS's browser source, and a page can't listen. So the game is the server, on `127.0.0.1:7400`, and the overlay connects to it. VTube Studio (8001) and obs-websocket (4455) work the same way.
- The game never sees money or keys, and nothing is opened to the internet.

**The key.**
- Any web page in any browser on the machine can open a WebSocket to localhost, since WebSockets have no CORS. Without a secret, such a page could run the game's actions without paying.
- So the game makes a key and the streamer pastes it into the overlay URL's fragment (`#gameKey=…`), which is never sent to a server. The overlay must say hello with it within 5 s; the game compares it in constant time and otherwise answers `denied` and closes.
- A game may run without a key; the SDK documents what that allows.

**A tap's path.**
1. **The streamer** sets the effect: the action's id and the game's own params (at most 10, each small).
2. **The overlay** connects to the game only once an effect uses one. It reports the game's state, name and actions on offer to the agent with its status.
3. **The agent** greys out an effect whose game is away, refuses the key, or doesn't offer that action now. A tap on it is refused before any invoice (`unavailable`), as for a model without the hotkey.
4. **A fired tap** reaches the overlay as usual. The overlay sends the game `run {id, action, params, effect, viewer?, timeoutMs}`, where `id` is the tap's payment hash. It acks only on `result {ok: true}`, so the money is settled only then.
5. **A game that changes what it offers** (paused, a menu open, a level without slimes) sends `actions`. The agent greys the effects out within a status update.

**Once only.** The overlay already fires each payment hash at most once. The game also remembers each `id`'s answer (the SDK keeps 2,000), so a tap asked again after a reconnect is answered the same and not run twice.

**Time.**
- The game gets the overlay's effect budget: min(4 s, the fire's TTL − 750 ms). A later answer counts as `game_error`, not charged.
- The SDK's guidance is to answer once the action has visibly started.
- The only way to be wrong is in the streamer's disfavour: a game that acts after its deadline gives the effect away. It never charges for an action that didn't happen.

**Not charged when the game:**

| Situation | Reason |
|---|---|
| isn't running or reachable (including a socket that drops mid-run) | `game_offline` |
| refuses the overlay's key | `game_unauthenticated` |
| doesn't offer the action right now | `game_not_found` |
| says it's busy | `game_busy` |
| fails, or answers too late | `game_error` |

The agent's greying-out catches the first three before payment; the overlay catches them again for a tap already paid.

**Reconnecting.**
- The overlay's client retries 1–5 s after the game goes away.
- It retries a refused key every 30 s, in case the streamer restarts the game with the key they pasted.
- Its setup text, shown only off air, says which: "Game ready · Slime Garden · 4 actions", a missing or wrong key, actions not on offer, or "Looking for the game…".

**Slime Garden.** An original game made for the demo and the tests ([tools/e2e/src/garden.ts](../tools/e2e/src/garden.ts)).
- Its logic runs in Node at 20 ticks a second; a page draws it on a canvas, for a browser tab or an OBS source.
- **Actions:**
  - `spawn-slime`: busy when the lawn is full;
  - `rain`: busy while raining;
  - `night`;
  - `gift`.
- Pausing (P) stops offering every action.
- `pnpm --filter @crowdcue/e2e garden` runs it alone; `pnpm demo` starts it beside the stack.

**Tested.**
- **Unit tests:**
  - [packages/game-link/test/game-link.test.ts](../packages/game-link/test/game-link.test.ts): the key (right, wrong, missing), an old version, runs answered done, busy, not found or error and run once per id, actions going off and on offer, and invalid ids;
  - [apps/overlay/test/game.test.ts](../apps/overlay/test/game.test.ts), against the real SDK: connecting only when needed, each answer, a too-slow game, no or a wrong key, and a game that quits mid-run and comes back;
  - [apps/overlay/test/overlay.test.ts](../apps/overlay/test/overlay.test.ts): acks only on the game's "done", with the params and the viewer;
  - [services/agent/test/game.test.ts](../services/agent/test/game.test.ts): charging, releasing, and greying out;
  - the protocol tests.
- **`pnpm e2e:native` step 4f** runs 9 checks through real Fiber payments, with the overlay signed in to Slime Garden by its key. It covers:
  - a slime drop: three slimes in the game, then fired and charged, 61 ms after the tap;
  - the game was told the action, the params, the effect and the payment hash;
  - a second rain while it rains: released as `game_busy` (57 ms);
  - a paused game: its effects grey out and taps are refused, while other effects fire;
  - the game quits: grey; it comes back: the overlay finds it by itself and its effects fire;
  - exactly the three actions done were charged, to the shannon.
- **`pnpm e2e:browser` step 7d** taps Slime drop on the real pay page. The real overlay page signs in to the game, the game's page shows the slimes and "3 slimes from a viewer!", and the viewer is charged once, to the shannon. Step 1 checks the overlay's "Game ready · Slime Garden · 4 actions" line.

### Streamer.bot actions (as built)

A Streamer.bot effect (`streamerbot.action`) asks Streamer.bot to run one of its actions. Through Streamer.bot that reaches what it drives: VNyan and Warudo (both Windows-only, so out of reach of the VTube Studio path), sounds, scenes, lights, other bots. This is the bridge the plan names for Windows pilots.

**How it connects.**
- Streamer.bot runs a WebSocket server on the streaming PC, at `ws://127.0.0.1:8080/` by default. As with VTube Studio, obs-websocket and games, the overlay connects to it, and only once an effect uses it.
- `&sb=` in the overlay URL changes the address. `#sbPassword=` gives the server's password, in the fragment, so it is never sent to a server.
- Sign-in follows docs.streamer.bot: Hello carries a salt and a challenge when a password is set, and the overlay answers `Authenticate` with base64(sha256(base64(sha256(password + salt)) + challenge)). Streamer.bot 0.2.5 or later.
- The overlay reads the actions (`GetActions`) on sign-in and every 30 s, and reports them with its status: version, and each action's name and whether it is turned on.
- A fired tap runs `DoAction` by the action's id, with the effect's arguments (at most 10, each small) plus `crowdcueEffect` (the effect's name) and `crowdcueViewer` (the viewer's linked chat name, when there is one). The streamer's action can read these as `%crowdcueEffect%` and `%crowdcueViewer%`.

**What "fired" means here, which is less than for a game.**
- The overlay acks when Streamer.bot answers `{status: "ok"}` to `DoAction`, and the money is settled then.
- Streamer.bot's docs don't say whether that answer comes before or after the action's sub-actions run. So a sub-action that fails inside Streamer.bot (VNyan closed, say) can't be seen from outside, and that tap is charged.
- So for Streamer.bot effects, "charged only if it fired" means: **charged only if Streamer.bot took the request to run an action that exists and is turned on.** The studio's editor says so beside the field, and the live-vs-mocked page says so.
- A game through Game Link, VTube Studio and OBS each confirm the effect itself. Where a streamer can use one of those, it is the stricter choice.

**Not charged when Streamer.bot:**

| Situation | Reason |
|---|---|
| isn't running or reachable, or drops mid-run | `sb_offline` |
| wants a password the overlay doesn't have, or refuses it | `sb_unauthenticated` |
| has no action by that name, or has it turned off | `sb_not_found` |
| refuses the request, or doesn't answer within the effect's budget | `sb_error` |

- The agent greys the effect out for the first three before any invoice, so a tap is refused (`unavailable`) and no money moves. The overlay checks again for a tap already paid.
- An action turned off in Streamer.bot can be missed for up to 30 s, until the next read. A tap in that gap is refused by Streamer.bot and released (`sb_error`). The overlay never asks for an action it knows is off or missing.
- An effect's budget is the same as a game's: min(4 s, the fire's TTL − 750 ms).

**The password.** Any page in any browser on the machine can open a WebSocket to localhost. Streamer.bot asks for its password only for privileged requests unless its "Enforce" setting is on, and `DoAction` isn't privileged. So the runbook tells the streamer to set a password with Enforce on, and to paste the password into the overlay URL; otherwise another local page could run the same actions without paying. This is Streamer.bot's own setting and its exposure exists without Crowdcue; the overlay works either way.

**Reconnecting.** The overlay retries 1–5 s after Streamer.bot goes away, and retries a refused password every 30 s. Its setup text, shown only off air, says "Streamer.bot ready · 0.2.6 · 3 actions", which effects have no action turned on, whether the password is missing or refused, or "Looking for Streamer.bot on ws://127.0.0.1:8080/ …".

**The stand-in.** [tools/mock-streamerbot](../tools/mock-streamerbot/src/index.ts) follows docs.streamer.bot: Hello, Authenticate with the documented formula, Enforce, GetActions and DoAction by id or name. What Streamer.bot sends back for an error isn't documented; the stand-in answers `{status: "error", error}` and the overlay treats anything but `ok` as not fired. **Crowdcue has not been run against a real Streamer.bot.** It is a Windows app and the founder streams from macOS; the first Windows pilot is the first real run.

**Tested.**
- **Unit tests:**
  - [apps/overlay/test/streamerbot.test.ts](../apps/overlay/test/streamerbot.test.ts), 7 tests against the stand-in: the authentication string, connecting only when needed, running by id with the effect and viewer, never asking for an action that is off or missing, refusals and timeouts, Streamer.bot starting late, and a missing or wrong password;
  - [apps/overlay/test/overlay.test.ts](../apps/overlay/test/overlay.test.ts), 3 tests: the overlay's status, and an ack only on Streamer.bot's `ok`;
  - [services/agent/test/streamerbot.test.ts](../services/agent/test/streamerbot.test.ts), 3 tests: charging on the ack, releasing on a refusal, and greying out while Streamer.bot is away, signed out, or lacks the action;
  - the stand-in's own 2 tests.
- **`pnpm e2e:streamerbot`** runs 30 checks with real Fiber payments on the local devnet, the overlay signed in to the stand-in with a password ([m5/streamerbot-e2e.json](m5/streamerbot-e2e.json)):
  - a tap runs "VNyan: throw a cake" once by id, with its arguments and the effect's name; fired 64 ms after the tap, and five more at 57–109 ms;
  - the viewer paid the price plus 5%, the streamer received the price, both to the shannon, and the receipt is the preimage;
  - an action Streamer.bot doesn't have is greyed out and refused before any money moves;
  - an action turned off a moment before a tap: Streamer.bot refused it and the tap was released; the pay page greyed it out 28.5 s later; turned back on, it fires;
  - Streamer.bot hung: released after 4.3 s, not charged;
  - Streamer.bot closed: its effects greyed out while other effects kept firing; restarted, the overlay signed in again within 0.7 s;
  - every charged Streamer.bot tap matches one run in Streamer.bot, and nothing is left in flight.

### Inviting a streamer (as built)

A streamer's agent connects to the relay with a slug and a relay token. The operator invites a pilot streamer while the relay runs (`pnpm invite`, [runbook](runbook.md)):
- **No restart.** The streamer list used to live only in the relay's config. Changing it redeployed the hub, and every stream's taps stopped while fnn restarted. An invite takes effect at once.
- **API:** `POST`, `GET /api/invites` and `DELETE /api/invites/:slug`, with the operator's invite token (`invites.token`, `CROWDCUE_INVITE_TOKEN`). Without it, the routes don't exist.
- **Tokens:** the relay makes each streamer's relay token and returns it once. It keeps only a SHA-256 of it in its store, and compares every agent's token that way, the config's included.
- **Restarts:** invites are kept in the store and loaded at start; a streamer in the config takes precedence over an invite with the same slug.
- **Revoking** disconnects the agent and refuses it from then on. The slug is never reused, because viewers' pages pin a streamer's node and the goal record pins its outcome key by slug.

Checked by unit tests (`services/relay/test/invites.test.ts`): no token, a wrong token, an invite's agent welcomed, a wrong agent token refused, slugs that are taken, revoked or malformed refused, revoking, a restart, and the token never written down.

### The streamer's studio (M5, as built)

The studio is the streamer's page: messages and song requests to approve, goals and votes, the taps as they land, what is connected, the effect editor and Fire test, the passkeys that can sign in, the OBS dock link and the fired log ([apps/studio](../apps/studio/)).

**The agent serves it, at `/studio/`.**
- The studio needs what only the agent has: the taps, the review list and the goals in its memory, and the right to approve, skip and start goals.
- Served from the agent, it lives on the streamer's own host. No operator server holds anything that lets it act for a streamer.
- It is on the same origin as the endpoints it calls, so there is no CORS to get wrong.
- The page can't be framed (`x-frame-options: DENY`) and sends no referrer.

**Signing in.**
- **Setup, once.** The streamer enters the setup code (the agent's control token: `goals.controlToken`, else `overlay.token`) and makes a passkey.
  - The passkey's PRF output goes through HKDF (salt `crowdcue/studio/v1`, info `slug:<slug>`) to a secp256k1 key: the studio key.
  - The page signs a statement over a nonce the agent made up, which is good for one sign-in within 120 s:
    ```
    crowdcue studio sign-in v1
    slug: …
    node: …
    origin: …
    nonce: …
    ```
  - The agent checks the signature against the request's `Origin`, then registers the public key.
- **After that, the passkey alone.** Any device the passkey syncs to (iCloud Keychain, a password manager) gives the same key. The code stays in the config.
- **Separate from the viewer's keys.** The studio key has its own HKDF salt, and the statement has its own first line. So a studio key can't sign as a viewer's wallet, and a studio signature can't pass as any other.
- **Sessions:**
  - each is a token sealed with an HMAC (keyed from the agent's seed) that lasts 30 days, kept in the browser's localStorage;
  - removing a passkey ends every session it signed in;
  - changing the setup code ends the sessions the old one opened, because a code session names a MAC of the code;
  - every session and dock key also names a random id made with `studio.json`, so deleting that file ends them all;
  - the agent takes 30 sign-in attempts a minute and keeps up to 20 passkeys, in `studio.json` (mode 0600) beside its taps.
- **The setup code alone also signs in.** That is for a browser without passkeys, or a page opened by IP address: WebAuthn needs a domain name, and `localhost` counts. The page says which applies, and opens on the code form when passkeys can't work.

**What it shows.**
- One `GET /studio/api/live` every 1.5 s. It answers with:
  - the overlay's report (VTube Studio, OBS, voice, music, the game);
  - the relay link;
  - the hub's channels to S, as S sees them (asked of fnn at most every 3 s);
  - the pause reason;
  - the last 50 taps within 24 h;
  - the 24 h counts and earnings;
  - the review list, and the goals.
- No tokens, no seed, no preimages.
- If the agent stops answering, the page keeps its last picture under a banner.

**Acting.**
- Approve and skip go to `/review`. Start, decide now and call off go to `/goals`.
- These are the same endpoints a script calls with the control token. They now also take a studio session or the dock key.
- One action runs at a time, and a refusal comes back in words: the agent's own reason, or the schema's first problem.

**The OBS dock.**
- OBS's browser refuses WebAuthn, so the dock signs in with a key carried in its link: `/studio/#dock=<key>`.
  - The fragment never reaches a server or a referrer.
  - The page moves the key out of the address bar into the tab's sessionStorage, so the dock's own Refresh still works.
- The dock sees everything and can approve, skip and run goals.
- It can't list or change passkeys or the dock key (403).
- "New link" makes a new key. The old dock says so at its next poll.

**Editing effects, live.**
- The owner edits the whole list in the studio and saves it in one go: `PUT /studio/api/effects` with `{effects: [...]}`. The dock can't (403).
- Each kind of effect has a form. Its pickers offer what the overlay reports: VTube Studio's hotkeys (and its expressions, items and presets once an effect uses one), the browser's voices, the game's actions. Combos, song lists and a game action's values are edited as JSON, as in the config file.
- **Checked twice, by the same rules.**
  - `checkEffectList` in the protocol package checks the schema, then duplicate ids, a price above 0, and that message settings go only with read-aloud and a song list only with song requests.
  - It runs in the page before anything is sent, and again in the agent, which also checks each song's file is in the music folder.
  - Problems name the effect they are in: `effect wave: the price is an amount of CKB, like 0.5`.
- **An effect that an open goal or vote will fire can't be removed** until that goal ends. The agent refuses with 409, naming the goal.
- **Applied everywhere at once:**
  - the engine, the goal book, the invoice pool and the overlay hub swap the list, and the overlay is welcomed again with it;
  - the relay gets an `effects` message, so viewers' pages show the new list at their next poll;
  - pooled invoices of an effect that was removed, renamed or repriced are revoked and cancelled, and the pool refills at the new price;
  - the list is saved as `effects.json` in the data folder (a temp file, then a rename). At start the agent uses it over the config file's list, as long as it still checks out. "Use the config file's" deletes it.
- **Nobody pays a price they didn't see.**
  - The page sends the price it showed with each tap. The relay refuses a tap whose price differs, before handing out an invoice (409 `price_changed`: "The streamer just changed this effect's price; check it and tap again"). The page then fetches the new list at once.
  - Each pooled invoice carries its amount, and the relay drops one whose amount isn't the effect's price now. So a fill that was under way when the price changed can't slip an old-price invoice into the new pool.
  - An invoice already handed out stays payable at the price its viewer saw; the viewer's own node checks the amount against that price.
  - A tap paid for an effect that has since been removed is released, not charged (`effect_removed`).
  - The fired log records each tap at the price it was paid: the price is kept with the invoice in the tap journal.

**Fire test.**
- Each effect in the studio and the dock has a Test button: `POST /studio/api/effects/:id/test`.
- The agent sends the overlay a fire as a paid tap would, with a random 32-byte id, no invoice, and "Studio test" as the viewer.
- It answers with what the overlay said, in the streamer's words: "Fired on the overlay in 182 ms", or "Didn't fire: Your model has no such hotkey".
- Nothing is charged or logged, and the 24-hour counts don't move. One test runs at a time.
- It goes through the same checks as a paid tap: an effect whose app is down answers with that reason, without firing.
- A read-aloud test reads a test line and holds the voice line while it reads, so a paid message waits its turn. A song test plays the first song.

**End stream.**
- `POST /studio/api/stream/end`, from the studio or the dock. Refused with 409 `goal_open` while a goal or vote is open: its pledges must be charged or released first. The studio greys the button and names the goal.
- The engine drains, as at shutdown, but the agent keeps running:
  - no new tap fires; one paid on a page that hadn't heard yet is released (`draining`);
  - messages and songs waiting for approval or their turn are released at once;
  - a tap already firing finishes and is charged.
- The agent's status is `draining` while a tap still holds money, then `ended`. The relay passes it on, and every viewer's page says "The stream has ended". A tap is refused before any invoice is handed out.
- `stream.json` in the data folder records it, so an agent that restarts stays ended. Its hello to the relay then carries `ended: true`.
- **The hub keeps no channel up for an ended stream.** The relay skips its route check (no open, no top-up, no closing of drained channels) while the streamer's status is `ended`, from the hello on. This leaves the streamer's channels alone while their cash-out closes them.
- No goal can be started while ended (409). Fire test still works, to set up before going live.
- `GET live` carries `stream`: the phase (`live`, `ending`, `ended`), when it started and ended, and what this stream charged, earned and released, and how many viewers paid.
- `GET fired.csv?since=&until=` gives one stream's rows. Records are split with quoting in mind: a viewer's name with a line break in it stays one record.

**Go live.** `POST /studio/api/stream/live` starts a new stream (its counts from zero). The relay marks the route not ready and checks it at once: after a cash-out there is no channel, so the streamer shows "Getting ready…" until the hub's fresh channel is ready, rather than taking taps that can't arrive.

**Cash-out.**
- The owner only (the dock gets 403). `POST /studio/api/cashout` with `{to?}`.
- Only once the stream has ended and nothing is in flight (409 `live`, `ending`, `in_flight`).
- `to` is any CKB address. It must be for the agent's network (a `ckb1…` address is refused on testnet and the devnet, and the other way round). Left out, it is the node's own address: `node_info`'s `default_funding_lock_script`.
- The agent calls `shutdown_channel` with that lock as `close_script` and fee rate 1,020 shannons/kB on every ready channel the hub opened to S. Channels with anyone else aren't touched. It is a cooperative close: no waiting period, and nothing goes to the hub but its own side.
- Each close returns what the streamer took on that channel plus the 100 CKB their node put in to accept it (181 for a token channel).
  - Cashed out to the node's own address, the node keeps the CKB it needs to accept the next channel.
  - Cashed out elsewhere, the studio says the node needs CKB at its own address again before going live.
- `GET /studio/api/cashout` shows the open channels' total, the node's address, and the last cash-out: each channel's amount, closing or on chain, and its transaction (with an explorer link on testnet and mainnet). The record is kept in `stream.json` across Go live and restarts.
- A close that fnn refuses is reported per channel, and the others go ahead.

**Stream-safe** is a per-browser switch. It hides viewers' names and the dock link, and blurs messages until the streamer points at one.

**The fired log.**
- `fired.csv`, kept on the agent, gains a row as each tap settles. Its columns: `fired_at,effect_id,effect,price,unit,payment_hash,viewer`.
- Against a VOD's start time, it says which moment each paid effect was.

**Tested.**
- **Unit tests:**
  - [packages/keys/test/studio.test.ts](../packages/keys/test/studio.test.ts): the key and statement;
  - [services/agent/test/studio.test.ts](../services/agent/test/studio.test.ts): registering, refusals, sessions expiring and revoked, the dock key, persistence, the rate limit, and the log's CSV quoting;
  - [apps/studio/test/session.test.ts](../apps/studio/test/session.test.ts): every sign-in path against a fake agent that checks signatures for real, the dock, refusals in words, the setup checks, saving and resetting effects, fire tests, and the editor's form (every kind it offers makes a valid effect);
  - [services/agent/test/engine.test.ts](../services/agent/test/engine.test.ts): Fire test (acked, refused, timed out, blocked, one at a time, holding the voice line) and a tap of a removed effect released;
  - [services/agent/test/pool.test.ts](../services/agent/test/pool.test.ts): a repriced or removed effect's pool cancelled and refilled at the new price, a handed invoice left alone;
  - [services/relay/test/relay.test.ts](../services/relay/test/relay.test.ts): the new list served at once, `price_changed`, an old-price invoice dropped, a waiting viewer told the effect is gone; an ended stream gets no channel (also from a restarted agent's hello), and Go live after a cash-out shows "getting ready" at once;
  - [services/agent/test/stream.test.ts](../services/agent/test/stream.test.ts): the whole agent over HTTP with a fake node: End stream refused while a goal is open, ended across a restart, no goal while ended; cash-out refused while live, with a payment in flight, or to an address on the other network; every hub channel closed to the node's own address or the one given, other channels left alone; a refused close reported; the dock kept out;
  - [services/agent/test/engine.test.ts](../services/agent/test/engine.test.ts) also: ending while a tap fires, `ended` once it settles, a late payment released, Fire test while ended, and Go live;
  - [packages/keys/test/address.test.ts](../packages/keys/test/address.test.ts): CKB addresses read back for every hash type and network.
- **`pnpm e2e:studio`** runs 86 checks in about 34 s. It drives the real page in Chromium with a virtual passkey authenticator (PRF on), while the devnet's viewer node pays real taps. It covers:
  - setup with a wrong code, then the right one;
  - a reload, then sign-out and passkey-only sign-in;
  - a tap shown charged, and a goal started from the studio;
  - a message approved, then read and charged;
  - one skipped and released under stream-safe;
  - the dock signing in alone, approving, calling a goal off and being replaced;
  - Fire test, from the dock and the studio: the stand-in VTube Studio runs the hotkey and nothing is charged; an effect the model can't run says why;
  - the editor: a list that doesn't check out refused before anything is sent; wave repriced, Wink added on the model's Blush hotkey, tomato removed;
  - a tap from a page with the old price refused, a tap of the removed effect refused, a tap at the new price paid at that price, and the new effect tapped at once;
  - removing an effect an open goal needs refused, naming the goal;
  - the list kept over an agent restart, then "Use the config file's";
  - the CSV, with the repriced tap at the price it was paid;
  - a second passkey, and removing the first ending its session;
  - End stream refused while a goal is open (the button and the agent); a message still waiting for approval released as the stream ends; viewers' pages saying "The stream has ended" and a late tap refused before any payment; this stream's summary and log; still ended after an agent restart, with no channel opened meanwhile;
  - cash-out: a mainnet address refused; every channel from the hub closed to a fresh address, on chain 4 s later with the takings plus the 100 CKB accept deposit, less a 538-shannon fee; each close shown with its transaction;
  - Go live: a new stream from zero, the hub's fresh channel ready in about 10 s, and a tap firing over it.

### Chat bots and chat names (M5, as built)

A tap shows on stream as "a viewer" until the viewer links a chat name. The chat bot runs in the streamer's agent, signed in as the streamer, so it posts as them and nothing is installed on the streaming PC.

**What a chatter types.**
- `!cue` gets the pay page's link: "@Ann tap for effects on stream, charged only if they fire: https://…".
- `!cue 7KQ2` links their chat name. The code comes from the "Your name on stream" card on the pay page, after the viewer has signed in.

**Claim codes** ([chat-links.ts](../services/relay/src/chat-links.ts)).
- Four characters from 31 that can't be confused in a chat font (no 0, O, 1, I or L). Typed in any case.
- Good for 10 minutes, kept in the relay's memory only. A viewer gets at most 12 an hour.
- A chatter who types 5 wrong codes in 10 minutes is refused for the rest of that window.
- A used code links the chatter's platform id and name to the viewer, for that streamer only, in the relay's store. One chat account belongs to one viewer per streamer: linking it again moves it.
- The relay offers codes only while the agent reports that a chat is being read (409 "This streamer's chat isn't connected right now" otherwise). The pay page shows the card only then.

**Names on taps.**
- The relay adds the linked name to a tap only if the tap carries the viewer's own session token for the node that pays. A page can't name a tap itself; `viewerName` in a tap request is ignored. Free taps carry the name too.
- Names are cleaned the same way by the agent and the relay ([protocol](../packages/protocol/src/index.ts) `cleanChatName`): no control or invisible characters, spaces collapsed, at most 25 characters counted as code points, so an emoji is never cut in half. A YouTube handle loses its leading @.
- The overlay shows the name and nothing else: no platform, no badge. The pay page's card never names a platform either.
- **Simulcasts.** Twitch's Terms of Service §11 (last modified 08/12/2026; read 17 Dec 2026) let a streamer simulcast on three conditions: Twitch's quality is no worse, nothing points Twitch viewers to the other streams, and no third-party service brings activity from other platforms onto the Twitch stream during the simulcast, merged chat being their example. A YouTube or Kick chat name on the overlay is that kind of activity, even with no platform shown. So the studio's chat panel has a box, "I stream to Twitch and other platforms at the same time". Ticked, the overlay shows only names linked from Twitch, and every other tap shows as "a viewer".
  - The relay sends the agent which platform a name was linked from, with the name (`namePlatform` in the `handed` message). The agent keeps it in its tap journal and decides at fire time ([engine.ts](../services/agent/src/engine.ts) `nameOnStream`). The overlay still never receives a platform.
  - The streamer still sees every name in the studio's Taps panel, unless stream-safe is on. The setting is kept in `chat.json` and is off by default, because a single-platform stream has nothing to filter.
  - The pay page's link and QR code are Crowdcue's own page, not another stream, so they meet the second condition. The founder's own simulcasts show only Crowdcue's QR code and short link.

**The bot's manners** ([chat/core.ts](../services/agent/src/chat/core.ts)).
- It answers only `!cue` messages, and only in the streamer's own channel. In a Twitch shared chat, messages from the other channels are ignored.
- Each chatter gets one answer per 30 s, except "you're linked", which always goes out.
- Replies go out one at a time, 1.1 s apart per platform (Twitch allows a non-moderator one message a second per channel). If more than 20 are waiting, new ones are dropped and logged.
- Every line it says is in one table (`LINES`), so the wording rules hold: it names the person it answers, never another platform, and never uses betting words.

**Twitch** ([chat/twitch.ts](../services/agent/src/chat/twitch.ts)).
- **Sign-in:** the device flow, with the operator's public Twitch app (a client id, no secret) and the scopes `user:read:chat user:write:chat`. The studio shows the code and twitch.tv/activate. While stream-safe is on, the code is hidden: whoever types it first connects their own account.
- **Reading:** EventSub over a WebSocket, `channel.chat.message`, subscribed within Twitch's 10 s of the welcome. Silence past the keepalive plus 5 s means a dead socket, so it reconnects, backing off from 1 s to 30 s, and subscribes again.
- **When Twitch moves the session** (`session_reconnect`), it opens the new URL and drops the old socket only once the new one is welcomed. The subscription moves with it, so it isn't made again.
- **Duplicates:** frames Twitch sends twice are dropped by message id.
- **Revocation:** if Twitch revokes the subscription because access was withdrawn, the account is forgotten and the studio says "connect again".
- **Tokens:** checked every hour, as Twitch asks, and refreshed 2 minutes before they run out. A refused refresh signs the bot out.
- **Posting:** Helix's chat endpoint, as a reply to the chatter's message. If Twitch didn't post it (`is_sent` false, for example a duplicate), the agent logs why.

**YouTube** ([chat/youtube.ts](../services/agent/src/chat/youtube.ts)).
- **Sign-in:** the device flow, with the operator's Google client of the "TVs and Limited Input devices" type. Google requires that client's secret, which it doesn't treat as confidential. The scope is `youtube`: the device flow allows only that one or `youtube.readonly`, and posting replies needs `youtube`.
- **No push:** YouTube has no push for chat, so the agent polls.
  - **Finding the stream:** only while the streamer is on air (the stream isn't ended, and the overlay is connected and not off air), it looks for a live broadcast once a minute: `liveBroadcasts.list` with `mine=true`, 1 unit.
  - **Reading:** it reads the chat with `liveChatMessages.list` (5 units) no faster than YouTube says, and never faster than every 10 s. The first page is history and is skipped.
  - **When it ends:** `offlineAt`, `liveChatEnded` or `liveChatNotFound` send it back to looking.
- **Units:** every call is counted against `dailyUnits` (default 4,000), per Pacific day as Google counts them, and the count is kept on the volume across restarts. When they run out, or Google says `quotaExceeded`, the studio says so and chat is read again the next day.
- **Sending:** `liveChatMessages.insert` costs 20 units.
- **What a stream costs:** a 2-hour stream read every 10 s costs about 3,600 units, plus 20 for each reply. A Google project has 10,000 units a day, shared by every node using its client. That covers two or three streamers' streams a day until Google raises the quota, or each streamer uses a Google project of their own (the two variables).

**Twitch's and YouTube's tokens stay on the node.** They are in `chat.json` on the agent's volume, readable by its user alone (0600). The studio is told an account's name and state, never a token. The entrypoint keeps `CROWDCUE_YOUTUBE_CLIENT_SECRET` out of fnn's environment. Disconnect revokes the token at the platform and forgets it.

**Kick runs on the relay** ([relay/src/kick.ts](../services/relay/src/kick.ts); the agent's side is [chat/kick.ts](../services/agent/src/chat/kick.ts)).
- **Why the relay:** Kick delivers chat only by webhook, to one public HTTPS address per app, and its OAuth needs the app's client secret. A streamer's node has neither, so the operator's relay runs Kick's side and holds the Kick token of each streamer who connects. This is a different trust model from Twitch and YouTube (§9).
- **The agent still decides.** The relay passes the agent the messages from the streamer's own channel, and posts what the agent answers. Cooldowns, the reply queue and the wording are the same on all three platforms.
- **Sign-in:** Connect in the studio asks the relay, over the agent's link, for a link to Kick's page.
  - It is OAuth with PKCE (S256), with the scopes `user:read chat:write events:subscribe` and a one-time state that lasts 10 minutes.
  - Kick sends the streamer back to `<publicUrl>/kick/callback`. The relay exchanges the code for tokens, checks all three scopes were granted, reads the account's name, and subscribes to `chat.message.sent` for that channel.
  - The page the streamer lands on loads nothing and sends no referrer, so the code in its URL goes nowhere.
  - Stream-safe hides the link: whoever opens it first and signs in connects their own Kick account.
- **One channel, one stream:** if a second streamer connects a Kick channel that is already connected here, it moves to them, with its subscription, and the first is told to connect again.
- **The webhook:**
  - **Signature:** every delivery's signature is checked: RSA PKCS#1 v1.5 with SHA-256 over `message id.timestamp.body`, against Kick's public key. If a signature fails, the key is fetched again in case Kick rotated it, at most once a minute, so forged requests can't make the relay hammer Kick. Unsigned or forged deliveries get 403.
  - **Dropped:** a delivery older than 10 minutes, or one seen before, is accepted and dropped. So is chat from a channel no streamer here has connected; it is counted.
- **Replies:** posted with the streamer's token, as the streamer (`type: user`), as a reply to the chatter's message.
- **Keeping it alive:**
  - **Tokens:** Kick's last 2 hours. The relay refreshes one 5 minutes before it runs out, or when Kick says it is no good. A refused refresh signs the streamer out.
  - **Subscriptions:** every hour the relay checks each one exists, because Kick drops a subscription whose deliveries fail for a day, and makes it again. A missing one is tried every minute. Duplicates are ended, so no message arrives twice.
- **Disconnect** ends the subscription and revokes both tokens at Kick.
- **Where the tokens are:** in the relay's state file (`relay-state.json`, 0600) on the operator's machine. The agent and the studio see the account's name and state only. The relay's health counts accounts and deliveries and names nobody.

**Tested.**
- **Unit tests:**
  - [services/agent/test/chat.test.ts](../services/agent/test/chat.test.ts) runs against stand-ins that speak Twitch's and Google's APIs ([fake-chat.ts](../services/agent/test/fake-chat.ts)). It covers:
    - the device flow;
    - shared chat and duplicate frames ignored;
    - a session move without resubscribing;
    - reconnecting after a drop;
    - a refresh before subscribing, and sign-out when it is refused;
    - revocation, a 403 and a dropped reply;
    - YouTube looking only on air, history skipped, ended and offline chats, and the unit cap across restarts and on `quotaExceeded`;
    - claims over the relay link timing out, and failing at once when the link drops.
  - [chat-agent.test.ts](../services/agent/test/chat-agent.test.ts) runs the whole agent through the studio API: a fake relay is told when the bot listens, a claim goes end to end, and a restarted relay is told again.
  - [chat-links.test.ts](../services/relay/test/chat-links.test.ts) covers the relay's codes and links.
  - [kick.test.ts](../services/relay/test/kick.test.ts) runs the relay against a stand-in for Kick ([fake-kick.ts](../services/relay/test/fake-kick.ts)): its OAuth server, which checks the PKCE verifier; its API; and webhooks signed with its own RSA key. It covers:
    - sign-in, the scopes check, a link used twice, and one that ran out;
    - a forged signature, a duplicate, a late delivery and another event type;
    - key rotation, and refetching the key at most once a minute;
    - replies;
    - a refresh before expiry, a refresh after a 401, and sign-out when one is refused;
    - the hourly subscription check, a duplicate subscription, and a refused one retried;
    - a channel moving between streamers;
    - disconnect.
  - The agent's tests cover the Kick adapter: replies and messages over the relay link, and Kick read only while the link is up.
  - The pay page's and the studio's session tests cover the card and the panel.
- **`pnpm e2e:chat` runs 47 checks in about 23 s on the devnet.**
  - The streamer connects Twitch and YouTube from the real studio page, and Kick by opening the studio's link in a real browser tab, which lands on the real relay's page.
  - A viewer on the real pay page gets a code and types it in chat. The pay page showed the link 2.8 s after the chat message (it checks every 3 s). The viewer's free tap then fired on the overlay as "Ann", with no platform named.
  - They unlinked, and the next tap fired as "a viewer". They linked their YouTube name, then their Kick name, the same way: 2.9 s from a signed Kick webhook to the linked page. A webhook signed with another key was refused.
  - With the simulcast box ticked, the viewer's next tap, still linked from Kick, fired as "a viewer". They linked from Twitch again, and their tap fired as "Ann". Unticked, the setting left `chat.json`.
  - Disconnect ended the relay's Kick subscription and revoked both Kick tokens.
  - Screenshots: [the card](m5/chat-pay-code.png), [linked](m5/chat-pay-linked.png), [the studio panel](m5/chat-studio-listening.png), [Kick's link](m5/chat-studio-kick-link.png), [the page after Kick's](m5/chat-kick-connected.png), [the simulcast box](m5/chat-studio-simulcast.png).

### A viewer's node must accept the address its hub announces

A node that receives a node announcement listing only private addresses counts it as a gossip violation, unless its own config sets `announce_private_addr: true`. After four violations (about 30 s) it drops the peer and bans it for 10 minutes (spikes README, finding 9). So:

- a deployed hub announces a public address or, as planned, nothing;
- a hub on `127.0.0.1` or a LAN address (devnet, the local testnet setup) needs `announce_private_addr: true` in the config the relay hands to browser nodes. `viewerNodeConfig()` in `tools/e2e/src/stack.ts` sets it.

While opening its channel, the wallet dials the hub again every 5 s and gives up after a minute with "Your wallet couldn't reach the hub. Nothing was spent."

### Two router behaviours the viewer works around

Both are in fnn 0.10.1's payer-side router, read in the source and reproduced on devnet. Neither moves money wrongly; both make a payment fail with a routing error before any TLC is offered.

**1. A trampoline payment never survives fnn's own retry.** When the first attempt fails in a retryable way, `resend_payment_attempt` rebuilds the route with the fee budget that is left. The attempt being retried still counts as active, and a trampoline attempt carries the whole budget, so the budget left is 0 and the payment ends with:

```
max_fee_amount is too low for trampoline routing: recommend_minimal_fee=…, maximal_fee=… current_fee=0
```

The viewer treats this exact error (`current_fee=0`) like `no path found`: nothing was sent, so it sends the same invoice again as a new payment.

**2. A failure on the viewer's own channel blocks larger payments for a while.** fnn's payment history records the amount that failed on a channel and then refuses anything at or above `fail_amount × floor(e^(elapsed / 30 min))`:
- everything at or above the failed amount A for about 21 minutes, then above 2A, then above 3A after 33 minutes, and so on;
- a failure blamed on the next node, not the channel, records amount 0 and blocks everything for hours.

On the visible route V→H this is recorded when V's own channel refuses the TLC (for example, more than 20 in flight) or when H itself returns an error. Errors from beyond the trampoline arrive wrapped and record nothing, and a released hold counts as a success. So a viewer who overloads their own channel with small taps could then be unable to send a larger one: reproduced as 0.05 and 0.1 CKB routable while 0.15, 0.25 and 1 CKB got `no path found`.

fnn clears a channel's history when the channel comes back up, and that includes re-establishing it after a reconnect. So the viewer does this (`forgetHubHistory`):
- on `no path found`, wait and send again twice (200 ms, 400 ms);
- if it still fails, or at once for the retry error above, disconnect from H and reconnect, then send again. Measured: peer back in under 50 ms, and all amounts routable again;
- only when the channel is ready, nothing is in flight on it, the balance covers the payment and H is connected; at most once per tap and once per 5 s, and one reconnect serves all taps waiting on it;
- right after the reconnect the peer is back before the channel is: a send in that moment fails with `Insufficient balance: max outbound liquidity 0` (1 of 5 native e2e runs, straight after the 30-tap overload). When the node's own balance covers the payment, that is sent again every 500 ms for up to 10 s, apart from the retries for "no route".

Spike 9b's "there is no RPC to clear it" was about a private H→S hop in the *payer's* history under hop hints, where the payer has no channel to re-establish. That still holds, and is why payments go through H as a trampoline.

**H's own history for H→S (built).** It can be written off the same way, and worse: when S refuses a TLC outright, for example `FinalIncorrectTlcAmount` for a payment below its invoice's amount, fnn fails S's whole node in H's history at amount 0 (`history.rs`, `fail_node` on a two-node route). After that, every amount H tries to S gets "no path found" for hours. The remedy is the same reconnect, driven from the hub's side (`Hub.checkRoute`):
- each 30 s route check also asks H for a `dry_run` of one of S's pooled invoices, the dearest effect's, which builds the route and sends nothing;
- after two "no path found" answers in a row (the second 5 s after the first), with a ready channel holding the amount, S connected and nothing in flight on the channel, H calls `disconnect_peer` on S. S's agent dials back (HubLink, every 5 s), the channel comes back up, and fnn forgets its history (`graph.rs`: `OwnedChannelUpdateEvent::Up` removes the channel's history);
- at most once every 5 minutes per streamer; other dry-run errors are left alone.

`pnpm e2e:hub-route` reproduces it on the local chain and checks the remedy ([m4/hub-route.json](m4/hub-route.json), 7 of 7): one refused payment, then no route over a ready channel with 343 CKB on H's side; the check dropped S, S was back in 0.5 s, and a real payment went through in 0.26 s.

### Goals: refundable pledges

1. **Pledge invoices.** For each pledge slot, S issues a hold invoice with:
   - P_i = HMAC-SHA256(seed, goal ‖ i);
   - `expiry` = goal_end + 120 s − now (seconds);
   - `final_expiry_delta` 0xa4cb80 (3 h).
2. **Pay.** V pays through H as trampoline, as for effects: `max_fee_amount` ceil(5%), `tlc_expiry_limit` 0x5265c00 (24 h). S cancels any pledge whose incoming TLC expiry is later than now + 18 h; observed values are 7.0–17.7 h.
3. **Deadline.** The relay first disconnects hidden or stale viewers cleanly. Then S:
   - settles every pledge in `Received` if the total reaches the target;
   - cancels every other pledge.
4. **Outcome log.** S signs the outcome. H co-signs its own count, taken from its `list_channels`, **counting only `Committed` TLCs** (`heldTlcs()`). The public log shows the hashes, both counts and the outcome.
5. **Restart.** On every start, the agent runs reconciliation (§8) as well.

A goal window is at most 30 minutes. Goals use refundable or all-pay mode, chosen by the streamer and shown in advance. The seed never appears on stream.

### Goals as built (M3)

**What a streamer can run.** A goal or a vote, with these rules:
- **Goal:** one target. Optionally a reward effect that fires when the goal is reached.
- **Vote:** 2–6 options, each with its own effect. Optionally a minimum that the leading option must reach.
- **Modes:**
  - *refundable* (the default): a goal that misses releases every pledge;
  - *all-pay* (goals only): pledges are charged when time's up, whatever the total.
- **Limits:** 10 s to 30 minutes per goal, at most 2 open at once, at most 60 pledges held per goal.

The agent takes these through `POST /goals` and `POST /goals/:id/close|cancel`, authenticated with the overlay token. The studio will call the same endpoints in M5.

**A pledge.** The pay page follows these steps:
1. The page checks the amount against the goal's limits.
2. It asks the relay for an invoice. The relay asks the agent.
3. The agent issues the hold invoice described above. It journals the pledge before calling `new_invoice`.
4. The page checks the invoice with its own node, as for a tap:
   - payee, amount, fee and sha256;
   - that it is for the goal and option the viewer picked;
   - that it stops being payable within 10 minutes of the goal's end. An invoice payable for longer can't belong to this goal.
5. The page pays through the hub.

The money stays held in the viewer's channel until the goal ends. The pay page's meter shows it as held in goals. It also counts against the viewer's spending limit, like a tap in flight.

The relay keeps two limits per viewer:
- at most 3 pledge invoices unpaid at once;
- at most 10 pledges held on one goal (up to 20 by configuration, the TLCs one viewer channel carries).

**When the goal ends.** The agent follows these steps:
1. It stops taking pledges. A payment that arrives after the decision is released as `late`. An invoice handed out but not yet paid is cancelled, so a payment still on its way fails; the agent tells the relay it was released as `late`, so the viewer's page can say why.
2. It asks the relay for H's count. The relay reads H's `list_channels` and counts the committed outbound TLCs to S for the hashes it handed out for this goal. It signs the count with its count key and sends it back. The agent waits up to 5 s for the count. A goal the streamer cancels is counted too, so its record shows that every pledge H saw was released.
3. It decides from the TLCs that are live on S, and journals the decision:
   - **goal:** hit if the total reaches the target;
   - **vote:** the option with the most money is picked; a tie goes to the option that reached its total first. Pledges to other options are released as `lost`.

   If H's count differs from what S holds, the agent logs a `hub_count_differs` anomaly.
4. It fires the reward effect, and settles only once the overlay has acknowledged it. Each attempt has its own fire id. Transient refusals are retried for up to 30 s:
   - VTube Studio's queue is full, or the hotkey is cooling down;
   - the overlay is reconnecting;
   - the overlay didn't answer in time.

   If the reward never fires, a refundable goal releases every pledge as `reward_failed`. Viewers are charged only once the effect has fired, as with taps.
5. It settles the pledges that count (every pledge for a reached goal, or the picked option's in a vote) and cancels the rest, retrying until each one is final.
6. It signs a `GoalRecord`. The record lists:
   - every pledge's hash, option, amount and outcome;
   - the totals and the result;
   - whether the reward fired;
   - the hub count's digest.

   The relay checks the signature against the outcome key it pinned for this streamer. It then publishes the record and H's signed count at `GET /api/s/:slug/goals/:id/log`.

**Keys and statements.**
- **Signatures:** secp256k1 over sha256 of `crowdcue goal outcome v1\n<canonical JSON>`. Hub counts use the same scheme with `crowdcue hub count v1`.
- **Canonical JSON:** keys sorted at every level, no spaces.
- **Keys:**
  - S's outcome key = labelledKey(seed, `crowdcue/outcome-key/v1`), sent in the agent's hello;
  - H's count key = labelledKey(relay secret, `crowdcue/hub-count-key/v1`), sent in the relay's welcome.

  A signature of one kind can't pass as the other, or as a sign-in or a CKB transaction.

**What a viewer's page checks** (`checkGoalLog`, run in the browser once the viewer's pledges have ended):
- S's signature over the record;
- H's signature over its count, and that the record names that exact count by digest;
- that every pledge H saw held is in S's record with the same amount, so S can't leave one out;
- that the totals add up and the charges follow the rules:
  - nothing charged on a refundable miss;
  - nothing charged to a vote option that wasn't picked;
  - nothing charged if the reward didn't fire;
- that the viewer's own pledges appear with the outcome their own node saw. A settled pledge is backed by the preimage the viewer holds.

The page shows "Signed by the streamer's node, counted by the hub; your pledge is in it, as your wallet saw", or the first problem it found.

**Restart.** The goal journal (`goals.jsonl`) records every pledge and every decision. On start, the agent:
- re-arms open goals;
- releases held pledges whose TLC went while it was down;
- closes goals whose time ran out;
- carries out a journalled decision without deciding again;
- sends the relay the views and outcomes of the last 24 h, in case a message was lost.

**On stream.** The overlay shows up to two goal cards:
- a goal's bar fills toward its target;
- a vote shows one bar per option, with the leader marked;
- each card counts down on the agent's clock, corrected from its pings.

An ended goal stays on screen for 15 s with how it ended, for example "Reached! Hat rain fired", "Missed · every pledge released" or "Picked: 🌾 Cozy farm · other pledges released". The wording rule holds everywhere: pledges are charged or released, an option is picked, and nothing is a bet, a win or a payout.

**Measured.** `pnpm e2e:goals` runs on the local devnet and writes `docs/m3/goals-e2e.json`. Four viewer nodes, each with its own channel to the hub, pledge 15 times each through H to S, so 60 pledges per goal. It passes 49 of 49 checks in 13.1 s, not counting channel opens. The numbers below are from that run.

| Step | Result |
|---|---|
| A: 60 pledges, goal hits | All 60 held on S and on H 1,492 ms after the first request. All 60 charged 866 ms after the close. The reward fired once. Each viewer paid exactly their pledges plus 5%. |
| B: 60 pledges, goal misses | All 60 released 1,435 ms after the close. Every balance unchanged. |
| C: vote, three options, 12 pledges | The option with the most money was picked and its effect fired. Viewers paid only for that option's pledges. The rest were released as `lost`. |
| D: streamer cancels, 8 pledges | All released as `cancelled`. H's count (8) is in the record. |
| E: all-pay, misses, 4 pledges | All charged. |
| F: agent killed with 12 held | H kept holding all 12. After the restart the goal was back with all 12 in 63 ms. It closed and charged all 12. |
| Afterwards | 0 payments in flight on any channel, 0 pledges pending, 0 goals open, 0 anomalies. |

After each step, each viewer's `checkGoalLog` passes: S's signature, H's count matching S's record, and the viewer's own outcomes.

Balances are read only after two readings in a row show nothing in flight and agree. fnn marks a fulfilled TLC as removed a moment before it takes the amount off `local_balance` (both come from the stored channel state), so a single quiet reading can be stale. One run caught exactly that: a viewer looked one pledge short while the hub and the streamer had the full amount.

`pnpm e2e:browser` pledges from the real pay page in headless Chromium:
- a goal reached with two pledges: each was held under 0.1 s after the press, and both were charged under 0.2 s after the close;
- a vote that missed its minimum: the pledge was released;
- each time, the page checked the signed record itself, and the overlay page showed the bar and how the goal ended.

### Expiry table

Payments go through H as a trampoline node. The trampoline adds a fixed 3 × 4 h + 160 min on top of the final delta (`graph.rs`, `trampoline_forward_expiry_delta`). fnn also holds back a 4 h random-padding reserve from `tlc_expiry_limit`. With the limit at 24 h, the padding is forced to k = 1.

| Payment | V→H TLC | H→S TLC | Backstops |
|---|---|---|---|
| Effect | 22 h 40 m (measured 22.67 h) | 8 h to 18 h 40 m: H, as trampoline, adds random padding of 4 h steps within the budget (measured 18.67 h) | App cancels after 10 s without an ack. If the app is gone, S fails the TLC back about 2 h 40 m before its expiry: the payment ends `Failed` (`ExpiryTooSoon`) and no channel closes (measured, spike 11c run 2). H would force-close H→S about a minute after that, but only if S failed to act. |
| Pledge | 21 h 40 m (measured 21.67 h) | 7 h to 17 h 40 m (measured across 60 pledges: 7.0–17.7 h, p50 15.0 h) | App cancels at goal end. Same S and H backstops. Settled pledger gone → H force-closes V↔H about 2 h 40 m before the V→H expiry. |

What this costs: if every app-level cancel fails, a viewer's tap can stay locked for up to about 22 h instead of 12 h. App cancels normally release within seconds (spike 4: cancel p50 11.9 ms), so this only matters when the agent is down for hours.

Limits that keep k = 1: effects 22 h 40 m ≤ L < 26 h 40 m, pledges 21 h 40 m ≤ L < 25 h 40 m. The single 24 h limit fits both.

The hint-route numbers this replaces were 12 h / 8 h for effects and 11 h / 7 h for pledges. Spikes 4 and 11 re-ran over trampoline and pass.

Spike 11c measured what happens near expiry when nobody cancels. On an 8 h H→S TLC, S failed the TLC back at 5 h 20 m held, 2 h 40 m before the expiry. Both TLCs were gone within the same one-minute poll, the viewer's payment ended `Failed` (`ExpiryTooSoon`), and both channels stayed open.

The agent still never relies on this backstop. It leaves S's invoice `Received` with no TLC behind it, and fnn would still accept `settle_invoice` on it. If S were down too, H's force-close would come only about a minute later (from fnn's source). So the agent cancels at goal end and on every restart, and its restart reconciliation releases any invoice with no TLC behind it.

### Terminal errors

`invoiceTerminal()` maps fnn's messages to outcomes. The agent treats them as success for idempotent retries.

| fnn message | Outcome |
|---|---|
| `Invoice is already paid`, `invoice can not be canceled, current status: Paid` | `already_settled` |
| `Invoice is already cancelled`, `... current status: Cancelled` | `already_cancelled` |
| `Invoice is still open` | `not_received` (don't settle) |
| `Invoice is already expired` | `expired` |
| `invoice can not be canceled because payment preimage already exists` | `has_preimage` |

## 4. Reading channel state correctly

`list_channels[].pending_tlcs` also lists cancelled TLCs (`RemoveAckConfirmed`) until the next commitment round on that channel. On an idle channel that can be indefinitely (spike 11, finding 1). So:

- **Held money** = `heldTlcs(channel)` (`Committed`). Use it for the hub's pledge count, goal totals and the dashboard.
- **Anything still moving** = `liveTlcs(channel)`. Use it for quiescence checks, "End stream" draining and reconciliation.
- **Never** count raw `pending_tlcs`.
- **Balances.** A held TLC doesn't reduce `local_balance`; it is reported in `offered_tlc_balance` / `received_tlc_balance`. `local_balance` moves only once the TLC is fully removed, so read balances after quiescence.
- **The payer's node says "paid" first.** `get_payment` reports `Success` a moment before `list_channels` shows the TLC gone and the balance moved. The pay page therefore reads its channel again after each tap ends (100 ms, then doubling, for about 3 s) until nothing is held that no tap accounts for. Reading once left the wallet showing the old balance for up to 5 s.

## 5. Node configuration

**H**, as built ([infra/hub/fnn-testnet.yml](../infra/hub/fnn-testnet.yml)):
```yaml
fiber:
  listening_addr: "/ip4/0.0.0.0/tcp/8228"
  reuse_port_for_websocket: true   # streamers' nodes over TCP, browser wallets over WebSocket, one port
  store_sync_writes: true
  bootnode_addrs: []
  announce_listening_addr: false
  announced_addrs: []
  auto_announce_node: true         # its announcement carries a name and no address
  announced_node_name: "crowdcue-hub"
  min_outbound_peers: 0
  max_inbound_peers: 512
  pending_channels_number_limit: 300
  auto_accept_channel_ckb_funding_amount: 0   # the relay accepts registered viewers' channels itself
rpc:
  listening_addr: "127.0.0.1:8227"
  enabled_modules: [channel, payment, graph, info, invoice, peer, pubsub, watchtower]
ckb:
  udt_whitelist: []                # CKB channels only on testnet (see "Dollars" below)
```

What changed from the plan:
- **No address, rather than no announcement.** H announces itself with an empty address list. Nodes therefore reach it only at the addresses the relay hands out, and none of them sees a private address. That would get H banned (§3, "A viewer's node must accept the address its hub announces").
- **Spike 14's outcome: fnn's default `peer_message_policy`, untuned.** In every WAN load run, the limits were the hub's disk and CPU ([benchmarks.md](benchmarks.md)), not peer admission. Every streamer's channel from H was still ready at the end, and no agent logged an anomaly. The relay's own caps keep each link well below fnn's default: taps 4 a second per streamer (burst 16), 2 a second per viewer, pledges 10 a second ("Admission", §6). `pnpm drill:overflow --control` shows what happens without them.
- **No test-USD on the hosted hub.** The devnet mints and whitelists it, and a streamer there can price in it end to end ("Prices in dollars", §2). On testnet the hosted hub whitelists no token, so prices show in CKB.
- **No `sync_network_graph: false`.** It isn't in the hosted config. H keeps fnn's default.

**S**, as built ([infra/streamer/fnn-testnet.yml](../infra/streamer/fnn-testnet.yml)):
- not announced, and `store_sync_writes: true`;
- `auto_accept_channel_ckb_funding_amount: 0`: the agent accepts H's channel itself, and only H's;
- RPC on loopback, and the built-in watchtower on (fnn's default);
- no bootnodes. The agent dials H at the address the relay's welcome names: `hub.p2pAddress` in the relay's config, or else H's first announced address. `CROWDCUE_HUB_P2P_ADDRESS` on S overrides it.

**S's container** ([infra/streamer](../infra/streamer/README.md)) is one image:
- **Contents:** the pinned official fnn image, plus Node 22 and the agent bundled into one file, with the overlay page and the studio.
- **Why one:** fnn's RPC stays on loopback, so the agent has to run beside it. One container also means one volume (`/data`), and one thing for a streamer to deploy.

The entrypoint:
- **First start:** makes fnn's CKB key, or takes `CKB_SECRET_KEY`. fnn encrypts it in place with `FIBER_SECRET_KEY_PASSWORD`.
- **Every start:** writes fnn's config from the image's template, so an image update brings its config with it.
- **Secrets:** gives each process only its own. fnn never sees the seed or the tokens, and the agent never sees the key password.
- **SIGTERM:** stops the agent first, which finishes the taps in flight (up to 25 s), then fnn. Give the container a 40 s grace period.
- **A crash:** if either process exits, it stops the other and exits, and the restart policy brings both back.

The agent's config can come from environment variables alone (`CROWDCUE_*`). With no effects set, a CKB streamer starts with three on-screen alerts.

Measured by `pnpm e2e:image` on devnet B:
- the image is 423 MB;
- fnn and the agent answer 1.5–2.5 s after `docker run`;
- `docker restart` drains and stops in 0.2–0.3 s;
- a tap fires again about 4 s after the restart began, on the same channel. The agent answers at about 2.8 s, then the relay waits until the node has dialled the hub (§3, "Relay and agent find each other").

**V** (fiber-js YAML):
- H as the WSS bootnode;
- `announce_private_addr: true` wherever H is reached at a private address (§3, "A viewer's node must accept the address its hub announces");
- test-USD whitelisted;
- `standalone_watchtower_rpc_url` → `watch-proxy` with the viewer's token.

The `cch` module stays disabled until roadmap phase 3 (Lightning-in through a cross-chain hub).

**Caps** (the full table is in §3, "Effects as built"):
- at most 20 concurrent fnn RPC calls;
- at most 4 effects/s sent to a streamer's overlay, and 60 held or firing at once (agent);
- at most 2 taps/s per viewer with a burst of 4, and 6 unpaid invoices per viewer (relay).

## 6. Viewer safety: W, idle channels, #1791

**Force-close recovery.** A browser node has no watchtower of its own. Its channel secrets also exist only in IndexedDB, so if IndexedDB is wiped, the keys go with it.

- **Watchtower.** Each viewer node registers with W through `watch-proxy`. The proxy:
  - allows only `create_watch_channel` and the `update_*` calls;
  - blocks `remove_watch_channel`;
  - accepts a viewer's URL only if the HMAC in it matches that viewer's node and lock (the plan said Biscuit tokens; one HMAC does the job, see "As built" below).
- **Sweep-back.** After a force-close, W settles to its own key. A sweep job then pays each viewer's share, minus fee, to the viewer's passkey-derived address and logs it publicly. Spike 3 measured this: settled 19 s after the force-close on devnet, with 0.00001559 CKB lost to fees.

**The W link is fragile (spikes 3 and 3b).** fiber-js opens its WebSocket to W once, inside `start()`, and never reopens it.
- `start()` succeeds even when W is down; it took 1,031 ms with W's port closed. The socket is then dead from the start. Every forward fails with `WebSocket connection failed; restart required`, and W never learns of the channel. Not recoverable.
- A W restart kills the socket the same way for the rest of the session. W keeps a stale snapshot. If H then broadcasts a later commitment, W can't settle it: the viewer's share sits in the commitment-lock cell. H does not take it.
- Failed forwards are logged only inside the node's worker. The page cannot see them.
- After the link is restored, the next commitment round brings W fully up to date, because every update carries the latest settlement data. In spike 3b E2 (node restarted, then one tap) W recovered 468.5 CKB in 20 s. In E3, a node restart **with no tap** was enough: W settled the correct latest balance (479 CKB) in 22 s. Restarting the node re-sends the current state. Each phase ran once.
- Revocations sent while the link was down are lost. H could broadcast one of those revoked states without being punished. H is the operator, so this goes in the trust model.

So the link is managed this way:

1. **`watch-proxy` owns the upstream link.**
   - The browser's WebSocket ends at the proxy, not at W.
   - The proxy appends each call to a durable log and acknowledges only after the write. It then forwards to W, retrying and replaying across W restarts.
   - A W restart therefore never reaches the browser.
2. **The page tracks the proxy's boot id.**
   - The page reads `GET /health` (status plus boot id) before `start()`, every 30 s, and before each tap.
   - **Proxy unreachable before start:** don't start the node. Show "Protection offline, taps paused".
   - **Boot id changed or the proxy restarted:**
     1. pause taps;
     2. `stop()` and `start()` the node with the same keys and IndexedDB;
     3. resume. The restart alone re-sends the current state (spike 3b E3). If later runs contradict that, add a resync round that moves no money: the relay gives the page a hold invoice from H, the page pays it, and the relay cancels it.
3. **Taps wait for protection.** While the link is in doubt, the pay page shows "Reconnecting protection…" and sends nothing. Any commitment round made then could leave a revocation W never sees.
4. **W's fee float is many cells.** W pays settlement fees from its own lock.
   - With one fee cell, settlements go roughly one per block. Spike 3c: 7 simultaneous force-closes took 41.9 s with 112 `Not enough capacity` retries; with 21 cells, 16.7 s and none.
   - So keep at least 50 fee cells, refilled by the splitter job.
   - The sweep job spends only settlement outputs, never fee cells, and re-checks that each input is live. In spike 3c a naive sweep picked a cell W had just spent and failed.
5. **Stuck-cell recovery (not built).** Spike 3 left 468.5 CKB in a live commitment-lock cell. W holds the viewer's settlement key; only the settlement data is missing, and H has it. An operator tool that feeds W the data from H's store would recover such cells. This is a runbook item.

**Passkey keys (spike 6).**
- `packages/keys` derives the CKB key (one per passkey) and the fiber node key (one per device) from the PRF output.
- In Chromium, a passkey that moves without its PRF secret gives no PRF output, which the page reports as `no_prf`. A provider that hands out a new secret instead would yield different keys, so a different address.
- So the relay records each viewer's lock args at first funding. The page refuses to start a node when a sign-in derives different args, and points the viewer to a device that still matches.

**Idle channels.** Safari deletes IndexedDB after 7 days without use. So H:
- cooperatively closes a viewer channel at 5 days or less while the viewer is online;
- force-closes at 7 days otherwise, with W recovering the funds.

**#1791** (a 14–30 s disconnect can force-close). V disconnects from H when the page is hidden or on `pagehide`, and reconnects when it becomes visible. H also disconnects viewers with stale heartbeats. No Wake Lock.

### As built (M4)

**Watch proxy** (`services/watch-proxy`).
- **The URL is the credential.** The relay gives each signed-in viewer a URL of the form `/w/<node pubkey>/<lock args>/<token>`. The token is an HMAC of the pubkey and lock args under `watchtower.secret`, a secret the relay and the proxy share. The proxy refuses any other URL. No Biscuit tokens are used: one HMAC does the job.
- **What passes to W.** Only `create_watch_channel` and the `update_*` calls are forwarded. `remove_watch_channel` is answered but never forwarded: a node sends it when H force-closes, which is exactly when W must keep watching.
- **First to register owns it.** A channel, or a payment hash, belongs to the viewer that first registered it. Another URL's calls about it are refused.
- **Journal first.** Each call is written to the proxy's journal before it is answered, then forwarded to W in order and retried until W takes it. Measured by `pnpm drill:wdown`: with W down, 27 updates queued. They were forwarded 3.2 s after W started, and the force-closed channel came back to the viewer 20.6 s after the close.

**Sweep-back** (`sweep.ts`). The proxy names a settlement's owner from its own journal, never by asking H:
1. Follow the settlement's input 0 back to the commitment transaction. That transaction's input 0 is the channel's funding cell.
2. The funding cell's lock args name the channel's two MuSig2 funding keys.
3. The viewer's node sent both keys when it registered, under a URL whose lock args the relay vouched for.

What the sweep pays and how:
- **Amount:** the viewer gets what the settlement took out of the commitment cell, less W's fee. W's float stays as it was.
- **Ledger:** each sweep is written down before it is sent, and a viewer is credited once per settlement transaction.
- **Dust:** a share under 61 CKB waits for the viewer's next one. If nothing comes within `dustAfterMs`, W tops it up to a cell.
- **Float:** each sweep splits W's merged float back into cells of about `floatCellCkb`.
- **Measured** (`pnpm drill:wipe`): returned about 20 s after H's force-close, with under 0.0001 CKB lost to fees.

**Protection on the page.** The page's `protection` state is `none`, `checking`, `ok`, `offline` or `reconnecting`.
- Paid taps wait while it isn't `ok`.
- A new proxy `bootId`, or `connected: false` on the page's own health URL, makes the page stop and start its node with the same keys and data. That re-registers everything with W.

**#1791 as built.** Measured by `pnpm drill:hide`.
1. **The page leaves H** when hidden, once nothing of its own is in flight (at most 5 s), or at once on `pagehide` or `freeze`.
   - It reports `visible: false` to the relay only after it has left, so the relay never drops a node mid-payment.
   - It dials H again when shown.
   - Measured: left 24 ms after the last payment ended; charged about 1 s after being shown again.
2. **The relay drops quiet nodes.** A node whose page has sent no presence beat for 30 s (`presence.staleMs`, checked every 5 s) is disconnected by H. Pledgers are also checked right before a goal is counted.
   - Measured: a page frozen without warning was dropped after 32.5 to 33 s. It was back 2.1 s and 5.2 s after thawing (two runs), and charged.
3. **The page watches its link.** fiber-js never redials a bootnode that was down when the link dropped. So every 5 s the page checks `list_peers`, and dials H when H has been missing twice in a row.
   - Measured by `pnpm drill:hub`: back 3.1 s after H restarted.
4. **Control** (`pnpm drill:hide --control`, neither defence): H force-closed the frozen page's channel **30.1 s** after settling the pledge to it, and W returned the balance.

**Idle channels as built** (`services/relay/src/idle.ts`). Only channels H accepted (viewers' channels) are considered.
- **When a channel counts as used:** its balances or pending TLCs changed since the last check (a fingerprint), or anything is pending. The relay also records when each viewer's node was last seen: at sign-in, and on visible presence beats (at most one record a minute).
- **Cooperative close:** unused for `coopAfterMs` (5 days) while the node is connected.
- **Force close:** the viewer unseen for `forceAfterMs` (7 days), and only if a watchtower is configured. Otherwise the relay logs it once.
- **Never** while anything is pending. The clock survives relay restarts.

**Admission.** The relay also caps what all viewers together send one streamer: taps 4 a second (burst 16), pledges 10 a second (burst 30). Above that a tap is refused as `busy` before any invoice is handed out. This keeps H's traffic to S far below fnn's per-peer limit: 200 messages a second (burst 400), with a 10-minute ban after 20 drops, which would outlast #1791's 30 s.
- Measured by `pnpm drill:overflow`: 80 taps at once, then 16 a second for 10 s. S's link to H never dropped.
- `--control` (no cap, S's limit cut to a tenth): a burst of 32 taps made S drop H once. It was back 2.0 s later with its channel open and nothing stuck.
- See runbook.md, "More taps than a stream can take".

**Pay page:**
- headers COOP `same-origin`, COEP `require-corp`, and a CSP with `script-src 'self' 'wasm-unsafe-eval' blob:` and `worker-src 'self' blob:` (built, M1);
- one tab owns the node: a Web Lock per wallet database, and a second tab says "Crowdcue is open in another tab" instead of starting a second node on the same data (built, M1). It offers "Use it in this tab": the tab holding the wallet hears it on a BroadcastChannel, lets a payment it is sending finish (8 s at most), stops its node and lets go of the lock, and says "Your wallet moved to another tab" with the same button to take it back. The new tab reloads and starts the node from the same database (built; the browser e2e moves it there and back, with a tap fired in between: 0.97 s to the second tab and 0.91 s back on devnet B);
- in-app browsers (Instagram, Facebook, TikTok, Snapchat, LINE, WeChat, LinkedIn, X, Discord, and any Android WebView) are detected and told to open the page in the browser; on Android with a Chrome link (built, M2).

## 7. Onboarding (M2)

A new viewer's path as built: overlay QR code → the pay page → a first tap that makes a passkey and fires free → a channel the treasury funds while free taps keep working → a spending limit → paid taps → withdraw. `pnpm e2e:onboarding` runs all of it in headless Chromium with a virtual passkey authenticator, against real fnn nodes on devnet B; `pnpm e2e:onboarding:testnet` runs the same checks on the public CKB testnet (45 at its last run there, before the `keys_changed` step was added). Measured with a fresh browser profile, over three passing runs on devnet B and one on testnet:

| Step | Devnet B | Testnet |
|---|---|---|
| QR code scanned → effects on screen | 0.18–0.23 s | 0.22 s |
| QR code scanned → first tap fired (passkey made, signed in, free tap held, fired, settled) | 0.73–0.88 s | 0.85 s |
| The tap itself | 0.27–0.34 s | 0.33 s |
| Funded channel ready, from the scan | 9.6–14.1 s (the open itself 8.4–12.6 s; a devnet block every second) | 114 s (the open itself 110 s) |
| Reload → passkey → same wallet ready | 0.8–1.4 s | 4.5 s |
| Withdraw → money on chain | 2.7–3.6 s | 21.6 s |

An earlier testnet run, while the public CKB RPC (`testnet.ckbapp.dev`) was timing out, took 282 s for the first viewer's open, and failed 2 of 39 checks on the second viewer. Waiting on that RPC held the hub's node up for 20–85 s at a time: the page gave up on a free tap that then fired, and on a funding signature the relay was still working on. Both are handled now (below).

The latest testnet run (17 Dec 2026, about 10:16 UTC, [docs/m2/testnet/onboarding-e2e.json](m2/testnet/onboarding-e2e.json)) passed all 49 checks, after the local testnet wallets were topped up from the faucet: QR code to first tap fired in 0.82 s, the tap itself 0.35 s, funded channel ready 96 s after the scan (the open itself 93 s), reload to the same wallet 1.5 s, withdraw on chain in 18.5 s. The browser run on testnet passed 99 of 99 the same morning ([docs/m1/testnet/browser-e2e.json](m1/testnet/browser-e2e.json)).

The run before it (also 17 Dec 2026, earlier) passed 38 of 39 checks:
- First viewer: QR code to first tap fired in 0.80 s, the tap itself 0.34 s, funded channel ready 122 s after the scan (the open itself 119 s), reload to the same wallet 1.4 s, withdraw on chain in 46 s.
- What failed: the second viewer's funded open (the wallet kept in the browser). The hub's local testnet wallet held about 248 CKB in one cell, still tied to the first viewer's channel, so it had no cell left to accept with. The relay logged that, and the page said "Nothing was spent. Try again in a moment." That is the hub being short of testnet CKB, not a Crowdcue fault; the treasury can keep the hub's wallet stocked with spare cells for this (`hubFloat`), which this run didn't use.
- It also showed a relay bug, now fixed. After six minutes the relay tried to drop that unaccepted open, and `abandon_channel` answered "not found": fnn stops only channels it has accepted (ones with a channel actor), while it lists an open still waiting for acceptance from memory. The relay asked again on every 300 ms pass for 10 minutes, 1,762 times. It now notes such an open once, leaves it alone while fnn lists it (it holds none of the hub's cells), and counts it (`ghostOpens` in the hub's stats). fnn forgets such an open when the viewer's node disconnects (checked in `pnpm e2e:real-money`).

Both columns are one Mac, with the hub, the streamer's node and the browser side by side: they show what Crowdcue and the chain add, not what a phone on a mobile network sees.

**Keys.**
- `packages/keys`: the CKB key is HKDF of the PRF output, one per passkey. The node key is HKDF of the PRF output and a device salt, one per device. The salt is random per credential and kept in the browser (`crowdcue.deviceSalt.<credential tag>`).
- The page never stores keys that came from a passkey. Each page load asks the passkey again: one prompt, and on a first visit the first tap on a card is that prompt.
- A passkey's node database is `/crowdcue-<chain>-<16 hex of the node key>`, so two passkeys used in one browser never share a database.
- Passkeys need a domain name: `localhost` or a dotted name, never an IP address. The relying-party id is the page's host name, so the pay page's domain is permanent.
- **Without PRF.** The browser says it has no PRF, or a passkey gives no PRF output, which comes back as `no_prf`. On test chains the page then offers a wallet kept in the browser's storage and makes it the main button. Test links with `#ckbKey=` use the same path. Never on mainnet.
- Chromium 160's virtual authenticator gives the PRF output at creation and the same 32 bytes on every later use. A credential copied to another authenticator without its PRF secret gives no PRF output (spike 6): in Chromium that is `no_prf`, not a different wallet.

**Sign-in.**
- The page gets a nonce naming the hub (`POST /api/viewers/challenge`), signs `crowdcue viewer sign-in v1\nhub: …\nnode: …\nnonce: …\n` with the CKB key, and gets a stateless HMAC bearer token for 12 h plus its account (`POST /api/viewers/session`). The page refuses a challenge that names another hub.
- A viewer is their lock args. At first sign-in the relay binds SHA-256 of the credential id to those args. A later sign-in with that credential and other args gets 409 `keys_changed`, and the page stops before starting a node (spike 6's rule). It says nothing was spent and offers "Choose another passkey": the page forgets that credential (its device salt stays) and goes back to sign-in with the reason, where the browser's picker offers every passkey, and "Make my wallet" starts a new one. The onboarding e2e answers one sign-in with `keys_changed` and checks the way back.
- Sign-in comes before the node starts. Free taps need only the session, not the node.
- If the relay can't sign a viewer in, paid taps on an open channel still work; they never needed a session.

**Free taps** (`sponsor` in the relay config).
- The hub's own node pays the streamer's hold invoice. The tap is held, fired and settled or released like any other, so the operator pays only for effects that fire, and a free tap that doesn't fire isn't used up.
- Defaults: 5 per viewer ever, effects up to 1 CKB, 25 per IP address per day, 2,000 per day. While a viewer has free taps, an effect they cover goes out free before any paid tap.
- Before sign-in, the cards use the terms the relay publishes for everyone. After it, the viewer's own count.
- The counts survive a relay restart when `dataDir` is set.
- A hub busy with the chain can take many seconds to take a payment: 20 s on testnet while its node waited on the public CKB RPC. The relay answers the page within `answerWithinMs` (default 5 s) whatever the hub is doing, and follows the payment in the background; the tap's status then says fired or not charged.
- A `send_payment` call that got no answer counts as possibly sent and is followed. One the node refused, with no payment behind it, is not sent. A release reported after an effect fired never replaces the fire.

**Funded channels** (`treasury` in the relay config).
- Slot keys are HMAC(treasury key, index), each with its own lock (spike 7). A slot holds funding + fee allowance + the 62 CKB change floor: 363 CKB for a 300 CKB channel. The treasury tops slots up from its main key in one transaction.
- Flow:
  1. `POST /api/viewers/funding` reserves a slot for this viewer for 5 min (the grant).
  2. The viewer's node calls `open_channel_with_external_funding` with the grant's funding lock, `shutdown_script` = the viewer's lock, and `public:false`.
  3. The page sends the unsigned funding transaction to `POST /api/viewers/funding/:id/sign`. The relay checks that the hub has a pending channel with this node at this id, and that the transaction has exactly one funding-lock output, spends no more than funding + allowance from the slot, and returns the change to the slot. Then it signs.
  4. The page submits the signed transaction. A second submit's "already been submitted" counts as done.
- The checks in step 3 ask the hub and read the chain, which on a public CKB node can be slow. The page waits up to 45 s for the signature, and asks again after no answer, a 5xx or `busy`, until the grant runs out; signing the same transaction twice is harmless. A hub that doesn't answer the relay gets the page a 503 to ask again, not a refusal.
- Slot states: `free → granted → signed → free` when the transaction commits, or `signed → rotating → free` when it isn't on chain after 20 min; the treasury then moves the slot's cells so the old transaction can never land.
- Limits: 1 funded channel per viewer ever (one in CKB and one in the token, with `treasury.udt`), 5 per IP address per day, 200 per day. When every slot is in use the answer is 503 `busy` with `retryAfterMs`; the page shows "queued" and asks again.
- Channels in a token have slots of their own: see "Funded channels in a token" (§2).
- A reload in the middle of an open finishes the saved open (`crowdcue.funding.v1`) instead of asking for a new grant.
- The money is the viewer's. Measured: 300 CKB funded gives a 200 CKB balance. After 0.3675 CKB of paid taps, the withdrawal returned the 199.6325 CKB balance plus the 100 CKB deposit, less a 538-shannon fee.

**Opens that never finish** (probe M2, part E). If the opener abandons an external-funding open, fnn leaves the acceptor in `SigningCommitment` for ever, holding one of H's cells; the next open then failed with `capacity not enough`. So:
- the relay abandons acceptor-side unsigned opens (`NegotiatingFunding`, `CollaboratingFundingTx`, `SigningCommitment`) older than `accept.staleOpenMs` (default 6 min; it must be longer than the 5 min grant);
- it also drops a viewer's unsigned opens when that viewer gets a new grant and when a grant expires;
- the page drops its own unsigned opens older than 30 s before opening.

**Spending limit.**
- "How much may taps spend?" with a few choices; kept per node in the browser (`crowdcue.budget.v1`). Paid taps wait for a limit. Free taps don't.
- A channel the viewer funded with their own CKB: the limit is what they brought, less the deposit. A funded channel, whatever holds the keys: the viewer chooses. A browser wallet from before limits existed: its balance.
- The meter reads Spent · Held · Left. A tap that would go over is refused in the page before anything is sent.

**Keeping the wallet.** Once the channel is ready, the page asks `navigator.storage.persist()`. Headless Chromium said no, which is normal without site engagement. On WebKit (Safari and every iOS browser) the page also says the browser deletes the site's data after 7 days without a visit.

**Moving the wallet to another device** (`services/relay/src/devices.ts`, built).
- A passkey that syncs (iCloud Keychain, Google Password Manager) gives the same CKB key, so the same wallet address, on every device it reaches. The node key also takes the device salt, so each device runs a node of its own, and a channel lives in the node that opened it. Moving the wallet is closing the old device's channel, so its money comes back to the wallet's address, and opening one on the new device from it.
- At sign-in the page also signs `crowdcue viewer node v1\nhub: …\nviewer: …\nnonce: …\n` with its node key (`nodeSignature`). The relay then records that node as one of the wallet's devices, 8 at most. A node counts only with that proof, so naming a channel that isn't this wallet's gets 404.
- `GET /api/viewers/elsewhere` lists H's channels with the wallet's other devices: the balance on that side, open or closing, and whether that node is connected to H now. The page shows each one above the setup, or under the balance, with "Bring it here".
- `POST /api/viewers/elsewhere/close`:
  - the device connected: H closes the channel cooperatively with it (fee rate 0x3fc, as the page's own withdrawals);
  - the device offline: H force-closes it, only when a watchtower is configured, and W returns the viewer's share to the same lock, as for an idle channel. Without W the answer is 409, "open Crowdcue there and withdraw";
  - refused while a payment on that channel is pending (409, try again in 30 s), and when it is closing already.
- The money goes only to the shutdown lock the wallet set when it opened the channel, so asking can't send it anywhere else.
- The page remembers what it asked for and says the money is on its way until the wallet's L1 balance has risen by that much (1 CKB allowed for fees), even once H lists the channel no more; it reads L1 every 3 s meanwhile. Money spent from the address in the meantime (a channel opened from it) is taken into account, and two returns at once are matched in the order they were asked for.
- The old device's page sees its channel closed and goes back to setup.
- `pnpm e2e:devices` runs it with three browser profiles holding one wallet (one CKB key, three node keys), 23 checks on devnet B: device B brings device A's channel over with A online, opens its own channel from the money and taps; then B's browser closes and device C brings B's channel over by force. Money at the wallet's address after the click: 7.4 s for the cooperative close, 20.1 s for the forced one, which lost 1,685 shannons to two transaction fees. On testnet and mainnet a forced close waits one epoch, about 4 hours, before W can settle, and the page says so.

**The overlay's QR code.** The relay names the pay page in its welcome to the agent (`publicUrl`, or `http://localhost:<port>`). The agent forwards it to the overlay, with a fresh welcome when it changes; `payUrl` in the agent's config overrides it. The overlay draws a QR code at error-correction level M with the short link under it, in the bottom corner away from the alerts (`&qr=` moves it or turns it off). The e2e reads the code back off a screenshot.

**Not built yet.**
- Real-device passkey runs (spike 6): iOS Safari, Android Chrome, Windows, and hybrid QR sign-in. The e2e uses Chromium's virtual authenticator.

## 8. Restart reconciliation

fnn 0.10.1 has no `list_invoices`. On every start, before the agent issues invoices, it:

1. collects payment hashes from the **live inbound** TLCs on all of S's channels;
2. calls `get_invoice` on each;
3. cancels anything `Received` or `Open` that it has no live decision for, such as an effect awaiting an ack that never came, or a pledge whose goal has ended;
4. treats terminal errors as already final.

The prototype is `tools/spikes/src/reconcile.ts` (`pnpm reconcile`).

**As built for effects (M1).** The agent also has its own journal, so it knows what it decided:
- a tap whose ack was journalled is settled, but only if its TLC is still there: on an open channel, or on a force-closed channel before its expiry (fnn's watchtower claims that one on chain once it has the preimage);
- a tap that was held or firing without a recorded ack is released (reason `restart`): the agent can't know whether it fired, and the rule is that a viewer is never charged on a guess;
- a tap paid while the agent was down is released;
- held money for an invoice the journal doesn't know is cancelled (`unknown_invoice`);
- a release that was journalled but may not have reached fnn is cancelled again.

**When the TLC went while the agent was down.** If S's agent stays down for hours, fnn fails a held TLC back near its expiry but leaves the invoice `Received` with nothing behind it (spike 11c). fnn would still accept `settle_invoice` for it: it stores the preimage and returns OK, though no money moves. So for a journalled ack with no TLC, the agent asks `get_invoice` first:
- `Paid` means the settle went through before the stop, and only the record was lost. The tap is recorded as settled.
- Anything else means the viewer kept the money. The tap is released as `settle_failed`, logged as a `fired_not_charged` anomaly, and the invoice is cancelled.

A `handed` tap whose invoice is `Received` with no TLC is released and cancelled too, so fnn's invoice ends instead of staying `Received` for good.

Only then does the agent cancel its old pool and issue new invoices. Measured in `pnpm e2e:native`: after a kill with money held, the next start released it in 0.3 s and the viewer was not charged.

**A pledge reported twice.** fnn's store-change events and the 2 s sweep can both report one pledge's arrival at the same moment. `GoalBook.received` handles one hash at a time, and re-reads the pledge after each fnn call: the goal may have closed and settled or released it meanwhile. Found by `pnpm e2e:goals` as `held -> held is not allowed`; two unit tests cover it.

**As built for goals (M3).** A held pledge is not released on restart, unlike a held tap: its goal has not been decided, and the money is safe where it is. The agent replays `goals.jsonl` as described in "Goals as built (M3)" above. It keeps open goals open, closes the ones whose time ran out, and carries out any journalled decision without deciding again. Measured in `pnpm e2e:goals`: the agent was killed with 12 pledges held, and H kept holding all 12. After the restart the goal was back with all 12 in 48 ms, and closing it charged all 12.

## 9. Trust model

| Party | Can | Can't |
|---|---|---|
| **H** (operator) | Delay or censor payments; see amounts and timing; sign a wrong goal count, which makes the goal's record fail on every viewer's page but moves no money | Take money in a channel; gain anything by broadcasting an old state (it would be penalised) |
| **W** (operator) | Hold a viewer's force-closed balance until the sweep pays it back | Act in normal operation; it only matters after a force-close |
| **S** (streamer) | Decide a goal's outcome, and sign the record of it | Take a pledge without settling it, and settling hands the pledger the preimage as proof of payment. Leave a pledge out of the record, or charge one against the goal's rules, without every viewer's page saying so: each page checks the record against H's signed count and against what its own wallet saw. |
| **Treasury** (operator) | Decide who gets a funded channel or a streamer's start-up grant, and refuse to sign | Take back a funded channel: the treasury signs only the funding transaction's inputs, and the channel closes to the viewer's own lock (or an address the viewer gives). Take back a grant, which is a plain payment to the streamer's node |
| **Relay** (operator) | Keep the pseudonymous activity record the pilot report counts (§11). See which chat account a viewer linked for each streamer, and the name their taps carry. For a streamer who connected Kick: read their Kick chat and post there as them, because it holds their Kick token (§3) | Read or post in a streamer's Twitch or YouTube chat: those tokens stay on the streamer's node. Put a name on a tap without the viewer's own session for that node |
| **Viewer** | Spend up to the limit they approved. The limit is kept and enforced by their own page, which holds the keys; the relay never sees it. | — |

Claim wording, used everywhere: "Non-custodial in normal operation; force-closed balances are recovered by the operator's watchtower and returned automatically."

The longer version, with where the money sits, what a viewer's page checks and what the hosted deployment runs, is [trust-model.md](trust-model.md).

## 10. What is live and what is mocked

The full table is in [live-vs-mocked.md](live-vs-mocked.md). In short:
- **Live:** the Fiber nodes, channels, payments, holds, goal records and drills, on the CKB testnet or a local CKB chain. None of it is real money.
- **Stand-ins:** VTube Studio, OBS and the three chat platforms in the automated tests; scripted viewers in the load runs.
- **Prices are in test CKB** in the demo and the hosted deployment. A streamer on a local chain can price in test dollars (test-USD, worth nothing) end to end: channels, taps, receipts, withdrawal and the watchtower's return (`pnpm e2e:dollars`, §2).
- **Synthetic, and labelled:** load numbers ([benchmarks.md](benchmarks.md)).
- **Real money:** none has moved. A capped real-money mode for one mainnet stream is built and checked on the local chain (§12).

## 11. Counting the pilot (M7 tooling, as built)

The pilot's numbers come from the relay, which sees every tap and goal, not from anything a streamer or viewer reports.

**The record** (`services/relay/src/activity.ts`). With a data folder, the relay appends one line per event to `activity.jsonl`. The events are `ActivityEvent` in the protocol package:
- `live`: a streamer starts or stops taking taps. The relay looks every 5 s, and before each visit, sign-in and tap, so a stream's start is always written before its first tap.
- `start`: the relay started. A stream it had as live ends there, as far as the record knows.
- `visit` and `signin`: once per address, streamer and day, and once per viewer and day.
- `tap`: from the session's outcome hook, once per tap. A free tap is marked when the hub pays it.
- `channel`: from the hub's accept loop.
- `goal`: from the goal's signed record, with the pledges this relay saw held that the record leaves out (`unrecorded`) and H's count.

A viewer is `v` plus an HMAC of their lock args under the relay's secret. Once a node has signed in, or proved it is one of a viewer's devices, its taps are the viewer's. Before that a viewer is `n` plus an HMAC of the node's key. The record has no keys, addresses or names. The operator holds the secret, so it could still check whether a wallet it already knows is in the record. `GET /api/pilot/activity` serves the file to the operator's `pilot.token` only.

**The report** (`tools/pilot`, `pnpm pilot:report`) counts the record against §8's targets:
- Streamers outside the team only. `--builder` streams are listed, not counted, and `--exclude` drops the team's viewers.
- A **session** is the stream taking taps. Windows less than 15 minutes apart are one session; a window shorter than 5 minutes with no taps doesn't count.
- **Opened** counts distinct addresses. **Tapped** counts distinct viewers with any tap.
- **Funded** is a viewer with three or more paid taps that fired. A paid tap needs a funded channel, so this also counts channels opened before the record began.
- **Came back** is a viewer with a paid tap in a streamer's first session who made another in a later session of the same streamer. Free taps don't count toward it (§7: treasury money is left out of retention).
- **Goals:** completion is hit out of hit and missed. Stuck pledges are `unrecorded` plus any difference between H's count and the record. Refundable and all-pay goals are reported side by side.
- Shares under 20 are written "x of y". Letters of intent are entered by hand.

**Checked** by unit tests in both packages. `pnpm e2e:dollars` also reads the record of its run: one free and four paid taps, each once; both devices of the wallet as one pseudonym; no key or address in it. It writes [m7/example-dollars-e2e.md](m7/example-dollars-e2e.md). `pnpm e2e:goals` finds its six goals in the record, with H's count agreeing and nothing left out.

**Not built:** the regulars check (Twitch `followed_at` dates from before the project) and any record of where a viewer came from (a raid, a QR scan, a chat reply).

## 12. Capped real-money mode (as built)

§8 of the plan ends the pilot with one capped stream in real CKB on the founder's channel, run only after the drills pass. Everything that stream needs is built. It hasn't been run: real money moves only with the founder's yes and a counsel review (§10 of the plan).

**The relay's caps** (`realMoney` in the relay's config). A relay on mainnet refuses to start without them, and with them it runs the same way on any chain. Defaults, all changeable:

| Cap | Default | Where it bites |
|---|---|---|
| One channel | 300 CKB, the 100 CKB deposit included | The hub never accepts a bigger open, or one in a token. fnn can't abandon an open it hasn't accepted, so the relay leaves it waiting, counts it once (`overCapRefused`) and says why once. fnn forgets it when the viewer's node disconnects. fnn lists an incoming open's funding without the opener's reserve, so the relay adds the 100 CKB back before comparing. |
| One effect or pledge | 20 CKB | An effect priced above it shows as above the hub's limit and is never handed out. A pledge above it is refused as a bad amount. |
| One wallet, one day | 60 CKB, the hub's fee included | Counted by the viewer's node key. A tap or pledge is held against it when the invoice is handed out, and counted as spent when it fires or is charged. A release frees the hold. Once a request would pass the cap, the relay refuses it with `spend_cap` before anything is paid. |
| One stream, one day | 1,000 CKB | The same, on the price the streamer takes. |

- **The day** is the UTC day. Spent totals are kept in the relay's store, so they survive a restart; holds are kept in memory and end with their invoices.
- **Nobody is given CKB.** Under the caps the relay refuses a treasury key and free taps at start: no funded channels, no start-up grants, no free taps. Viewers and streamers bring their own CKB.
- **Seen from outside:** `/api/health` has the caps, the day's totals and the counts of each kind of refusal. `/api/status` has the caps and the day's totals in CKB. A streamer's info carries what the stream has taken today and when the day resets.

**The pay page.** On a hub with caps it asks before any money moves:
- what the hub is ("This is real money" on mainnet);
- the four caps, and what the stream has taken today;
- that nobody is given CKB, that a payment is held until the effect fires, and that the watchtower returns a force-closed balance;
- where it isn't offered: Indonesia, Nigeria and the Philippines (§10 of the plan).

The viewer ticks "I'm 18 or over, an adult where I live, and not in …" and continues. Until then:
- there is no wallet card;
- every effect says "Read the terms first";
- the page won't open a channel, tap or pledge.

The answer is kept in the browser. The most a channel can be opened with is the cap. A refused tap or pledge shows the relay's own words and when the day starts again ("This wallet may spend 0.35 CKB a day here, and has 0.315 CKB of it spent or held. It starts again at midnight UTC").

**Mainnet nodes.** Each image carries an fnn config for mainnet next to the testnet one (`fnn-mainnet.yml`, and the pay page's `viewer-node-mainnet.yml`). They are made from the testnet files with fnn's own mainnet script table (`vendor/fiber/config/mainnet/config.yml`, v0.10.1). `CROWDCUE_NETWORK=mainnet` picks them:
- The entrypoints then need an explicit `CKB_RPC_URL`: there is no default mainnet RPC.
- The hub's config writer turns the caps on and picks mainnet's funding lock.
- The watch proxy's sweep recognises mainnet's funding and commitment cells when it returns a force-closed balance.
- The streamer's agent issues mainnet invoices.

Checked so far:
- fnn 0.10.1 loads the hub's mainnet config and resolves its contracts against a public mainnet RPC.
- The relay accepts the config the hub's writer makes from mainnet variables, and refuses one with a treasury key.

**Checked** by unit tests: the caps; the session and the goal desk under them; the hub's accept loop; the config rules; the pay page's gate; the viewer's copy. `pnpm e2e:real-money` runs the whole of it on the local chain with the caps set low enough to reach each one ([m7/real-money-e2e.json](m7/real-money-e2e.json), 28 of 28, with screenshots [m7/real-money-terms.png](m7/real-money-terms.png) and [m7/real-money-cap.png](m7/real-money-cap.png)):
1. A wallet with 500 CKB of its own sees the terms first, and no wallet card.
2. Once the viewer agrees, the wallet can bring at most 300 CKB. The 0.5 CKB effect stays above the limit.
3. Three 0.1 CKB taps fire (0.315 CKB with the fee). The fourth would pass 0.35 CKB, and the relay refuses it with nothing paid.
4. The public status shows 0.315 CKB spent and 0.3 CKB taken. A native node's 400 CKB open is never accepted.
5. The withdrawal returns the 500 CKB less the taps and the fees.

**Not done:**
- the stream itself, on mainnet;
- the studio showing the caps to the streamer;
- any check of where a viewer is beyond what they tick.

Running it is in [runbook.md](runbook.md) ("Running a capped mainnet stream").
