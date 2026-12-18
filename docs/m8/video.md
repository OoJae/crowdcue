# Demo video: a shot list you can record today (about 3 minutes)

**The narrated film is up:** https://youtu.be/DcVB0SRkyQk (2 min 27 s), built in HyperFrames from captures of the hosted URLs; its project is in `film/`. **A silent cut is also up:** https://crowdcue-stage.up.railway.app/demo (70 s, captions). The stage serves `tools/stage/public/demo.mp4` when the file is there at build time; it is kept out of git. It was made with two scripts:
- `pnpm --filter @crowdcue/e2e record-demo` runs a fresh phone browser through the hosted stage and records both screens;
- `pnpm --filter @crowdcue/e2e exec tsx src/cut-demo.ts <footage dir> <out.mp4>` cuts them side by side with captions. An `edits.json` in the footage folder trims a take.

The treasury funds 5 new wallets per network address a day, so a sixth take from the same network waits until 00:00 UTC. The narrated version below is still worth recording: it can show the studio, the status page and a real voice.

The build plan's video (§9) needs pilot streams and a real VTuber stream, and neither exists yet. This version uses only what runs now: the hosted stage on testnet, the studio, the status page, and recorded runs. Say what is a stand-in when it is on screen; live-vs-mocked honesty is judged.

**Before recording**
- **Two screens:** a phone for the viewer, and the desktop for the stage and the studio. A fresh browser profile on the phone, so the passkey and free taps are new.
- **Recording:** QuickTime (File › New Screen Recording) for the desktop, the phone's own screen recorder for the phone.
- **The goal:** check the stage's goal is open. A new one opens 3 minutes after the last one ended.
- **Funding:** test CKB comes from the faucet if you want a second funded wallet.

| Time | On screen | Say (in your own words) |
|---|---|---|
| 0:00–0:15 | The stage, its goal bar running out short. Your phone's pledge flips to "Released, not charged". | "This goal missed. Everyone who pledged gets it back, because the money never left their own channel." |
| 0:15–0:35 | You, on camera or over the studio. | Why: you stream on three platforms. Bits are Twitch-only and take a cut. Tips can be charged back. All-pay goals keep the money when they miss. |
| 0:35–1:05 | Phone: scan the stage's QR code, make a passkey, and tap Wave. The avatar waves on the desktop. | "No sign-up and no seed phrase: the passkey is the wallet. The first taps are free, and the hub pays for them only if they fire." |
| 1:05–1:30 | Desktop: press the stage's "make the next effect fail" button. Phone: tap. It reads "Didn't fire, not charged". | "Each tap is a hold invoice from the streamer's own Fiber node. It's settled only when the overlay confirms the effect ran. VTube Studio said no, so the payment was cancelled." Say that the stage's VTube Studio is a stand-in that speaks its real API. |
| 1:30–1:55 | Phone: the funded wallet, a paid tap, its receipt and details: the channel, the transaction that opened it in the explorer, Spent · Held · Left. | "The treasury opened this channel to the hub; only my passkey controls it. A tap is on screen in under a second." |
| 1:55–2:20 | Phone and stage: pledge to the goal so it is reached. Boss mode fires, the pledges are charged, and the page checks the signed record. | "Reached: the effect fires, then everyone is charged. The streamer's node signs the record, the hub signs its own count, and every page checks both." |
| 2:20–2:40 | The studio: effects and prices, Fire test, and the End stream and Cash out buttons. Don't press them on the demo node: that stops the stage. | "Streamers deploy their own node from a template. The money settles to it, with no cash-out minimum." |
| 2:40–3:00 | The status page; the drills' summary in [m4/](../m4/); the load chart in [benchmarks](../benchmarks.md). | "Seven failures caused on purpose: nothing charged that didn't fire, nothing stuck. Fifty nodes in three regions, 1,129 taps: on screen in 666 ms at the median." |
| 3:00–3:10 | The [live-vs-mocked](../live-vs-mocked.md) table, then the repo. | "Testnet, test money, stand-ins named. No pilot yet; the report that will count it is built." |

**Keep it honest**
- **Captions:** caption the stage as "stand-in streamer". Caption any recorded run with its date.
- **Show, don't claim:** don't show a real stream or pilot numbers that don't exist.
- **Wording:** never say bet, odds, win, payout, pot or jackpot.
