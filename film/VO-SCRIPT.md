# Crowdcue: the demo film's voiceover

Film: "The cue call". Built like a stage manager calling a show. Each scene is a cue, and the light follows the money:
- violet while a payment is held;
- lime when the effect fires and it's paid;
- amber when it's released.

Running time about 2:50. 368 words, 21 lines.

## How to record it in Clipchamp

1. **Voice.** Text to speech: pick a calm, warm voice, not an announcer one. Try two or three, keep one, and use it for every line. Speed 1.0, or 0.95 if it sounds rushed; pitch medium.
2. **One clip per line.** Make one text-to-speech clip for each numbered line below and lay them on the timeline in order.
   - Leave about **0.6 s** of silence between lines.
   - Leave **1.2 s** at each ‖ mark (the act breaks).
   - The gaps let me find every line, and give the pictures room to breathe.
3. **Voice only.** No music, no effects; the music bed goes in under the voice afterwards.
4. **Export.** Export audio only if Clipchamp offers it (MP3 is fine); otherwise export a 1080p MP4 and I'll take the sound from it.
5. **Pronunciation.** Listen for these:
   - "Crowdcue" should sound like *crowd-cue*;
   - "CKB" is three letters;
   - "Fiber" rhymes with *fibre*.

   If the voice stumbles, re-spell it in that clip only, e.g. "Crowd-cue" or "C K B".

## The script

The on-screen column says what the picture does while each line plays. The voice never reads the on-screen words aloud.

| # | Say | On screen |
|---|---|---|
| 01 | This tap never reached the stream. So it cost nothing. | Black; one violet cue light. A phone: a thumb taps Spin. The card holds violet… nothing happens on stage; it turns amber, "Didn't fire". |
| 02 | This one did. Only then did the money move. ‖ | The same thumb taps Wave. Cue, the stage's avatar, waves. The card snaps lime. |
| 03 | Tipping a streamer runs on trust. You pay first, and hope. | Type alone on black: "Paid before it happens." |
| 04 | Bits take a cut and stay on one platform. Tips get charged back. A goal that falls short keeps the money anyway. ‖ | One line of type rewrites itself three times, on the beat of each sentence. |
| 05 | Crowdcue makes each tap a hold invoice on Fiber Network, locked at every hop between the viewer and the streamer's own node. | The site's 3D cue key presses down. Violet. A token travels viewer → hub → streamer; a lock closes at each hop. |
| 06 | It settles only once the stream's overlay confirms the effect played. If it doesn't, the hold lets go, and the money never moved. ‖ | A burst on stream, everything flips lime, the locks open. Then a replay in amber: the locks open with nothing paid. |
| 07 | This is our stage, a stand-in streamer that's always live on CKB testnet. Scan the code to join. | The live stage, its QR code: "Scan to fire effects". Push in on the code; it becomes the phone. |
| 08 | Your first tap makes a passkey, and the passkey is the wallet. No sign-up, no seed phrase. First taps are on the house. | The pay page; a passkey sheet; the first free tap fires on stage. |
| 09 | Now we break it on purpose. The overlay never confirms, so the hold is released. Not charged, nothing stuck. | The stage's "make the next effect fail" button is pressed. Phone: tap, violet, then amber, "Not charged". |
| 10 | Meanwhile, the operator's treasury opens a Fiber channel on chain. Only the viewer's passkey can spend from it. | The wallet's set-up steps tick through (two minutes, compressed). The funding transaction on the CKB explorer. |
| 11 | A paid tap is the streamer's price plus five percent for the hub, and every one gets a receipt. ‖ | A paid tap: the hat lands on Cue. The receipt and the price breakdown, enlarged. |
| 12 | Crowd goals run on the same holds. Pledges wait while the bar fills. | The overlay's goal bar, "Boss mode for everyone"; test bots and the phone pledge; the bar fills violet. |
| 13 | Reach it, and the effect fires before anyone is charged. Miss it, and every pledge is released. | Reached: Boss mode turns the stage red; the pledges go lime. Then a missed goal: pledges go amber. |
| 14 | The streamer's node signs the result, the hub signs its count, and anyone can check both, no wallet needed. | The goal's public proof page; its checks turn green one by one. |
| 15 | When you're done, withdraw. The channel closes, and what's left comes back to your address. ‖ | Withdraw on the phone; the closing transaction on the explorer. |
| 16 | Streamers deploy their own node from a template, then run the show from the studio. | The Railway template; then the studio opens. |
| 17 | Prices, approvals, goals, the OBS overlay and a chat bot for Twitch, YouTube and Kick. Every payment settles to their own node. ‖ | The studio's panels, one per phrase: effects and prices, a message to approve, goals, the OBS dock, the chat bot. |
| 18 | It also runs on real money. On December seventeenth, a phone paid our own node in mainnet CKB, goals and all. | The real phone screenshots from 17 Dec; the mainnet goal's proof page. |
| 19 | The hub's status page is public: every channel, every close, and the watchtower that guards them. | The live status page: channels, zero force-closes, the watchtower up. |
| 20 | Across fifty nodes on three continents, the median tap reached the screen in two-thirds of a second. None was charged without firing. | Numbers in mono: "666 ms median · 1,129 taps", "16,257 load-test taps", "1,056 tests". |
| 21 | Crowdcue. Pay for the moment, not the promise. Come tap something on the stage. | The mark lands, its core lights lime. The wordmark and crowdcue.up.railway.app. |

## Facts behind the lines

- **02, 06, 09, 13:** a tap is a hold invoice, settled only after the overlay confirms. Unconfirmed holds are released, and the money stays in the viewer's channel (README).
- **07:** the stage is a stand-in streamer on CKB testnet with real testnet payments, as the README says. The film captions it as a stand-in.
- **11:** the streamer gets the whole price; the hub adds 5% on top.
- **18:** docs/m8/mainnet-proof.md. On 17 Dec the founder's phone paid the founder's own node real CKB. Goal gmxs1c1sj was reached and charged; another missed goal was released. No outside viewers took part.
- **20:** docs/benchmarks.md:
  - 50 viewer nodes in California, Amsterdam and Singapore;
  - median 666 ms on the 1,129-tap run;
  - every tap ended either fired and charged once, or not charged;
  - 16,257 load-test taps across eight runs;
  - 1,056 unit tests.
