# For judges: Crowdcue in five minutes

Crowdcue lets a live stream's viewers pay per tap for on-stream effects over Fiber. **A viewer is charged only if the effect actually fired.** Everything below runs on the CKB testnet with test money.

## 1. Tap an effect (2 minutes, a phone or a desktop browser)

1. Open the stage: https://stage-production-c713218c.up.railway.app. It is a stand-in streamer that is always live: a cartoon avatar connected to a real streamer node as its overlay.
2. Scan its QR code or press its link. The pay page opens, and your first tap makes a passkey. There is no seed phrase and no sign-up.
3. Tap **Wave**. Your first taps are free: the hub pays for them, and only for the ones that fire. The avatar waves on the stage, and your page says "Fired" with a receipt.
4. On the stage, press the button that makes the next effect fail, then tap again. Your page says **"Didn't fire, not charged"**, and the stage shows why.
5. Meanwhile the operator's treasury opens your wallet's channel to the hub with 150 test CKB, of which 100 is the channel's deposit. That takes about 2 minutes on testnet, because the funding transaction waits for real blocks. After that, taps are paid from your own channel. **Withdraw** closes it to your wallet's address.

## 2. Pledge to a crowd goal (2 minutes)

The stage keeps a refundable goal open: "Boss mode for everyone", 2 CKB in 5 minutes. A pledge is a payment held in your own channel until time's up:
- If the goal is reached, Boss mode fires, and only then is every pledge charged.
- If it falls short, every pledge is released and nobody pays.

When the goal ends, the page checks the streamer node's signed record of every pledge against the hub's own signed count and against what your wallet saw.

## 3. Look at the evidence (1 minute)

- **Status page:** https://hub-production-eded20a3.up.railway.app/status. The hosted hub's own node, read live: channels, totals, goals, and every load run and failure drill with its raw record.
- **What is real and what is a stand-in:** [live-vs-mocked.md](live-vs-mocked.md).
- **Who can do what with the money:** [trust-model.md](trust-model.md).
- **Numbers:** [benchmarks.md](benchmarks.md). Fifty viewer nodes in three regions, through the hosted hub. A tap was on screen in 695 ms at the median and within 1.4 s for 95% of taps, at 2 taps a second for five minutes.
- **Failure drills:** [m4/](m4/). Seven failures caused on purpose. In each one, every tap and pledge ended fired and charged once, or not charged, and nothing was left held.

## How it uses Fiber

| Fiber feature | What Crowdcue does with it |
|---|---|
| **Hold invoices** | Each tap is a hold invoice issued by the streamer's node. The node settles it only after the OBS overlay confirms the effect ran, and cancels it otherwise, so the viewer pays nothing. A goal's pledges are hold invoices, settled together if the goal is reached and cancelled together if not. |
| **A browser node** | The viewer's wallet is fiber-js running in the page. Its keys come from a passkey (WebAuthn PRF), so the same passkey gives the same wallet on any device. |
| **External funding** | The operator's treasury signs only its own inputs to the viewer's channel-funding transaction. The channel closes to the viewer's own lock. |
| **Watchtower** | A watchtower recovers a viewer's balance after a force-close, and a sweep job returns it to the viewer's address. |
| **Private one-way channels** | The hub opens private one-way channels to each streamer's node, with the 5% fee fixed when the channel opens. Payments reach the streamer through a hop hint. |
| **UDT channels** | Effects priced in test-USD, an xUDT the project mints, run end to end on a local chain. |

The full design is in [design.md](design.md). Upstream issues we found in fnn 0.10.1 are drafted in [upstream/](upstream/).

## Run it yourself

The [README](../README.md) runs from a fresh checkout. `pnpm demo` starts a local chain, the nodes and the pages, and walks through a free tap, a refused one, a funded wallet and a paid tap. Its commands were run as written in a bare Node 22 container: [m6/fresh.json](m6/fresh.json).
