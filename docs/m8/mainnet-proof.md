# Real CKB on mainnet, 17 Dec 2026

On 17 Dec I ran Crowdcue with real CKB on the CKB mainnet. I was on both sides: my own streamer node ("OoJae") took the payments, and my own iPhone paid them. This proves the money moves as the design says on the real chain; it is not a stream with outside viewers.

## The setup

- **The hub, watchtower and my streamer node** run on Railway from the same images as the hosted testnet, with the real-money caps on: at most 300 CKB a channel, 20 CKB a tap or pledge, 60 CKB per wallet a day and 1,000 CKB per stream a day. No treasury and no free taps: a viewer brings their own CKB.
- **The hub's channel to my node**, 400 CKB, opened at 15:06 UTC: [0x6bb4f5ac…13f18f3](https://explorer.nervos.org/transaction/0x6bb4f5ac3cad85f61a0ac56177471587a40be61105c1d3b4877c1dab913f18f3).
- **My phone's wallet** is a passkey in the phone's browser. I sent it 300 CKB and it opened a 200 CKB channel to the hub at 20:06 UTC: [0x7ed0b450…eb9bb575](https://explorer.nervos.org/transaction/0x7ed0b450b501b3bb849dd8510039b0c353f2226311a4dad5935b62beeb9bb575). Of the 200, 100 is the channel's deposit and 100 was mine to spend.
- **The overlay** was a plain browser window on my Mac, not OBS.

## What happened

| | What I did | What happened | Its record |
|---|---|---|---|
| 1 | Tapped **Cheer** (1 CKB) | Fired; charged 1.05 CKB, the price plus the hub's 5% | |
| 2 | Sent a **Message** (1 CKB), which waits for my approval; I pressed **Skip** in the studio | Not read, not charged; the hold was released 37 s after the tap | |
| 3 | Started a refundable goal (1 CKB, reward Hype) and pledged 1 CKB | **Reached**: Hype fired, then the pledge was charged, 1.05 CKB | [gmxs1c1sj](https://hub-production-4d8ee646.up.railway.app/s/oojae/goal/gmxs1c1sj) |
| 4 | Started a refundable goal (5 CKB) and pledged 0.5 CKB | **Missed**: the pledge was released; nobody paid | [gmxs1104g](https://hub-production-4d8ee646.up.railway.app/s/oojae/goal/gmxs1104g) |
| 5 | Ran goal 3 once before, with the overlay in a background tab | **Reached, but Hype couldn't fire**: my node tried three times and the overlay never confirmed, so the pledge was released; nobody paid | [gmxs0ybbm](https://hub-production-4d8ee646.up.railway.app/s/oojae/goal/gmxs0ybbm) |
| 6 | Started an all-pay goal (2 CKB) by picking the wrong kind, and pledged 0.1 CKB eleven times | **Missed, charged anyway**, as all-pay says: 1.1 CKB | [gmxs0nz10](https://hub-production-4d8ee646.up.railway.app/s/oojae/goal/gmxs0nz10) |
| 7 | Tapped **Hype** (5 CKB) | Fired; charged 5.25 CKB | |

Each goal's link is its public proof page. It checks, in your browser and without a wallet, my node's signed record of every pledge against the hub's own signed count. All four hold up, and `pnpm verify --live` checks them again.

## The money

- My phone's wallet paid **8.505 CKB**: 1.05 and 5.25 for the two taps, 1.05 for the goal that was reached and 1.155 for the all-pay goal.
- My node received **8.1 CKB**. The hub kept **0.405 CKB**, exactly 5%.
- Nothing was left held. The hub's [status page](https://hub-production-4d8ee646.up.railway.app/status) shows its channels live.
- These payments moved inside the two channels, off chain. They reach the chain when a channel closes.

## What it taught me

- **An overlay in a background tab can't confirm effects.** Browsers stop animating tabs you can't see, so the effect never reports that it played. Crowdcue then charges nothing (row 5), which is the promise, but a streamer needs the overlay in OBS or in a window that stays visible.
- **The pay page let a wallet try to open a channel with all but 1 CKB.** A CKB transaction must leave at least 61 CKB of change, so that open stalls. I caught it before tapping, reproduced it on the local chain, and fixed it the same evening: the page now keeps 62 CKB in the wallet. The opening steps also had blank names when a viewer brings their own CKB; fixed too.
- **Eleven quick pledges hit the hub's limit** on how many one wallet may have waiting at once. The later pledges were refused before anything was held.

## Screenshots from my phone

| | |
|---|---|
| ![The receipt and the channel](mainnet/phone-receipt.png) | ![A fired tap and a skipped message](mainnet/phone-taps.png) |
| ![The goal reached and charged](mainnet/phone-goal-charged.png) | ![Goals released, and the all-pay goal](mainnet/phone-goals-released.png) |
