# M0 spikes

Each spike tests one assumption the architecture depends on, before we build on it. Raw output for every run is in [data/](data/), and the scripts are in [tools/spikes/src/](../../tools/spikes/src/).

**Where these ran.** Every result below comes from a **local devnet**, not testnet:
- CKB 0.202.0 dev chain, one block per second;
- fnn 0.10.1 release nodes on one Mac: viewer V, hub H, streamer S, plus watchtower W from spike 3 on;
- the official binaries, unmodified.

Each spike ran on two chains, and both gave the same verdicts. The numbers below are from the second chain.

| Chain | How it was built | Where its raw output is |
|---|---|---|
| First | Fiber's own e2e harness | Not kept (overwritten by the second run); its numbers are quoted below |
| Second | Ours (`tools/devnet`), which a browser node can also join (see "Devnet" below) | [data/](data/) |

The one exception is spike 15, which ran an fnn node on Railway against CKB testnet.

Latencies are loopback numbers. They show how much Crowdcue's logic adds, not what a viewer on a phone will see; WAN figures come from spike 14. Every spike will be re-run on testnet once H, W and S0 are deployed there, and the results added next to these.

## Results so far

| # | Question | Result | Verdict |
|---|---|---|---|
| 1 | Can a viewer pay the streamer through a **private one-way** H→S channel using only a hop hint, with the 5% fee fixed at open? | 50/50 paid. `dry_run` fee = 5,000,000 shannons = ceil(5%) exactly. Preimage matched every time. p50 46.0 ms pay→settled (47.7 ms on the first chain). | **Pass.** No fallback to a two-way H↔S channel needed. |
| 12 | Same, with a test-USD xUDT (32-byte args) | 50/50 paid. Fee 500 units = ceil(5%). p50 46.2 ms (47.9 ms). | **Pass** |
| 2 + 12 | How much CKB does *accepting* a channel cost? (sets the streamer grant and hub capital per viewer) | Streamer, CKB one-way: **100.00000246 CKB**. Streamer, UDT one-way: **181.00000246 CKB**. Hub, UDT two-way from a viewer: **181.00000246 CKB**. | **Pass.** Grant measured at 261 CKB (CKB) / 423 CKB (UDT) against our ~270 / ~430 budget. |
| 3 + 3b | If a viewer's tab is gone and the hub force-closes, does W return the viewer's money with no manual step? | **W up the whole time: yes.** W settled 468.5 CKB 19 s after the force-close and the sweep paid the viewer's address. The viewer lost 0.00001559 CKB to fees. **W down at node start, or W restarted mid-session and the node left alone: no.** The node's socket to W is dead for the rest of its life. W never learns of the channel, or holds a stale snapshot, and 468.5 CKB was left stuck. **W restarted and the node then restarted: yes**, with or without a later tap (20.1 s and 22.1 s). | **Pass with a fix.** The page must never start or keep a node without a live W link, and restarts the node when W's proxy restarts. See design §6. |
| 3c | Can W keep up when many viewers' channels are force-closed at once? | 14 channels left by spike 7, whose viewers were gone, force-closed in two batches of 7. **W fees from 1 cell:** all 7 recovered, but serially: first at 20.7 s, last at 41.9 s, with 112 `Not enough capacity` retries. **W float split into 20 cells:** all 7 at 16.7 s, with 0 errors. The sweep then failed once, because it picked a cell W had just spent as a fee input. | **Pass with a split fee float.** The sweep must spend only settlement outputs. |
| 4 | "Charged only if it fired": hold invoice per effect, settled on overlay ack, cancelled on failure | Adds **1.6 ms** at p50 (12.6 ms on the first chain; budget 300 ms). 500 taps, 100 forced failures: 400 charged, 100 released, **0 charged-but-not-fired**, 0 fired-but-not-charged. Viewer balance moved by exactly the 400 fired taps plus fees. | **Pass** |
| 4 + 11 over trampoline | Do hold-on-ack and refundable goals still hold when payments go through H as a trampoline? | **Spike 4:** 500 taps, 400 fired, 100 failed; 0 charged-not-fired and 0 fired-not-charged. Hold-on-ack adds 13.0 ms at p50; cancel p50 26.7 ms; balance exact. **Spike 11:** 60/60 held in 109 ms, hub count 60, settle-all 60 Success, cancel-all 60 released exactly, 0 stuck, and **0 retries** (the hint route needed 2). Expiries: V→H 21.67 h; H→S **7.0–17.7 h**, because H adds its own random padding as trampoline. | **Pass.** |
| 6 (desktop part) | Does a passkey's PRF output give stable viewer keys? | In Chromium's virtual authenticator: PRF was enabled on create, returned 32 bytes on create and on every get, and the bytes were identical each time. The page and Node derived the same keys. An authenticator without PRF reported `enabled: false` with no output. A credential copied to a second authenticator without its PRF secret gave **different** bytes. | **Pass**, plus one design rule: check the derived address against the recorded one. Real devices still to run. |
| 7 | Can 10 viewers open treasury-funded channels at the same time? | **Separate treasury slots + H's wallet split into 40 cells: 10/10** in 12.2 s (open p50 1.5 s, submit→ready p50 9.6 s). With H's wallet in **one cell: 1/10**, because each accept needs its own H cell. With **one shared treasury lock: 2/10**: the viewers' nodes picked the same cell, and the 8 losers never errored; they just never became ready. | **Pass with slots and a split hub float.** |
| 9 | What happens to taps when the H↔S link drops, and does a burst trip fnn's peer limits? | `disconnect_peer` didn't keep the link down: fnn redialled in **2.0 s**. All 10 taps in that window still failed: 1 `UnknownNextPeer`, then 9 immediate `no path found` (see 9b). The 5 held effects settled once the link was back, and 0 channels closed. **Burst:** 600 taps at concurrency 60 gave 441 successes at **75.8/s** (p50 687 ms) and 159 `no path found`. There were 0 peer-policy lines and 0 link drops. | **Measured.** The peer limits didn't trip from one viewer; WAN load (14) will push harder. The route penalty is the real problem (9b). |
| 9b | After one tap fails while the streamer is away, can that viewer tap again? | **Over hop hints: no.** 0 of 18 taps in the 3 minutes after S came back, and still locked after restarting V's node. fnn's payment history blocks the H→S hop for about 7 h at 0.01 CKB. **Over trampoline through H: yes**, 18 of 18. A trampoline tap made while S was down failed in 72 ms with no penalty. Hold invoices settle and cancel normally. Fee is exactly ceil(5%) when `max_fee_amount` = ceil(5%). TLC expiries grow to 22.7 h (V→H) and 18.7 h (H→S). | **Switch to trampoline** (design §3). Spikes 4 and 11 to be re-run over it. |
| 10 | How fast does the cue agent learn an effect was paid, and does it ever miss one? | 200 taps at ~40/s. **Push** (`subscribe_store_changes`): p50 15 ms, p95 30 ms, 0 missed in a clean run. A subscriber reconnect mid-burst lost **36 of 200** events (all inside the 1.5 s gap; nothing is replayed). **Sweep** (`get_invoice` every 2 s): 200/200 found, p50 1.13 s. All 200 settled. | **Pass with both.** Push for latency, sweep as the guarantee; re-sweep immediately on every resubscribe. |
| 11 | 60 refundable pledges held on one goals channel, then all settled or all released | Both goals: 60/60 held, and the hub's own count was 60. Hit: 60 settled in 379 ms; viewer paid exactly 60 × (0.25 + 0.0125) CKB. Miss: 60 released in 545 ms; viewer balance returned to the shannon. **0 stuck.** All five idempotency errors classified correctly. 2 pledges hit `no path found` and succeeded on retry (Finding 2). | **Pass** (devnet part). One-minute race still open, see below. |
| 13 | Can server-side chat bots bind viewers on Twitch, YouTube and Kick with a claim code, within 5 s? | Built in the agent (Twitch EventSub and Helix, YouTube Live Chat API with its quota counted, Kick through the relay's webhook). `pnpm e2e:chat`: 42 checks against stand-ins that speak each platform's API, including claim codes and `!cue` replies ([m5/chat-e2e.json](../m5/chat-e2e.json)). The Kick and YouTube apps are registered; Twitch's is not (its 2FA phone step fails). | **Partial**: not yet on a real stream's chat |
| 14 | WAN load: 50 headless viewer nodes in 2–3 regions through the hosted hub; tuned `peer_message_policy`; VTube Studio hotkey rate | 50 viewer nodes in California, Amsterdam and Singapore, 5 streamers, the hosted hub. At 2 taps a second, as deployed: on screen in 695 ms at the median and 1.4 s for 95% of taps, every tap fired once or not charged. At 6 a second the hub stalled three times; offered 15, it carried about 8, limited by synced disk writes and CPU, not by peer admission. fnn's default `peer_message_policy` kept; the relay's caps (4 taps a second per streamer, burst 16) are the final caps ([benchmarks.md](../benchmarks.md)). | **Pass** at the deployed rate; ceiling published |
| 15 | Can a streamer's node live on Railway? Does its store survive a restart, a redeploy and a fresh build? | fnn 0.10.1 (the official image, pinned) on CKB testnet, with a Railway volume at `/fiber`. After a **restart**, a **redeploy** and a **fresh build**, the pubkey was the same, an invoice made before the first step was still `Open`, and the boot counter rose by exactly 1 each time. From the old node's SIGTERM to the new node answering took **3.5 s, 4.8 s and 5.6 s**. The containers never overlapped, and there were 0 lock errors, 0 errors or warnings and 0 crash loops. First boot to RPC: 2.1 s. | **Pass.** Railway works as the one-click streamer host. Set its restart policy as a service setting, because `railway.json` is no longer read. |

### Spike 1: one-way hop-hinted payment

V and H share a private two-way channel. H→S is private and one-way, with `tlc_fee_proportional_millionths` 0xc350 (5%) set at `open_channel`. Private channels can't be changed later with `update_channel`.

V pays each hold invoice from S with:
- a hop hint `{H pubkey, H→S outpoint, fee_rate 0xc350, tlc_expiry_delta 4 h}`;
- `max_fee_rate` 0x3c;
- `max_fee_amount` ceil(5%)+1;
- `tlc_expiry_limit` 15 h.

The expiries of the held TLCs matched our predicted table to the second: V→H 12.00 h and H→S 8.00 h. Fiber's random expiry padding is forced to k = 1 by the limits we pin, as predicted.

Data: [spike-01-one-way-hop-hint.json](data/spike-01-one-way-hop-hint.json) and [spike-12-udt-payments.json](data/spike-12-udt-payments.json).

### Spikes 2 + 12: funding floor

We measured each acceptor's drop in spendable CKB, from just before the open to `ChannelReady`, using the CKB indexer on its default lock. The extra 0.00000246 CKB is the acceptor's share of the funding transaction fee.

The streamer grant is the cost of accepting both channels plus one change cell of at least 61 CKB.

| Channel | Streamer grant |
|---|---|
| CKB | 2 × 100 + 61 = **261 CKB** |
| UDT | 2 × 181 + 61 = **423 CKB** |

We keep the ~270 / ~430 figures as the grant budget, to leave margin for fees.

Data: [spike-02-12-funding-floor.json](data/spike-02-12-funding-floor.json).

### Spikes 3 + 3b: force-close recovery through W

Each phase used one headless-Chromium viewer node (fiber-js 0.10.1) with its built-in watchtower off and `standalone_watchtower_rpc_url` pointed at W. The viewer opened a 500 CKB channel to H and tapped 3 times at 10 CKB plus 0.5 CKB fee. The test then closed the browser context, which also wipes its IndexedDB. H force-closed, and the script watched W's lock on chain.

| Phase | What happened | Viewer's 468.5 CKB |
|---|---|---|
| Baseline | W was up throughout. It settled 19.0 s after the force-close (`commitment_delay_epoch` is 1 epoch, which is 10 s on this devnet). A CCC sweep paid W's 468.49998905 CKB, minus a 0.00000464 CKB fee, to the viewer's lock. | **Recovered.** The wallet went 100,142 → 100,110.49998441: the 31.5 CKB of taps plus 0.00001559 CKB of fees. |
| W down at `start()` | W was stopped for 1 s and the node started in 588 ms. W may not have closed its port yet, so spike 3b repeated this with the port verified closed (D2 below). | Not measured here |
| W restarted mid-session | 1 tap, then W was stopped and started, then 2 more taps. The browser logged `Failed to forward event to standalone watchtower` 16 times: fiber-js builds its W client once in `start()` and never reconnects it. After the force-close, W logged `Cannot recover settlement snapshot` (`watchtower/actor.rs:592`) every second for 10 minutes. Its stored state predates the last 2 taps, so it doesn't match the commitment H broadcast. | **Stuck.** H's own watchtower took H's 131.5 CKB at block 983. The viewer's 468.49999543 CKB is still in a live commitment-lock cell. W holds the settlement key but not the right settlement data. |

Spike 3b ran each case once, on port 5181, checking that W's port was really closed:

| Case | What happened | Recovered? |
|---|---|---|
| D2: W's port closed when the node started | `start()` succeeded in 1,031 ms. The first forward, `create_watch_channel`, failed with `The background task closed WebSocket connection failed; restart required`: 11 errors while W was down, then 8 more after it came back. W never knew the channel existed. | **No** (379 CKB) |
| E2: W restarted mid-session; node restarted (same keys, same IndexedDB); 1 more tap | 8 forward errors before the node restart, 0 after | **Yes.** 468.49998905 CKB in 20.1 s |
| E3: same as E2, with no tap after the node restart | 8 errors before, 0 after. W settled the **latest** balance (379 + 100 reserve), so the restart itself re-sent the current state. | **Yes.** 478.99998905 CKB in 22.1 s |

During E3, W logged `Failed to build settlement tx: Not enough capacity` 3 times. W pays settlement fees from its own lock, which held a single cell, and that cell was being spent by a pending transaction. The settlement went through once the change confirmed. With many force-closes at once, W would manage only one settlement per block, so its fee float must be split into many cells (design §6).

Data: [spike-03b-watchtower-link.json](data/spike-03b-watchtower-link.json).

What this means:

- A restarted node brings W back up to date (3b E2 and E3).
- Revocations sent while the link was down are lost for good. H could broadcast one of those revoked states and W could not punish it. H is the operator, so this is a trust-model line, not a hole an outsider can use.
- The page can't see forward failures, which appear only in the worker's console. So W's proxy has to keep the browser's socket alive across W restarts, and the page has to watch the proxy's boot id (design §6).

Data: [spike-03-watchtower-recovery.json](data/spike-03-watchtower-recovery.json). The on-chain trace of the stuck cell was added by hand under `onChainAfterTimeout`.

### Spike 3c: mass force-close and W's fee float

Spike 7 left 14 viewer channels open on H whose browser nodes were gone, all registered with W. That's the "many viewers vanished" case, for example after Safari wipes storage. H force-closed them 7 at a time:

| Batch | W's fee cells | Recovered | First settlement | Last settlement | Blocks | `Not enough capacity` |
|---|---|---|---|---|---|---|
| A | 1 | 7/7, 3,499.99992 CKB | 20.7 s | 41.9 s | 39 | 112 |
| B | 21 (20 × 1,000 CKB + change) | 7/7, 3,499.99995 CKB | 16.7 s | 16.7 s | 16 | 0 |

With one fee cell, W settles about one channel per block once the delay passes, and logs a failed build for every other channel on each check. On this devnet a block is 1 s. On testnet and mainnet it's about 8–10 s, so 100 simultaneous force-closes would take roughly 15 minutes instead of one block.

The sweep back to the treasury then failed with `TransactionFailedToResolve`. CCC picked a W cell that W's own settlement had just spent as a fee input, and the indexer still listed it as live. It went through on retry. So the sweep job spends only settlement outputs and re-checks liveness (design §6).

Data: [spike-03c-mass-close.json](data/spike-03c-mass-close.json).

### Spike 4: hold-on-ack

p50 values:

| Measurement | Second chain | First chain |
|---|---|---|
| Regular invoices (S settles itself), baseline | 23.0 ms | 14.1 ms |
| Hold invoice settled the moment S sees `Received` | 24.6 ms | 26.7 ms |
| Release (`cancel_invoice` → viewer sees `Failed`) | 11.9 ms | 12.9 ms |

The overlay was simulated in-process. The "ack" fails on a fixed, deterministic 20% of taps (`(i·7919) mod 100 < 20`), and those taps are cancelled. A real VTube Studio queue-full or cooldown refusal is covered by spike 5. All the measured cost comes from the extra hold round-trip.

Data: [spike-04-hold-on-ack.json](data/spike-04-hold-on-ack.json).

### Spikes 4 and 11 over trampoline

Both re-ran unchanged except for routing (`ROUTE=trampoline`, now the default in `tools/spikes`):

| | Hint route (second chain) | Trampoline |
|---|---|---|
| Spike 4: hold-on-ack added at p50 | 1.6 ms | 13.0 ms |
| Spike 4: charged-not-fired / fired-not-charged (500 taps) | 0 / 0 | 0 / 0 |
| Spike 4: cancel → `Failed` p50 | 11.9 ms | 26.7 ms |
| Spike 11: pledges held / hub count | 60 / 60 | 60 / 60 |
| Spike 11: settle-all, cancel-all | 379 ms, 545 ms | 975 ms, 780 ms |
| Spike 11: `no path found` retries | 2 | 0 |
| Spike 11: V→H / H→S pledge expiry | 11.00 / 7.00 h | 21.67 / 7.0–17.7 h (p50 15.0) |

Spike 4's first trampoline run failed its balance check. The check read one V→H channel, but V's router spreads trampoline payments across all of V's channels to H. It now sums them all after quiescence.

Data: [spike-04-hold-on-ack-trampoline.json](data/spike-04-hold-on-ack-trampoline.json), [spike-11-goals-trampoline.json](data/spike-11-goals-trampoline.json).

### Spike 6 (desktop part): passkey PRF → keys

`packages/keys` derives two keys from the PRF output with HKDF-SHA256:
- the CKB wallet key, which is the same on every device with the passkey;
- the fiber node key, one per device via a random device salt.

`tools/spikes/src/spike6-prf.ts` runs the whole ceremony in headless Chromium against CDP virtual authenticators (`hasPrf`):

| Check | Result |
|---|---|
| `create()`: PRF enabled, output returned | yes, yes (32 bytes) |
| `create()` output = `get()` output; repeat `get()`; discoverable `get()` | identical every time |
| Keys derived in the page = keys derived in Node from the same bytes | yes |
| Credential copied to a second authenticator (`getCredentials` → `addCredential`) | **No PRF output at all** (re-run on 14 Dec, which recorded the difference between no output and a different one). The export carries the private key but not the PRF secret (`hmac-secret`'s CredRandom). |
| Authenticator without PRF | `enabled: false`, no output from `get()` |

This only proves our code and Chromium's plumbing. Whether iCloud Keychain, Google Password Manager and Windows Hello sync the PRF secret has to be checked on real devices (still to run). In Chromium, a passkey that moves without its PRF secret gives no output, so the page says the passkey can't hold a wallet (`no_prf`) rather than opening a different one. A real provider could instead hand out a new secret, and then every derived key would change and the viewer's address with it, silently. The rule below guards against that case.

Design rule: the relay records each viewer's CKB lock args at first funding. After any sign-in that derives different args, the page stops before starting a node. It tells the viewer the passkey isn't giving the same keys on this device, and offers the device that still works. See design §6.

Data: [spike-06-prf-chromium.json](data/spike-06-prf-chromium.json).

### Spike 7: 10 concurrent treasury-funded opens

Ten headless-Chromium viewers, each holding no CKB, called `open_channel_with_external_funding` at the same moment: 500 CKB each, with `funding_lock_script` set to a treasury lock. For each open, the script:
1. checked the unsigned funding tx with `checkFundingTx`;
2. signed only the treasury inputs with `signFundingTx`;
3. submitted the tx and waited for `ChannelReady`.

A relay loop on H accepted each request (auto-accept is off on H).

| Run | Treasury | H's wallet | Ready | Wall time | What failed |
|---|---|---|---|---|---|
| 1 | one slot lock per viewer | 1 cell | 1/10 | 10.7 s | H, not the treasury. Each accept funds H's 100 CKB from H's own cells, and all 10 reached for the same one. fnn retried 5 times per channel, then aborted with `capacity not enough: need more capacity, value=100.0`. |
| 1 | one shared lock | 1 cell | 1/10 | 12.4 s | Same |
| 2 | one slot lock per viewer | 40 × 1,000 CKB | **10/10** | 12.2 s | — (0 shared inputs; open p50 1.5 s, p95 2.0 s; submit→ready p50 9.6 s, p95 10.7 s) |
| 2 | one shared lock, 10 cells | 40 × 1,000 CKB | 2/10 | 125.5 s | The viewers' nodes chose the same treasury cell. H logged `Funding input spent by another committed transaction` for the losers. The viewer side gets **no error**: the channel just never becomes ready (our 120 s timeout). |

What this sets:
- **Treasury:** one slot lock per open in flight, never a shared lock. The relay keeps a set of slot inputs in flight and refuses to sign a funding tx that spends one already claimed.
- **Hub:** H's wallet stays split (finding 5). Opens in flight are capped at H's free cells.
- **Cleanup:** failed opens end up `Closed / FUNDING_ABORTED` on H by themselves. fnn still lists them under `only_pending`, so the relay should skip them. Nothing needs `abandon_channel`.

Data: [spike-07-concurrent-funding.json](data/spike-07-concurrent-funding.json) (run 2) and [spike-07-concurrent-funding-run1-one-hub-cell.json](data/spike-07-concurrent-funding-run1-one-hub-cell.json).

### Spike 9: H↔S link cut and burst

**Link cut.**
- 5 effects were held, then S called `disconnect_peer(H)`. Sampling every 250 ms showed the link back after 2.0 s: 70 of 78 samples were up. fnn redials on its own, so this couldn't hold a 20 s cut; spike 9b stops S's process instead.
- Taps during the window: the first failed after 211 ms with `UnknownNextPeer` from H. The next 9 failed immediately in V's own router with `no path found`, even though the link was already back.
- After the window, all 5 held effects settled, the next tap succeeded, and 0 channels closed.
- The `no path found` streak is fnn's payment history penalising the H→S hop. It cleared here only because the held effects' successes reset it. Spike 9b measures it without that help.

**Burst.**

| Taps | Concurrency | Success | Rate | Latency p50 / p95 | Failures | Peer-policy lines | Link drops |
|---|---|---|---|---|---|---|---|
| 600 | 60 | 441 | 75.8/s | 687 / 847 ms | 159 × `no path found` | 0 | 0 |

One viewer node can't trip the admission limits; its own channels saturate first (`TlcNumberExceedLimit` → `TemporaryChannelFailure`). Pushing the H→S link to the limit needs many viewers (spike 14). The burst also left a penalty: a few minutes later V could not find a route for **1 CKB**, though 0.01 CKB still went through (spike 9b).

Data: [spike-09-link-cut.json](data/spike-09-link-cut.json).

### Spike 9b: route lockout, and trampoline as the fix

Spike 9 hinted at it, so this spike stops S's process for real.

| Phase | Over hop hints | Over trampoline (`trampoline_hops: [H]`) |
|---|---|---|
| Baseline, 5 taps of 0.01 CKB | 5/5, fee 50,000 (5%), p50 57 ms | 5/5, fee 50,001 (the whole `max_fee_amount`), p50 58 ms |
| 1 tap while S's node is stopped | Failed (`UnknownNextPeer` from H, then `no path found`) | Failed in 72 ms (`TemporaryNodeFailure`) |
| Every 10 s for 3 min after S is back (link ready in <20 ms) | **0/18**, `no path found` | **18/18** |
| Straight after S is back | locked out | 5/5 |
| After restarting V's node (4 min 53 s in) | still `no path found` (the history is persisted) | Success |
| Hold invoice: settle / cancel / next tap | not measurable (locked out) | Success / `InvoiceCancelled` / Success |
| TLC expiry seen on a held effect | 12 h / 8 h (spike 11) | **22.67 h** V→H, **18.67 h** H→S |

The fee follows `max_fee_amount` exactly, in a separate probe:

| Amount | `max_fee_amount` | Result |
|---|---|---|
| 0.01 CKB | 50,000 | Success, fee 50,000 |
| 0.01 CKB | 49,999 | `FeeInsufficient` |
| 1 CKB | 5,000,000 | Success |
| 3.00000007 CKB | 15,000,001 (ceil) | Success |

The 24 h `tlc_expiry_limit` comes from fnn's trampoline rule: `final_expiry_delta` + 3 × 4 h + 160 min must fit inside the limit minus a 4 h reserve. At 15 h, trampoline refused with `trampoline tlc_expiry_delta exceeds tlc_expiry_limit: 67200000 > 39600000`.

The first attempt crashed in phase 4: V's restart raced the old process's store lock. `stopNode` now waits for the process to exit, and node logs now append rather than truncate. Phases 0–3 come from that run's log; phase 4 was re-done straight after with a one-off probe.

Data: [spike-09b-route-lockout.json](data/spike-09b-route-lockout.json).

### Spike 10: push vs sweep

The agent subscribes to S's store changes over the RPC WebSocket and treats `PutCkbInvoiceStatus{Received}` as "fire now". fnn's pubsub actor drops a subscriber whose send fails and never replays (`rpc/pubsub.rs`), so a reconnect loses whatever happened in between.

| Run | Push found | Push latency p50 / p95 | Sweep found | Sweep latency p50 / p95 |
|---|---|---|---|---|
| Clean (no payments during the reconnect) | 200/200 | 15 ms / 30 ms | 200/200 | 1,125 ms / 1,903 ms |
| Payments continue through a 1.5 s reconnect | 164/200 | 36 ms / 209 ms | 200/200 | 1,126 ms / 1,946 ms |

The sweep backstop is what makes the effect loop safe. The two crashed attempts before these runs also showed why restart reconciliation matters: they left 110 effects held on the H→S channel. That pushed the router under its probability floor, so every new tap failed with `no path found` until `pnpm reconcile` released all 110.

Data: [spike-10-store-changes.json](data/spike-10-store-changes.json).

### Spike 11: 60 held pledges

**Pledge invoices.** Each pledge is a hold invoice on S, with:
- preimage = HMAC-SHA256(seed, goal | i);
- `expiry` = goal end + 120 s;
- final expiry 3 h.

The viewer pays with `tlc_expiry_limit` 14 h.

**Expiries.** The held TLCs sat at V→H **11.00 h** and H→S **7.00 h**, matching the pledge row of the expiry table.

**Hub count.** The hub's independent count comes from its own `list_channels`. It agreed with S both times (60 and 60).

**Error strings.** These are the real fnn 0.10.1 messages behind each idempotent operation. The agent matches them with `invoiceTerminal()` in `@crowdcue/fiber-rpc`.

| Case | fnn error | Classified |
|---|---|---|
| settle before any payment arrived | `Invoice is still open` | `not_received` |
| settle twice | `Invoice is already paid` | `already_settled` |
| cancel after settle | `invoice can not be canceled, current status: Paid` | `already_settled` |
| cancel twice | `invoice can not be canceled, current status: Cancelled` | `already_cancelled` |
| settle after cancel | `Invoice is already cancelled` | `already_cancelled` |

**Spike-only setup.** One viewer node sends all 60 pledges, so the spike opens a dedicated V↔H channel that H accepts with `max_tlc_number_in_flight` 125. Production viewers get 20, and each viewer is its own node.

**The one-minute race** (S auto-fails a held TLC about 60 s before H would force-close) is measured in spike 11c below. The cue agent never relies on it: it cancels at goal end and reconciles on every restart (see Finding 3).

Data: [spike-11-goals.json](data/spike-11-goals.json).

### Spike 11c: a held effect nobody settles or cancels

**Question.** If the cue agent is gone, a held effect is never settled or cancelled. Near expiry, who acts first: S, by failing the TLC back, or H, by force-closing H→S? And what happens if every node is down through the expiry?

**Run 1: trampoline, interrupted at 15.4 h.**
- One effect was paid through H as trampoline. Expiries: V→H 22.67 h, H→S 18.67 h.
- It was polled every minute from 19:54 UTC on 13 Dec to 11:18 UTC on 14 Dec. That is 923 samples, ending 3.27 h before the H→S expiry.
- Every sample was the same: invoice `Received`, payment `Inflight`, both TLCs `Committed`, both channels `ChannelReady`. No backstop fired early.
- The Mac then rebooted, so this run never reached the race.

**What happened when every node was down through both expiries.** The nodes came back at 07:48 UTC on 15 Dec, 17.2 h after H→S expired and 13.2 h after V→H expired. Within the first 30 s poll:
- H and S removed the H→S TLC between them with no force-close. The H→S channel stayed `ChannelReady`, and S's balance didn't change.
- V force-closed V↔H itself (`UNCOOPERATIVE_LOCAL`), even though H had already failed the TLC back (`RemoteRemoved`). H showed the channel `Closed` (`UNCOOPERATIVE_REMOTE`) at 9.5 min.
- V's payment turned `Failed` with `ExpiryTooSoon` by 1.5 min.
- **S's invoice stayed `Received`**, with no TLC behind it, until the run ended at 19.5 min. fnn doesn't clean it up. Worse, fnn's source shows `settle_invoice` would still accept it: it stores the preimage and returns OK, though no money moves. An agent that journalled an ack before the outage would have recorded a charge S never got. The agent's restart reconciliation now checks `get_invoice` for any acked or handed tap with no TLC, then releases and cancels it (design §8).

V got everything back on chain:

| Tx | Block | What | CKB |
|---|---|---|---|
| `0xa2ede8e0…` | 56204 | V's force-close (fee 457 shannons) | 1,099.99999543 into the commitment lock |
| `0xe1f4ead0…` | 56215 | V claims the expired TLC (fee 882) | 0.01049118 to V |
| `0xb5abde18…` | 56219 | V's settlement (fee 785) | 781.74699214 to V; 318.24249544 left for H |

V's net is **781.75748332 CKB**: its 681.75749999 local balance (which already included the failed-back TLC) plus the 100 CKB reserve, less 1,667 shannons of fees.

**Run 2: hint route, expiries cut to 12 h and 8 h.** This run makes the race come sooner. It sets `tlc_expiry_limit` to 12 h on a hint route, so V→H measured 12.00 h and H→S 8.00 h. It ran from 08:08 to 13:40 UTC on 15 Dec, polling every minute.
- For 5 h 20 m nothing changed: invoice `Received`, payment `Inflight`, both TLCs `Committed`, both channels `ChannelReady`.
- **S acted first.** At 13:29 UTC, 5.34 h held and 2.66 h before the H→S expiry, S failed the TLC back. In the same poll both TLCs were gone and V's payment was `Failed` with `ExpiryTooSoon`.
- **No force-close.** Both channels stayed `ChannelReady` through the end of the run, 11 minutes later, so H never had to act.
- **S's invoice stayed `Received`**, as in the outage case above. The agent's restart reconciliation covers this.

So for effects the backstop order is: the app cancels within seconds; if the app is gone, S fails the TLC back 2 h 40 m before expiry, cleanly. H's force-close comes into play only if S is down as well.

Data: [spike-11c-trampoline-interrupted.json](data/spike-11c-trampoline-interrupted.json), [spike-11c-after-restart.json](data/spike-11c-after-restart.json), [spike-11c-expiry-race-hint-12h.json](data/spike-11c-expiry-race-hint-12h.json).

### Spike 15: Railway persistence

One fnn 0.10.1 node runs on Railway as a stand-in for a streamer's node:
- **Image:** `nervos/fiber:0.10.1`, pinned by digest, plus curl. The files are in [infra/railway/fnn](../../infra/railway/fnn/).
- **Network:** CKB testnet through `testnet.ckbapp.dev`.
- **Storage:** a 4.7 GB Railway volume at `/fiber`.
- **Config:** `store_sync_writes: true`, the node is not announced, and the RPC is reachable only inside the container.
- **Key:** a fresh testnet key with no funds, written to `ckb/key` on the first boot only. fnn encrypts it in place.

Before the steps, the driver created a 1 CKB invoice. It then ran three steps in turn. After each one it checked the node through `railway ssh`.

| Step | Railway deploy status | Old node's SIGTERM → new node answers | Pubkey | Invoice | Boot counter |
|---|---|---|---|---|---|
| First deploy | SUCCESS, about 40 s after upload | RPC up 2.1 s after boot | `02329f27…725d` | — | 1 |
| `railway restart` (same container image) | (same deployment) | **3.5 s** | same | `Open` | 2 |
| `railway redeploy` (same image, new deployment) | SUCCESS in 17.2 s | **4.8 s** | same | `Open` | 3 |
| `railway up` (fresh build, new deployment) | SUCCESS in 24.3 s | **5.6 s** | same | `Open` | 4 |

- **No overlap.** Each new container started after the old fnn logged `SIGTERM received, shutting down`. So the RocksDB lock clash that crashed the devnet viewer in spike 9b can't happen here. fnn shut down within about 3 s every time.
- **Clean logs.** All four boots logged 0 errors or warnings. Every boot after the first logged `Database version … is current, no migration needed`.
- **Peers.** The node connected to the testnet bootnodes from inside Railway: 2–6 peers after each boot. It needs no inbound port, because the streamer's node dials H.
- **Volume use is about 5 MB of real data.** `du` swings between about 5 MB and 76 MB because RocksDB reserves space for its write-ahead log in advance. fnn also writes a store backup to `fiber/backups` at start and then every 24 h. The backup hard-links the store files, so it adds almost nothing.
- **`railway.json` is dead.** Railway stopped reading Config as Code on 2026-12-01. The restart policy (`ALWAYS`) and the 30 s drain are now set on the service and belong in the template. This run used Railway's defaults.
- **Set the builder explicitly.** After the run, a `railway redeploy` was triggered to apply the new restart settings. Railway built it with its auto-detect builder (Railpack), which failed with `could not determine how to build the app`. The running node was untouched, because a failed build never replaces the live deployment. With the builder set to `DOCKERFILE`, a fresh `railway up` deployed: boot 5, ready in 1.9 s, same pubkey.
- **Operating cost of the path.** Each `railway ssh` call takes about 11 s. That's fine for an operator, but the cue agent can't work through ssh. It either runs in the same container as fnn, or fnn's RPC listens on Railway's private network with RPC auth turned on. Today it listens on loopback only.

Not yet tested:
- a one-click template;
- an fnn upgrade that migrates the store;
- a node that keeps open channels and held TLCs across a redeploy. That needs H on testnet, so it's the next Railway run.

Data: [spike-15-railway.json](data/spike-15-railway.json).

### Probe M2: onboarding primitives

`tools/spikes/src/probe-m2.ts` checked, on devnet B, the fnn behaviour the M2 code relies on. The watchtower node played the viewer's opener.

| Part | Question | Result |
|---|---|---|
| A | Is a node's `node_info.pubkey` what `packages/keys` derives from its secret key? | Yes. The relay and the page can name a viewer's node before it starts. |
| B | Can the hub pay a streamer's hold invoice itself, for a free tap? | Yes. Settled: the invoice was `Received` about 66 ms after `send_payment`; the hub saw `Inflight`, then `Success` with fee 0. Cancelled: the hub saw `Failed` with `InvoiceCancelled`. |
| C | External funding, step by step | Both sides wait in `NegotiatingFunding` until the hub accepts. `open_channel_with_external_funding` returns only after the accept (about 4 s with a 4 s accept delay); both sides are then in `SigningCommitment` with the same channel id. `checkFundingTx` passed: the slot spent 300.00000464 CKB, with outputs of a 400 CKB channel, 62.99999536 CKB of change to the slot, and the hub's change. After submitting, both sides were `AwaitingTxSignatures`; a second submit failed with "Signed funding tx has already been submitted". Ready 7.5 s after submitting, with 200 CKB on the opener's side. A slot of funding + 63 CKB is enough. |
| D | Does `shutdown_channel` honour a `close_script` other than the one set at open? | Yes: all 300 CKB went to the other address, nothing to the `shutdown_script` owner. This is how "withdraw to another address" works. |
| E | What does `abandon_channel` on the opener leave behind? | The opener goes to `Closed / FUNDING_ABORTED`, but the hub stays in `SigningCommitment` for ever and keeps one of its cells reserved. The opener's next open then failed with `TxAbort`, because the hub had `capacity not enough` (its wallet was in one cell). `abandon_channel` on the hub cleared it. |

Unlike spike 7's failed opens, which ended before signing and cleaned themselves up, an open abandoned after the accept needs the hub to act. So the relay abandons acceptor-side opens that were never signed after `accept.staleOpenMs` (design §7). This is also worth reporting upstream.

Data: [probe-m2-onboarding.json](data/probe-m2-onboarding.json).

## Findings that change the design

### 1. `pending_tlcs` lists TLCs that are already gone

`list_channels[].pending_tlcs` in fnn 0.10.1 returns every TLC still in the channel's `tlc_state`, and that includes cancelled ones.

- **Cancelled TLCs** stay listed with status `RemoveAckConfirmed` until the next commitment round on that channel runs `clean_up_failed_tlcs` (`fiber-lib/src/fiber/channel.rs`). On an idle channel that can last indefinitely. After goal B's miss, the idle goals channel still showed 59 removed inbound TLCs on S's side.
- **Settled TLCs** are dropped immediately.
- **Cap:** removed TLCs don't count against `max_tlc_number_in_flight` or the in-flight value (`is_fail_remove_confirmed`), so they can't block a later goal.
- **They do break naive counts.** Counting raw `pending_tlcs` would overstate what a goal holds, and a "wait until no TLCs are pending" check never finishes on an idle channel. Our spike 11 balance check hung for exactly that reason until it filtered by status. The first run's wrong balance totals had a different cause: it read balances before all 60 settlements had landed.

**Design change.**
- `@crowdcue/fiber-rpc` now types `Htlc.status` and exports `tlcPhase()`, `liveTlcs()` and `heldTlcs()`.
- The hub's public pledge count uses `heldTlcs()`, meaning `Committed` only.
- Reconciliation and the balance checks use `liveTlcs()`.
- Nothing else may count raw `pending_tlcs`.

### 2. One payer's own in-flight payments can make the router give up

On the first spike 11 run, pledge 41 of 60 failed on V with `PathFind error: no path found`.

**Cause.** The router multiplies a path's probability by 0.95 for every TLC pending along it (`graph.rs`), and drops paths below 0.01. One node with dozens of its own payments in flight over the same hinted edge crosses that floor.

**Production impact.** Each viewer is its own node, capped at 20 TLCs. So this hits a single viewer tapping very fast, not the crowd.

**Design change.** The pay page retries `no path found` with backoff: 200 ms × attempt, up to 5 attempts. It never drops a tap silently. On the second chain, 2 of 120 pledges hit this error, and both went through on their first retry.

### 3. No `list_invoices`, so reconciliation starts from the channels

fnn 0.10.1 has no RPC that lists invoices. On every start, the cue agent:
1. collects payment hashes from live inbound TLCs on S's channels;
2. calls `get_invoice` on each;
3. cancels anything `Received` or `Open` that it has no live decision for.

[tools/spikes/src/reconcile.ts](../../tools/spikes/src/reconcile.ts) is the prototype. After the failed first run it released all 59 stranded pledges with no errors. Run it with `pnpm reconcile`.

### 4. Releases don't count against routing

When the final hop fails a payment with `InvoiceCancelled`, `IncorrectOrUnknownPaymentDetails` or `HoldTlcTimeout`, Fiber's payment history records the channels as working (`history.rs`, `succeed_range_pairs`). So a streamer cancelling effects that didn't fire, or releasing a missed goal, doesn't make the hub's channels look unreliable.

Spike 4 shows this in practice: 100 releases interleaved with 400 settled taps over the same single route, and 0 routing errors.

### 5. Any operator wallet held in one cell serialises its work

fnn builds every transaction from cells under the node's own lock. A cell spent by a pending transaction can't be reused until that transaction confirms, so a wallet in one cell can do one thing per block:
- **H accepting channels (spike 7).** 1 of 10 concurrent opens went through; the other 9 failed `capacity not enough` after fnn's 5 quick retries. With H's wallet split into 40 cells, 10 of 10 went through.
- **W settling force-closes (spikes 3b, 3c).** With one fee cell, 7 simultaneous force-closes took 41.9 s and produced 112 `Not enough capacity` retries. With 21 cells they took 16.7 s with no errors.

Rule: keep each operator wallet (H, W, the treasury) split into many cells. Use at least 4× the peak number of concurrent operations, and run a splitter job to top them up.

### 6. One failed hop can lock a payer out for hours

fnn's payment history (`history.rs`) penalises the hop where a payment failed, per payer, and persists the record:
- `UnknownNextPeer` or `PermanentChannelFailure` (e.g. H's next peer, S, is offline) records `fail_amount = 0`. The amount the router then believes can pass is `trunc(e^(t / 30 min))` shannons, so a 0.01 CKB tap stays at probability 0 for about 6.9 h, and 1 CKB for about 9.2 h.
- `TemporaryChannelFailure` (congestion) records the failed amount. The same truncation keeps that amount, and anything larger, at probability 0 for about 21 min.
- A later success on the same hop resets the record. That is why spike 9 recovered: its held effects settled after the link came back.

A private H→S channel reached by a hop hint is never cleared by fnn, and there is no RPC to clear it. Explicit routes (`send_payment_with_router`) can't use it either, because the channel isn't in the payer's graph. Trampoline routing avoids the problem: failures beyond the trampoline node are not recorded against the payer's route. See spike 9b and design §3.

M1 refined this. The record for a channel the payer *owns* is cleared whenever that channel comes back up, including after a disconnect and reconnect to the peer (finding 8). That doesn't help a hinted H→S hop, which the payer doesn't own.

### 7. A trampoline payment never survives fnn's own retry

Found in M1's burst test, then read in the source (`payment.rs`, `graph.rs`). When an attempt fails in a retryable way, `resend_payment_attempt` rebuilds the route with `remain_fee_amount()`, which subtracts the fees of all active attempts. The attempt being retried still counts as active, and a trampoline attempt carries the whole fee budget. The budget left is 0, so the retry fails with:

```
max_fee_amount is too low for trampoline routing: recommend_minimal_fee=…, maximal_fee=… current_fee=0
```

No money moves. The viewer treats this error as "nothing was sent" and sends the same invoice again as a new payment (design §3). Worth reporting upstream.

### 8. A failure on the payer's own channel blocks larger payments, and a reconnect clears it

Also from M1 (`history.rs`). After a 30-tap overload from one viewer (more than the channel's 20 TLCs in flight), that viewer's node recorded a failure at the tap's amount on its own V→H channel. For about 21 minutes the router then refused anything at or above that amount: 0.05 and 0.1 CKB were routable while 0.15, 0.25 and 1 CKB got `no path found`.

- What records a failure on the visible route V→H: V's own channel refusing the TLC (`TemporaryChannelFailure`, recorded at the amount), or an unwrapped error from H (recorded at amount 0, which blocks everything for hours).
- What doesn't: errors from beyond the trampoline, which arrive wrapped, and a released hold (`InvoiceCancelled`), which counts as a success.
- What clears it: the channel coming back up. `disconnect_peer` then `connect_peer` to H took under 50 ms on devnet, and all five amounts were routable straight after.

The viewer does that reconnect by itself, when nothing is in flight on the channel (design §3). The router also gives up on a channel with about 90 payments pending (probability × 0.95 per pending attempt, cut off at 0.01), which is one reason the agent caps taps in flight at 60.

### 9. A node bans a hub that announces a private address

Found when M1 first ran on the public testnet, then read in the source (`gossip.rs`, `gossip_policy.rs`) and reproduced on devnet. A node whose config doesn't set `announce_private_addr: true` rejects every node announcement that lists only private addresses (`127.0.0.1`, a LAN address). Each rejection is a gossip violation worth 25 points:

```
Malicious gossip peer found Pubkey(02ba…): PolicyRejectedMessage
Active sync response from peer Pubkey(02ba…) rejected: PolicyRejectedMessage
```

The node asks its peer for gossip again every 10 s and gets the same announcement, so after four rounds (about 30 s) the score reaches 100. It then closes the connection and bans the peer for 10 minutes.

For a viewer's browser node and a hub on the same machine this meant: the wallet started, connected to the hub, and 30 s later dropped it. A viewer who read the page for half a minute before pressing "Open my wallet" got a button that never finished. The earlier browser runs opened the channel within 12 s of loading the page and never saw it.

What we do:

- The local setups (devnet and local testnet) give the browser node `announce_private_addr: true`. The browser end-to-end run now waits 40 s before opening the wallet and checks the hub is still connected; with the setting removed that check fails.
- A deployed hub must announce a public address or nothing at all (the plan is nothing: design §5).
- The wallet dials the hub again every 5 s while it is opening its channel, and after a minute says it couldn't reach the hub (it used to dial once and wait 15 minutes).

## Reproduce

These steps assume macOS or Linux, with Node 22 or later and pnpm 11.

```sh
pnpm install && pnpm build
pnpm devnet:setup     # ckb 0.202.0 + fnn 0.10.1 binaries into .bin/, fiber v0.10.1 (contract binaries) into vendor/
pnpm devnet:init      # wipes .devnet/, builds the chain, deploys contracts + test-USD, starts ckb and the 4 nodes
cd tools/spikes
pnpm spike1                       # opens V<->H and H->S, 50 payments
UDT=XUDT pnpm spike1              # spike 12 payments
pnpm spike2                       # funding floor
pnpm spike4
pnpm spike11
pnpm spike10                      # push vs sweep, 200 taps
npx playwright install chromium-headless-shell   # once, for the browser spikes
pnpm spike3                       # W recovery: baseline, W down at start, W restart (phase E waits 10 min)
pnpm spike3b                      # W link: D2, E2, E3
pnpm spike6                       # passkey PRF in Chromium's virtual authenticator (no devnet needed)
pnpm spike7                       # 10 concurrent treasury-funded opens, slots vs shared lock
pnpm spike9                       # H<->S link cut + burst (a peer ban would last 10 min)
pnpm spike9b                      # route lockout vs trampoline; stops and restarts S and V
pnpm spike3c                      # mass force-close of spike 7's orphaned channels; W fee float
pnpm spike15                      # Railway node (infra/railway/fnn, deployed and linked first): restart, redeploy, rebuild
CROWDCUE_DEVNET=.devnet-b CROWDCUE_PORT_SHIFT=100 pnpm exec tsx src/probe-m2.ts   # the M2 probe (ONLY=A,B,… picks parts)
cd ../.. && pnpm devnet:stop
```

Spike 4 reuses the channels that spike 1 opens, so run spike 1 first. Spikes 3 and 3b stop and start W themselves. If a spike crashes with effects still held, `pnpm reconcile` (from the repo root) cancels them; otherwise the leftover held TLCs make the next run's router give up. After a stop, `pnpm devnet:start` brings the same chain back up.

## Devnet

Fiber's e2e harness puts the Fiber contracts into the genesis block as files. A browser (fiber-js) node can only receive a chain spec as a string, and contract binaries can't be embedded in a TOML string, so a browser node can't join that chain. Spikes 3, 6 and 8 need one.

[tools/devnet](../../tools/devnet/src/devnet.ts) builds a chain that a browser node can join:
1. **Genesis** holds only CKB's bundled cells plus 10 funded keys: deployer, treasury, the 4 nodes, and 4 browser viewers.
2. **Contracts:** funding lock, commitment lock, auth, simple UDT, xUDT and always-success are deployed in one transaction.
3. **Test-USD** is minted as xUDT, with the treasury's lock hash as its 32-byte args.
4. **Configs:** every node, native or browser, points at those cells through `fiber.scripts` and `ckb.udt_whitelist`.

Everything a browser node needs is in `.devnet/deployment.json`.

## Still to run (plan order)

| # | Spike | Needs |
|---|---|---|
| 5 | OBS 33.0.3 on macOS: overlay → VTube Studio on 8001 and obs-websocket on 4455; `crossOriginIsolated` | OBS 33.0.3 and VTube Studio installed on the streaming Mac |
| 6 | PRF passkeys on real devices: macOS Safari/Chrome, iOS Safari, Android Chrome, Windows 11 Chrome, hybrid QR, and a synced second device | The devices, signed in to their passkey providers |
| 8 | #1791 app switches on mobile | An iPhone and an Android phone |
| 13 | Chat bots on a real stream's chat (built and tested against stand-ins; see the table above) | A live stream on YouTube and Kick; Twitch's developer app |
| 11c | The expiry race (`pnpm spike11c`): one held effect nobody settles or cancels. Who acts first, S or H? | **Done.** S fails the TLC back 2 h 40 m before the H→S expiry, with no force-close (run 2). With every node down through both expiries, H and S clean up the H→S TLC on return and V force-closes its own channel; V got everything back on chain (run 1). |
| — | Testnet re-runs of 1, 2, 4, 11 and 12 | Testnet CKB from the faucet |
