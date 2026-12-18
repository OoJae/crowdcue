# For judges: Crowdcue in five minutes

Crowdcue lets a live stream's viewers pay per tap for on-stream effects over Fiber. **A viewer is charged only if the effect actually fired.** Everything below runs on the CKB testnet with test money. A narrated demo film (2 min 27 s) is at https://youtu.be/DcVB0SRkyQk, and a 70-second silent recording of this walk-through is at https://crowdcue-stage.up.railway.app/demo.

## 1. Tap an effect (2 minutes, a phone or a desktop browser)

1. Open the stage: https://crowdcue-stage.up.railway.app. It is a stand-in streamer that is always live: a cartoon avatar connected to a real streamer node as its overlay.
2. Scan its QR code or press its link. The pay page opens, and your first tap makes a passkey. There is no seed phrase and no sign-up.
3. Tap **Wave**. Your first taps are free: the hub pays for them, and only for the ones that fire. The avatar waves on the stage, and your page says "Fired" with a receipt. Each card also shows its price in approximate dollars, at the mainnet price, because a tap costs a small fraction of a cent.
4. On the stage, press the button that makes the next effect fail, then tap again. Your page says **"Didn't fire, not charged"**, and the stage shows why. Once your taps are paid, "Your taps" adds up how many fired and how much stayed in your wallet, and says how soon each refused tap's hold was released.
5. Meanwhile the operator's treasury opens your wallet's channel to the hub with 150 test CKB, of which 100 is the channel's deposit. That takes about 2 minutes on testnet, because the funding transaction waits for real blocks. After that, taps are paid from your own channel. **Withdraw** closes it to your wallet's address. The treasury funds up to 5 new wallets per network address a day; past that the page says it can't set up more wallets, and the free taps still work.

## 2. Pledge to a crowd goal (2 minutes)

The stage keeps a refundable goal open: "Boss mode for everyone", 2 CKB in 5 minutes. A pledge is a payment held in your own channel until time's up:
- If the goal is reached, Boss mode fires, and only then is every pledge charged.
- If it falls short, every pledge is released and nobody pays.

Three test bots pledge to each stage goal, up to about 60% of its target, so once they have, a pledge of 1 CKB from you finishes it. They are my own test wallets on the testnet, and the stage says so. They only ever pay the stage's demo streamer, which the pilot report counts as mine, so they are never counted as viewers.

When the goal ends, the page checks the streamer node's signed record of every pledge against the hub's own signed count and against what your wallet saw. The stage then links to that goal's **proof page**, which anyone can open without a wallet. For example: https://crowdcue.up.railway.app/s/demo/goal/gmxri5x80 (a goal that was reached). It runs the same five checks in your browser and lists every pledge. If you pledged, your own pledges are marked. A new goal starts a minute after one ends, and the stage counts down to it.

## 3. Look at the evidence (1 minute)

- **Status page:** https://crowdcue.up.railway.app/status. The hosted hub's own node, read live: channels, totals, goals, and every load run and failure drill with its raw record.
- **What is real and what is a stand-in:** [live-vs-mocked.md](live-vs-mocked.md).
- **Who can do what with the money:** [trust-model.md](trust-model.md).
- **Numbers:** [benchmarks.md](benchmarks.md). Fifty viewer nodes in three regions, through the hosted hub. At 2 taps a second for nine and a half minutes (1,129 taps), a tap was on screen in 666 ms at the median and within 1.33 s for 95% of taps.
- **Failure drills:** [m4/](m4/). Seven failures caused on purpose. In each one, every tap and pledge ended fired and charged once, or not charged, and nothing was left held.
- **Real CKB on mainnet:** [m8/mainnet-proof.md](m8/mainnet-proof.md). On 17 Dec I paid my own streamer node from my own iPhone, under the real-money caps: a tap fired and charged, a message I skipped and wasn't charged for, a goal reached and charged, and a goal missed and released. Each goal has a proof page on the mainnet hub, such as https://crowdcue-mainnet.up.railway.app/s/oojae/goal/gmxs1c1sj.
- **Check the numbers yourself:** `pnpm verify` checks every figure quoted here and in the README against the records in `docs/`, then runs every unit test. `pnpm verify --live` also checks the hosted hub, the stage, the newest goal's signed record, and the mainnet goals' records.
- **For AI tools:** https://crowdcue.up.railway.app/llms.txt is a plain-text guide to all of the above, with the read-only API.

## How it uses Fiber

| Fiber feature | What Crowdcue does with it |
|---|---|
| **Hold invoices** | Each tap is a hold invoice issued by the streamer's node. The node settles it only after the OBS overlay confirms the effect ran, and cancels it otherwise, so the viewer pays nothing. A goal's pledges are hold invoices, settled together if the goal is reached and cancelled together if not. |
| **A browser node** | The viewer's wallet is fiber-js running in the page. Its keys come from a passkey (WebAuthn PRF), so the same passkey gives the same wallet on any device. |
| **External funding** | The operator's treasury signs only its own inputs to the viewer's channel-funding transaction. The channel closes to the viewer's own lock. |
| **Watchtower** | A watchtower recovers a viewer's balance after a force-close, and a sweep job returns it to the viewer's address. |
| **Private one-way channels** | The hub opens private one-way channels to each streamer's node, with the 5% fee fixed when the channel opens. Each payment names the hub as its trampoline node, and the hub picks its own channel to the streamer. No hop hints: with them, one tap that failed while the streamer was away locked that viewer out for hours (spike 9b). |
| **UDT channels** | Effects priced in test-USD, an xUDT the project mints, run end to end on a local chain. |

The full design is in [design.md](design.md). Six issues we found in fnn 0.10.1 are filed with the Fiber team as nervosnetwork/fiber#1878 to #1883 ([upstream/](upstream/)). The Fiber team opened a fix for #1883 the same day: nervosnetwork/fiber#1884, not merged yet. #1883 is the routing penalty behind the spike 9b lockout above.

## Run it yourself

The [README](../README.md) runs from a fresh checkout. `pnpm demo` starts a local chain, the nodes and the pages, and walks through a free tap, a refused one, a funded wallet and a paid tap. Its commands were run as written in a bare Node 22 container: [m6/fresh.json](m6/fresh.json).
