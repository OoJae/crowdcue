# Issue drafts for nervosnetwork/fiber

Behaviour in fnn 0.10.1 that Crowdcue found, worked around, and thinks the Fiber team would want to know about. Each draft below is ready to post as one GitHub issue. None has been posted yet. Before posting, check each one against the current `develop` branch and the open issues, because some may already be fixed or reported.

Not drafted: the router's ×0.95 per pending payment, and a failure on the payer's own channel blocking larger payments until a reconnect (spike report findings 2 and 8). Both follow from how the router is meant to score paths, and a reconnect clears the second. Findings 4 and 5 are notes on how fnn works, not problems.

The evidence links point into this repository: the spike reports ([../spikes/README.md](../spikes/README.md)), the design notes ([../design.md](../design.md)) and the raw run records.

| # | Draft | Kind | What it cost us |
|---|---|---|---|
| 1 | [A trampoline payment never survives fnn's own retry](#1-a-trampoline-payment-never-survives-fnns-own-retry) | Bug | Every retryable failure ends the payment; the client must resend |
| 2 | [An open abandoned after the accept leaves the acceptor stuck in `SigningCommitment`](#2-an-open-abandoned-after-the-accept-leaves-the-acceptor-stuck-in-signingcommitment) | Bug | A reserved cell on the hub, until the hub abandons the channel too |
| 3 | [A rejected private-address announcement counts as malicious gossip, and gets the peer banned](#3-a-rejected-private-address-announcement-counts-as-malicious-gossip-and-gets-the-peer-banned) | Bug / policy | A browser wallet dropped its hub 30 s after connecting |
| 4 | [`pending_tlcs` keeps removed TLCs listed until the next commitment round](#4-pending_tlcs-keeps-removed-tlcs-listed-until-the-next-commitment-round) | Docs / API | Counts and "nothing pending" checks that never finish on an idle channel |
| 5 | [No way to clear a payer's history for a hop-hinted private channel](#5-no-way-to-clear-a-payers-history-for-a-hop-hinted-private-channel) | Feature request | Payers locked out of a streamer for hours after it was briefly offline |
| 6 | [A `list_invoices` RPC](#6-a-list_invoices-rpc) | Feature request | Reconciliation after a restart has to start from the channels' TLCs |
| 7 | [One refused payment writes off a direct peer in the payer's history for hours](#7-one-refused-payment-writes-off-a-direct-peer-in-the-payers-history-for-hours) | Bug | The hub can't pay a streamer over a ready, funded channel until the channel is re-established |

---

## 1. A trampoline payment never survives fnn's own retry

**Version:** fnn 0.10.1, and fiber-js 0.10.1 in the browser.

**What happens.** When a trampoline payment's first attempt fails in a way fnn retries, the retry fails at once with:

```
max_fee_amount is too low for trampoline routing: recommend_minimal_fee=…, maximal_fee=… current_fee=0
```

and the payment ends `Failed`. No money moves.

**Why, as far as we can read it.** `resend_payment_attempt` (`payment.rs`) rebuilds the route with `remain_fee_amount()`, which subtracts the fees of every active attempt. The attempt being retried still counts as active. A trampoline attempt carries the whole fee budget, so the budget left for the retry is 0.

**To reproduce.** Send a trampoline payment (`send_payment` with `trampoline_hops`) whose first attempt fails in a retryable way. We hit it in a burst test, where one viewer's node sent more payments at once than its channel to the hub (the trampoline) allows in flight (`max_tlc_number_in_flight` 20). We reproduced it on a local chain.

**Expected.** The retry gets the budget the failed attempt had, or the failed attempt stops counting as active before the retry's route is built.

**Workaround.** Our client treats this exact error (with `current_fee=0`) as "nothing was sent" and sends the same invoice again as a new payment.

**Evidence.** [../spikes/README.md, finding 7](../spikes/README.md#7-a-trampoline-payment-never-survives-fnns-own-retry); [../design.md, "Two router behaviours the viewer works around"](../design.md).

---

## 2. An open abandoned after the accept leaves the acceptor stuck in `SigningCommitment`

**Version:** fnn 0.10.1.

**What happens.** The opener calls `open_channel_with_external_funding`, the acceptor accepts, and both sides reach `SigningCommitment`. The opener then calls `abandon_channel` before submitting the funding transaction. The opener goes to `Closed / FUNDING_ABORTED`. The acceptor stays in `SigningCommitment` indefinitely, and keeps the cell it reserved for its side of the funding.

With the acceptor's wallet in one cell, the opener's next open then failed with `TxAbort`, because the acceptor had `capacity not enough`. Calling `abandon_channel` on the acceptor cleared it.

**Expected.** The acceptor learns that the opener abandoned the open, or times out a channel that has sat in `SigningCommitment` for too long, and releases the reserved cell.

**Workaround.** Our hub's relay abandons acceptor-side opens that were never signed after a timeout of its own.

**Evidence.** [../spikes/README.md, "Probe M2", part E](../spikes/README.md#probe-m2-onboarding-primitives), with the raw record in `docs/spikes/data/probe-m2-onboarding.json`.

---

## 3. A rejected private-address announcement counts as malicious gossip, and gets the peer banned

**Version:** fnn 0.10.1.

**What happens.** A node whose config doesn't set `announce_private_addr: true` rejects every node announcement that lists only private addresses (`127.0.0.1`, a LAN address). Each rejection is scored as a gossip violation of 25 points:

```
Malicious gossip peer found Pubkey(02ba…): PolicyRejectedMessage
Active sync response from peer Pubkey(02ba…) rejected: PolicyRejectedMessage
```

The node asks the same peer for gossip again every 10 s and gets the same announcement. After four rounds, about 30 s, the score reaches 100: the node closes the connection and bans the peer for 10 minutes.

**To reproduce.** Run two nodes on one machine. Give A an announced address of `127.0.0.1`, leave `announce_private_addr` unset on B, and connect B to A. B drops A about 30 s later.

**Impact for us.** A viewer's browser node connected to a hub on the same machine (our local setup), and dropped it 30 s later. A viewer who read the page for half a minute before opening their wallet got a button that never finished.

**Expected.** A policy rejection of an announcement the peer is allowed to make isn't scored as malice. Or the node doesn't ask the same peer for the same announcement again every 10 s.

**Workaround.** Our local setups set `announce_private_addr: true` on the browser node. A deployed hub announces nothing at all.

**Evidence.** [../spikes/README.md, finding 9](../spikes/README.md#9-a-node-bans-a-hub-that-announces-a-private-address) (read in `gossip.rs` and `gossip_policy.rs`, and reproduced on a local chain).

---

## 4. `pending_tlcs` keeps removed TLCs listed until the next commitment round

**Version:** fnn 0.10.1.

**What happens.** `list_channels[].pending_tlcs` returns every TLC still in the channel's `tlc_state`, including cancelled ones. A cancelled TLC stays listed, with status `RemoveAckConfirmed`, until the next commitment round on that channel runs `clean_up_failed_tlcs` (`channel.rs`). On an idle channel that can be indefinitely: after 60 held payments were all cancelled together, the idle channel still listed 59 removed inbound TLCs. Settled TLCs are dropped at once.

They don't count against `max_tlc_number_in_flight` or the value in flight, so nothing is blocked. But anything that counts `pending_tlcs`, or waits until none are pending, gets it wrong.

**Expected.** One of: removed TLCs left out of `pending_tlcs`, a field or a documented status that says a TLC is gone, or a sentence in the RPC docs saying that `pending_tlcs` includes removed TLCs and how to tell.

**Workaround.** Our RPC client filters by status: `Committed` for what is held, and anything not removed for what is live.

**Evidence.** [../spikes/README.md, finding 1](../spikes/README.md#1-pending_tlcs-lists-tlcs-that-are-already-gone).

---

## 5. No way to clear a payer's history for a hop-hinted private channel

**Version:** fnn 0.10.1.

**What happens.** fnn's payment history (`history.rs`) records a failed hop per payer and keeps the record. When H's next peer S is offline, the failure (`UnknownNextPeer` or `PermanentChannelFailure`) is recorded with `fail_amount = 0`. The amount the router then believes can pass that hop is `trunc(e^(t / 30 min))` shannons. So a 0.01 CKB payment stays at probability 0 for about 6.9 hours after the failure, and 1 CKB for about 9.2 hours. A later success over the same hop resets it, but no payment is attempted while the probability is 0.

When that hop is a private H→S channel the payer reaches through a hop hint, nothing clears it:
- the payer doesn't own the channel, so reconnecting doesn't reset it (which does work for the payer's own channels);
- `send_payment_with_router` can't name the channel, because it isn't in the payer's graph;
- no RPC removes or resets a history entry.

**Impact for us.** A streamer's node offline for a few seconds locked out every viewer who tried to tap during that moment, for hours, though the node was back.

**Expected.** One of: an RPC to forget the history for a channel or a node, history not kept for hops that came from the caller's own hop hints, or a cap on how long a 0 amount blocks a hop.

**Workaround.** We pay through the hub as a trampoline: failures beyond the trampoline aren't recorded against the payer's route.

**Evidence.** [../spikes/README.md, finding 6 and spike 9b](../spikes/README.md#6-one-failed-hop-can-lock-a-payer-out-for-hours).

---

## 6. A `list_invoices` RPC

**Version:** fnn 0.10.1.

**What we needed.** A service that issues hold invoices has to find, after a restart, every invoice that is still `Received` or `Open`, and settle or cancel each one. fnn has no RPC that lists invoices. So on every start our agent collects payment hashes from the live inbound TLCs on its channels, calls `get_invoice` on each, and cancels anything held that it has no decision for. That misses invoices whose TLC has already gone, and costs one call per hash.

**Asked for.** `list_invoices`, with a status filter (`Open`, `Received`) and paging.

**Evidence.** [../spikes/README.md, finding 3](../spikes/README.md#3-no-list_invoices-so-reconciliation-starts-from-the-channels); the prototype is `tools/spikes/src/reconcile.ts`.

---

## 7. One refused payment writes off a direct peer in the payer's history for hours

**Version:** fnn 0.10.1.

**What happens.** Node A has a ready channel to node B and pays B directly (a two-node route). If B refuses the TLC with `FinalIncorrectTlcAmount` or `FinalIncorrectExpiryDelta`, `record_payment_fail_with_index` (`history.rs`) calls `fail_node` on B. That records the A–B pair as failed at amount 0. Afterwards every payment A tries to B fails at once with:

```
Send payment error: Failed to build route, PathFind error: no path found
```

This lasts hours, though the channel is ready and funded. With amount 0, the router's limit for the pair is `trunc(e^(t / 30 min))` shannons, so a 0.1 CKB payment is blocked for about 8 hours. The default arm for other final-hop errors calls `fail_node` as well.

The refusal says something about that one payment (its amount or its expiry), not about the channel. In our case the payer itself sent the wrong amount, and its own channel paid for it.

**To reproduce** (we ran this on a local chain, fnn 0.10.1 on both nodes):
1. B: `new_invoice` for 1 CKB with a `payment_hash` and the default hash algorithm.
2. A: `send_payment` with `target_pubkey` B, `amount` 0.5 CKB and that `payment_hash`. It ends `Failed` with `FinalIncorrectTlcAmount`.
3. B: a new invoice for 0.1 CKB. A: `send_payment` with `dry_run: true` for it. The result is "no path found", with 343 CKB on A's side of the ready channel.
4. A: `disconnect_peer` B, then B reconnects. The channel comes back up, `OwnedChannelUpdateEvent::Up` removes the channel's history, and A's next payment to B succeeds.

**Expected.** A final-hop refusal on a direct channel doesn't mark the channel as unable to carry any amount. Or it does so only briefly, or only for the amount that was refused.

**Workaround.** Our relay asks the hub's node for a `dry_run` to each streamer every 30 s. After two "no path found" answers over a ready, funded and idle channel, it drops the streamer's node, which dials back.

**Evidence.** `tools/e2e/src/hub-route.ts` and its record `docs/m4/hub-route.json` (7 of 7 checks); [../design.md, "Two router behaviours the viewer works around"](../design.md).
