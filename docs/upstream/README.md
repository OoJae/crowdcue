# Issues filed with nervosnetwork/fiber

Behaviour in fnn 0.10.1 that Crowdcue found, worked around, and thinks the Fiber team would want to know about. Each draft below was posted as one GitHub issue, as written: this repository was private when they were posted, so each carries its own evidence (steps, numbers, error strings) instead of linking here. Six were posted on 17 Dec 2026, as nervosnetwork/fiber#1878 to #1883.

**Checked on 17 Dec 2026** against `develop` @ ee646fd (14 Dec 2026) and the open and closed issues. Draft 1 is fixed on develop, so it wasn't posted; the other six were still present and not reported, and are now filed.

Not drafted: the router's ×0.95 per pending payment, and a failure on the payer's own channel blocking larger payments until a reconnect (spike report findings 2 and 8). Both follow from how the router is meant to score paths, and a reconnect clears the second. Findings 4 and 5 are notes on how fnn works, not problems.

The full evidence is in this repository: the spike reports ([../spikes/README.md](../spikes/README.md)), the design notes ([../design.md](../design.md)) and the raw run records.

| # | Draft | Kind | What it cost us | Status (checked 17 Dec 2026 against develop @ ee646fd) |
|---|---|---|---|---|
| 1 | [A trampoline payment never survives fnn's own retry](#1-a-trampoline-payment-never-survives-fnns-own-retry) | Bug | Every retryable failure ended the payment; the client had to resend | **Fixed on develop** by nervosnetwork/fiber#1623 (commit 12fd72f, in v0.11.0-rc1): `retry_fee_amount` leaves the retried attempt out. Not posting. |
| 2 | [An open abandoned after the accept leaves the acceptor in `SigningCommitment`, holding a reserved cell](#2-an-open-abandoned-after-the-accept-leaves-the-acceptor-in-signingcommitment-holding-a-reserved-cell) | Bug | A reserved cell on the hub, for up to a day, unless the hub abandons the channel too | Posted: [nervosnetwork/fiber#1878](https://github.com/nervosnetwork/fiber/issues/1878) |
| 3 | [A node announcement with only private addresses is scored as malicious gossip, and the peer is banned after about 30 s](#3-a-node-announcement-with-only-private-addresses-is-scored-as-malicious-gossip-and-the-peer-is-banned-after-about-30-s) | Bug / policy | A browser wallet dropped its hub 30 s after connecting | Posted: [nervosnetwork/fiber#1879](https://github.com/nervosnetwork/fiber/issues/1879) (related: nervosnetwork/fiber#1646) |
| 4 | [`list_channels` `pending_tlcs` keeps removed TLCs listed until the next commitment round](#4-list_channels-pending_tlcs-keeps-removed-tlcs-listed-until-the-next-commitment-round) | Docs / API | Counts and "nothing pending" checks that never finish on an idle channel | Posted: [nervosnetwork/fiber#1880](https://github.com/nervosnetwork/fiber/issues/1880) |
| 5 | [No way to clear payment history for a hop-hinted private channel, so one failure blocks a payer for hours](#5-no-way-to-clear-payment-history-for-a-hop-hinted-private-channel-so-one-failure-blocks-a-payer-for-hours) | Feature request | Payers locked out of a streamer for hours after it was briefly offline | Posted: [nervosnetwork/fiber#1881](https://github.com/nervosnetwork/fiber/issues/1881) |
| 6 | [Feature request: a `list_invoices` RPC](#6-feature-request-a-list_invoices-rpc) | Feature request | Reconciliation after a restart has to start from the channels' TLCs | Posted: [nervosnetwork/fiber#1882](https://github.com/nervosnetwork/fiber/issues/1882) (related: nervosnetwork/fiber#259) |
| 7 | [A final-hop refusal on a direct channel writes off the peer in the payer's history for hours](#7-a-final-hop-refusal-on-a-direct-channel-writes-off-the-peer-in-the-payers-history-for-hours) | Bug | The hub can't pay a streamer over a ready, funded channel until the channel is re-established | Present on the direct-channel branch; nervosnetwork/fiber#1752 fixed only the multi-hop case. Posted: [nervosnetwork/fiber#1883](https://github.com/nervosnetwork/fiber/issues/1883). A fix was opened the same day: [nervosnetwork/fiber#1884](https://github.com/nervosnetwork/fiber/pull/1884), not merged as of 17 Dec |

---

## 1. A trampoline payment never survives fnn's own retry

**Status: fixed on develop, not posting.** nervosnetwork/fiber#1623 ("LSP support", commit 12fd72f, 25 Nov 2026, shipped in v0.11.0-rc1) added `PaymentSession::retry_fee_amount`, which rebuilds the retry's route with the retried attempt left out of the active set. Its test asserts the old behaviour (`remain_fee_amount()` is 0 for a sender-side trampoline retry) next to the new one. Drop our workaround once we move to 0.11.

**What happened on 0.10.1.** When a trampoline payment's first attempt failed in a way fnn retries, the retry failed at once with `max_fee_amount is too low for trampoline routing: recommend_minimal_fee=…, maximal_fee=… current_fee=0`, and the payment ended `Failed`. `resend_payment_attempt` (`payment.rs`) rebuilt the route with `remain_fee_amount()`, which still counted the attempt being retried, and a trampoline attempt carries the whole fee budget.

**Workaround (still in place).** Our client treats this exact error (with `current_fee=0`) as "nothing was sent" and sends the same invoice again as a new payment. Evidence: [../spikes/README.md, finding 7](../spikes/README.md#7-a-trampoline-payment-never-survives-fnns-own-retry).

---

## 2. An open abandoned after the accept leaves the acceptor in `SigningCommitment`, holding a reserved cell

**Version:** fnn 0.10.1. The code paths named below are unchanged on `develop` (ee646fd).

Found while building a stream-payments app on fnn 0.10.1, where a hub accepts many externally funded channel opens from browser wallets.

**What happens.**
1. Node A calls `open_channel_with_external_funding` to node B, and B accepts. Both sides reach `SigningCommitment` (flags `OUR_COMMITMENT_SIGNED_SENT|THEIR_COMMITMENT_SIGNED_SENT|COMMITMENT_SIGNED_SENT`).
2. Before submitting the signed funding transaction, A calls `abandon_channel`. A's channel goes to `Closed` with `FUNDING_ABORTED`.
3. B isn't told. Its channel stays in `SigningCommitment`, and B keeps the cell it reserved for its side of the funding.

B releases it only when its own funding timeout fires (`funding_timeout_seconds`, 1 day by default; `can_abort_funding_on_timeout` includes `SigningCommitment`), or when B calls `abandon_channel` itself. As far as we can read it, `abandon_channel` (`network.rs`) stops the local channel actor with `StopReason::Abandon` and sends nothing to the peer.

**Why it matters.** With B's wallet in one cell, A's next open to B failed, because B had `capacity not enough`:

```
open_channel_with_external_funding: Channel Hash256(0x…) stopped before unsigned external funding tx was returned: AbortFundingWithDetail("[Channel Hash256(0x…)] Received TxAbort from peer during state CollaboratingFundingTx(CollaboratingFundingTxFlags(AWAITING_REMOTE_TX_CO…
```

A hub that accepts opens from many wallets can have cells tied up for a day by openers that give up after the accept. `abandon_channel` on B released the cell at once, and the next open went through.

**To reproduce** (local devnet, fnn 0.10.1 on both nodes):
1. Give B a wallet of a single cell.
2. A: `open_channel_with_external_funding` to B; B: `accept_channel`.
3. A: `abandon_channel` before `submit_signed_funding_tx`.
4. `list_channels` on B shows the channel still in `SigningCommitment`. A second open from A fails as above.

**Expected.** One of:
- the opener tells the peer when it abandons a channel the peer has accepted (an error or `TxAbort` message), so the acceptor stops it and releases its cell;
- a much shorter timeout for an acceptor waiting in `SigningCommitment`.

**Workaround.** Our hub's service calls `abandon_channel` on acceptor-side opens that haven't been signed after a timeout of its own.

---

## 3. A node announcement with only private addresses is scored as malicious gossip, and the peer is banned after about 30 s

**Version:** fnn 0.10.1. Unchanged on `develop` (ee646fd).

Found while building a stream-payments app on fnn 0.10.1: a browser wallet (fiber-js) connected to a hub on the same machine dropped the hub half a minute later.

**What happens.** A node whose config doesn't set `announce_private_addr: true` rejects every node announcement that lists only private addresses (`127.0.0.1`, a LAN address). In `gossip.rs` that rejection is `GossipMessageProcessingError::ProcessingError("private address node announcement")`, which `violation()` maps to `GossipViolation::PolicyRejectedMessage`, worth 25 points:

```
Malicious gossip peer found Pubkey(02ba…): PolicyRejectedMessage
Active sync response from peer Pubkey(02ba…) rejected: PolicyRejectedMessage
```

The node asks the same peer for gossip again every 10 s and gets the same announcement. After four rounds, about 30 s, the score reaches the ban threshold (`DEFAULT_GOSSIP_BAN_THRESHOLD`, 100): the node closes the connection and bans the peer for 10 minutes (`DEFAULT_GOSSIP_BAN_DURATION_MS`).

**To reproduce.** Run two nodes on one machine. Give A an announced address of `127.0.0.1` (with `announce_private_addr: true` on A so it announces it), leave `announce_private_addr` unset on B, and connect B to A. B logs the lines above every 10 s and drops A about 30 s after connecting.

**Impact for us.** A viewer's browser node started, connected to the hub, and dropped it 30 s later. A viewer who read the page for half a minute before opening their wallet got a button that never finished.

**Expected.** Either of:
- a policy rejection of an announcement the peer is allowed to make isn't scored as a violation (it is a local filtering choice, not misbehaviour);
- the node doesn't ask the same peer for the same rejected announcement every 10 s.

**Workaround.** Our local setups set `announce_private_addr: true` on the browser node. A deployed hub announces no address at all.

Related: nervosnetwork/fiber#1646 (the same private-address filter drops QUIC announced addresses).

---

## 4. `list_channels` `pending_tlcs` keeps removed TLCs listed until the next commitment round

**Version:** fnn 0.10.1. Unchanged on `develop` (ee646fd).

Found while building a stream-payments app on fnn 0.10.1 that holds many payments at once (hold invoices) and settles or cancels them together.

**What happens.** `list_channels[].pending_tlcs` is built from `tlc_state.all_tlcs()` (`rpc/channel.rs`), so it includes TLCs that have already been removed. A cancelled TLC stays listed, with status `RemoveAckConfirmed`, until the next commitment round on that channel runs `clean_up_failed_tlcs` (`channel.rs`). On an idle channel that may not happen for a long time: after 60 held payments were all cancelled together, the idle channel still listed 59 removed inbound TLCs. Settled TLCs are dropped at once.

Removed TLCs don't count against `max_tlc_number_in_flight` or the value in flight, so nothing is blocked. But anything that counts `pending_tlcs`, or waits until nothing is pending, gets it wrong. Our balance check hung for exactly that reason until it filtered by status.

**To reproduce.** On a channel A→B, hold several payments on B (hold invoices), cancel them all with `cancel_invoice`, then leave the channel idle and call `list_channels` on B: the TLCs are still listed as `RemoveAckConfirmed`. The next payment on the channel clears them.

**Expected.** One of:
- removed TLCs left out of `pending_tlcs`;
- a field, or a documented status, that says a TLC is gone;
- a sentence in the RPC docs saying that `pending_tlcs` includes removed TLCs, and which statuses mean that.

**Workaround.** Our client filters by status: `Committed` for what is held, and anything not removed for what is live.

---

## 5. No way to clear payment history for a hop-hinted private channel, so one failure blocks a payer for hours

**Version:** fnn 0.10.1. Unchanged on `develop` (ee646fd).

Found while building a stream-payments app on fnn 0.10.1: viewers pay a streamer's node S through a hub H, over a private H→S channel that they reach with a hop hint.

**What happens.** fnn's payment history (`history.rs`) records a failed hop per payer and persists it. When H's next peer S is offline, the failure (`UnknownNextPeer` or `PermanentChannelFailure`) is recorded at amount 0. The amount the router then believes can pass that hop is `trunc(e^(t / 30 min))` shannons (`cannot_send`, `DEFAULT_BIMODAL_DECAY_TIME`). So a 0.01 CKB payment stays at probability 0 for about 6.9 hours after the failure, and 1 CKB for about 9.2 hours. A later success over the same hop resets it, but no payment is attempted while the probability is 0.

When the hop is a private channel the payer reaches through a hop hint, nothing clears it:
- the payer doesn't own the channel, so reconnecting doesn't reset it (`OwnedChannelUpdateEvent::Up` removes the history of the payer's own channels only);
- `send_payment_with_router` can't name the channel, because it isn't in the payer's graph;
- no RPC removes or resets a history entry.

**What we measured** (local devnet, fnn 0.10.1). Five 0.01 CKB payments over the hop hint went through (p50 57 ms). We stopped S's process and sent one payment: `UnknownNextPeer` from H. S came back and its channel to H was ready within 20 ms, but 0 of 18 payments in the next 3 minutes went through; each failed at once with `no path found`. Restarting the payer's node didn't help, because the history is persisted.

**Impact for us.** A streamer's node offline for a few seconds locked out, for hours, every viewer who tried to pay in that moment, though the node was back.

**Expected.** One of:
- an RPC to forget the history for a channel or a node;
- no history kept for hops that come from the caller's own hop hints;
- a cap on how long an amount-0 failure blocks a hop.

**Workaround.** We pay through H as a trampoline (`trampoline_hops: [H]`): failures beyond the trampoline aren't recorded against the payer's route. In the same test, 18 of 18 payments over trampoline went through after S came back.

---

## 6. Feature request: a `list_invoices` RPC

**Version:** fnn 0.10.1; `develop` (ee646fd) has no such RPC either.

**What we needed.** A service that issues hold invoices has to find, after a restart, every invoice that is still `Received` or `Open`, and settle or cancel each one. fnn has no RPC that lists invoices. So on every start our service collects payment hashes from the live inbound TLCs on its channels, calls `get_invoice` on each, and cancels anything held that it has no decision for. That misses invoices whose TLC has already gone, and costs one call per hash. (In one run it released 59 stranded held payments this way, with no errors.)

**Asked for.** `list_invoices`, with a status filter (`Open`, `Received`, …), a creation-time range, and paging, like `list_payments`.

Found while building a stream-payments app on fnn 0.10.1. Related: nervosnetwork/fiber#259 (subscribing to invoice status).

---

## 7. A final-hop refusal on a direct channel writes off the peer in the payer's history for hours

**Version:** fnn 0.10.1. Unchanged on `develop` (ee646fd): nervosnetwork/fiber#1752 changed the multi-hop case, but the `len == 2` branch still calls `fail_node`.

Found while building a stream-payments app on fnn 0.10.1, where a hub pays a streamer's node directly over their channel.

**What happens.** Node A has a ready channel to node B and pays B directly (a two-node route). If B refuses the TLC with `FinalIncorrectTlcAmount` or `FinalIncorrectExpiryDelta`, `record_payment_fail_with_index` (`history.rs`) takes the `len == 2` branch and calls `fail_node` on B. That records the A–B pair as failed at amount 0. Afterwards every payment A tries to B fails at once with:

```
Send payment error: Failed to build route, PathFind error: no path found
```

This lasts hours, though the channel is ready and funded. At amount 0 the router's limit for the pair is `trunc(e^(t / 30 min))` shannons, so a 0.1 CKB payment is blocked for about 8 hours. The default arm for other final-hop errors calls `fail_node` as well.

The refusal says something about that one payment (its amount or its expiry), not about the channel. In our case the payer itself sent the wrong amount, and it was its own channel that got written off.

**To reproduce** (local devnet, fnn 0.10.1 on both nodes):
1. B: `new_invoice` for 1 CKB with a `payment_hash` and the default hash algorithm.
2. A: `send_payment` with `target_pubkey` B, `amount` 0.5 CKB and that `payment_hash`. It ends `Failed` with `FinalIncorrectTlcAmount`.
3. B: a new invoice for 0.1 CKB. A: `send_payment` with `dry_run: true` for it. The result is `no path found`, with 343 CKB on A's side of the ready channel.
4. A: `disconnect_peer` B, then B reconnects (about 0.5 s). The channel comes back up, `OwnedChannelUpdateEvent::Up` removes the channel's history, and A's next payment to B succeeds (259 ms).

**Expected.** A final-hop refusal on a direct channel doesn't mark the channel as unable to carry any amount. Or it does so only briefly, or only for the amount that was refused.

**Workaround.** Our hub's service asks its node for a `dry_run` to each streamer every 30 s. After two `no path found` answers over a ready, funded and idle channel, it drops the streamer's node, which dials back.
