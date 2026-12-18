# SPEC: Crowdcue, "The cue call"

GOAL: a Fiber hackathon judge finishes believing one thing: on Crowdcue a viewer pays only for what happens on stream, and they saw it happen with real payments. Then they open the stage.

OUTPUT: HyperFrames, 1920 x 1080, 30 fps, MP4.

TIME: the voiceover is the clock. About 172 s x 30 = about 5,160 frames (final length = the recorded VO plus a 2 s tail). Each line starts on its first word; text lands on the word that says it.

## LOOK: the stage between cues

A film shot in the dark, lit by cue lights. The light belongs to the money, never to decoration.

- **Ground:** blackout #0B0A10, flat. No gradients except the state wash.
- **State wash:** one soft radial wash, ellipse 70% x 60% of the frame, centred on the shot's hero, at 16% opacity. It comes in three pre-coloured layers that cross-fade by opacity, never hue-tweened:
  - standby #9B8CFF, while held;
  - go #C6FF3A, fired and paid;
  - release #FFB648, not fired, not charged.

  It changes only when the real UI on screen changes state. With no state in play the wash is off.
- **Ink:** spot #F3F1FA for words to read; haze #A39DB8 for quiet lines.
- **Accent:** go lime. It may appear on three things only: a fired / charged moment, the mark's lit core, and the single word of a title that names the payoff. Violet and amber appear only as payment state.
- **Type:**
  - display Fraunces, SOFT 100, wght 780; titles 88 px (8.1% of the height), tracking -0.02em, line-height 0.95, max 6 words a line;
  - quiet lines Instrument Sans 500, 34 px;
  - cue labels Martian Mono 500, 22 px, uppercase, +0.1em, only where the brand uses them (the LX cue numbers of the 3D scene's five beats);
  - numbers Fraunces 780 at 220 px.
- **Medium: product UI on real devices.**
  - **Phone:**
    - a 3x capture of the live pay page inside a built device: body 470 x 968 px, radius 78 px, titanium #1A1820 with a 1.5 px top-left highlight rgba(255,255,255,.22);
    - screen inset 14 px, radius 64 px; dynamic island 126 x 36 px, #000;
    - contact shadow 0 40px 80px rgba(0,0,0,.55).
  - **Stage:** a 2x capture of the live stage page, full-bleed or in a 1600 px browser card (radius 22 px, 1 px #2A2639 rim, no fake chrome).
  - **Cursor:** a 46 px white arrow with a 2 px #0B0A10 outline. A click is scale 1 → 0.86 → 1 over 8 frames. No click rings.
- **Light and depth:** shadows only under devices and cards (above). No glow, no bloom, no vignette, no grain on footage.

## OBJECTS

| Object | How it's made |
|---|---|
| The phone | The device above, holding the live pay page (testnet, 18 Dec 12:20 UTC). |
| The stage | The live stage page: Cue the avatar, the QR card, the goal bar, the "Refuse the next hotkey" card. |
| The cue key | The site's own three.js key: a lacquered keycap carrying the lit mark, captured frame by frame. |
| The proof pages | The goal record pages (testnet and mainnet): checks with green ticks. |
| The studio | The streamer's dashboard, 2x captures. |
| The mark | packages/brand mark.svg and lockup.svg; the core lights lime last. |

## MOTION

- **Eases:**
  - arrivals expo.out (0.6–0.9 s);
  - camera and colour floods power2.inOut (0.5–1.2 s);
  - exits power3.in at 50% of the entrance;
  - zoom-throughs power3.in 0.35 s.
- **Springs:** none on UI. The mark's landing at damping 0.8 (back.out(1.2)).
- **Stagger:** words 0.08 s, list items 0.06 s.
- **Titles:**
  - entrances vary per scene: per-word blur 6 px → 0; the line blurring in 8 → 0; per word grey → ink; one word rolling;
  - landed titles are still;
  - each holds at least 0.5 s + 0.3 s a word.
- **Camera:** punch-ins on a wrapper (scale and x/y), 0.7 s power2.inOut, at most 2.4x on 2x/3x footage. One hero move per shot.
- **Transitions:** five kinds, each with a cause:
  1. object becomes the world: the stage's QR grows into the phone (07 → 08);
  2. colour flood: the state wash, only on a real state change;
  3. zoom through a button: "Deploy Now" → the studio (16);
  4. carry across: a receipt shrinks from the phone onto the numbers (11 → 12);
  5. dip cut: the act breaks marked ‖.

  At most a third of the seams are hard cuts.

## SHOTS (times are VO line starts, re-timed to the recorded audio)

| # | Line | Hero move | What the viewer reads | Hand-off |
|---|---|---|---|---|
| 01 | "never reached the stream" | Macro push on the phone's Spin card, 1.0 → 1.08 | the card holds; amber "Free tap kept"; amber wash floods | hard cut on "This one" |
| 02 | "This one did" | The stage: the hat lands on Cue (paid tap); cut back to the phone's card going lime | lime wash floods on "money move" | dip cut |
| 03 | "runs on trust" | A title, per-word blur-in, left on the 12-col grid at x=160 | "Paid before it happens." | blur swap |
| 04 | "Bits… Tips… A goal…" | The last line's object rolls three times, like a slot | "Bits take a cut." / "Tips bounce back." / "Missed goals: kept." | dip cut |
| 05 | "hold invoice on Fiber" | The 3D key presses, violet; the token travels three hops | label "LX 01 · STANDBY" → "LX 02 · STANDBY"; title "Held, hop by hop." | continuous |
| 06 | "settles only once" | Burst, GO lime; then the amber ending | "Fired → paid." lime word; "Not fired → released." amber word | dip cut |
| 07 | "This is our stage" | The live stage, push toward the QR, 1.0 → 1.35 | stand-in caption: "Stand-in streamer · CKB testnet" | the QR grows into the phone |
| 08 | "first tap makes a passkey" | The phone lands right; Wave tapped; the stage's Cue waves (left) | chip "Passkey = wallet"; FREE badges | colour flood lime |
| 09 | "break it on purpose" | The cursor clicks "Refuse the next hotkey"; the phone taps Spin | violet → amber; "Not charged" | hard cut |
| 10 | "treasury opens a Fiber channel" | Phone set-up steps; a mono clock counts 0:00 → 1:36 (real); the explorer's transaction | "Funded on chain · 1:36" | push into the tx hash |
| 11 | "price plus five percent" | Paid tap: confetti; the receipt enlarges 1 → 2x | "0.15 + 5% = 0.1575 CKB" | carry across |
| 12 | "Crowd goals" | The stage's goal bar fills (bots + phone) | "Boss mode for everyone"; violet wash | continuous |
| 13 | "Reach it… Miss it" | Boss mode turns the stage red; the lime wash; then the missed goal, amber | "Charged" / "Released" | hard cut |
| 14 | "signs the result" | The proof page; its five ticks land one by one | "This record holds up" | dip cut |
| 15 | "withdraw" | Phone: Withdraw → closed; the close transaction | "Back to your address" | dip cut |
| 16 | "deploy their own node" | Railway template; the cursor clicks Deploy Now; zoom through | "One template. Your node." | zoom-through |
| 17 | "Prices, approvals…" | The studio's panels, one per phrase, punch-ins | each panel's own heading | dip cut |
| 18 | "real money" | The real iPhone screenshots from 17 Dec in the phone; then the mainnet proof page | "CKB mainnet · 17 Dec 2026" | blur swap |
| 19 | "status page is public" | A slow pan across the live status page | "Force-closes 0"; "Watchtower Up" | blur swap |
| 20 | "two-thirds of a second" | Numbers, one at a time, count-ups of 1.4 s then still | "666 ms median", "1,129 taps over the internet", "16,257 load-test taps", "1,056 tests" | dip to black |
| 21 | "Pay for the moment" | The mark lands at frame centre, 420 px; its core lights lime on "moment" | wordmark; crowdcue.up.railway.app; "Built on Fiber Network" | end |

## SOUND

- **Voice:** the founder's Clipchamp voiceover, the clock.
- **Effects:** bundled library only, each on a cause, 3–6 dB under the voice:
  - click on each cursor click;
  - soft whoosh on the zoom-through and the QR → phone move (two takes, rotated);
  - one pop when the 3D key's GO lands;
  - one riser into the end card's mark.
- **Music:** none in the render. The founder lays a Clipchamp stock bed under the final MP4 at about 12–15%, so the licence stays with the editor.

## BANNED

- A small element floating in a dark void; a hero under 40% of the frame.
- Glow, bloom, neon, lens flares, particles as decoration.
- Purple or blue gradients (the wash is a state, one colour at a time, 16%).
- Glass cards.
- Everything centred (titles sit left on the grid; only the end card is centred).
- Everything fading and sliding up.
- Titles that drift after landing.
- Corner labels and HUD readouts.
- Three cards in a row, KPI grids, a title over a dimmed screenshot.
- The logo docked in a corner.
- Click rings, bouncing UI, breathing loops.
- A faked passkey sheet.
- Any UI that isn't Crowdcue's own or a real page.
- The words bet, odds, win, payout, pot, jackpot; "unlock", "seamless", "in seconds".

## QA frames

- 01: the amber card is legible at phone width.
- 05/06: the key is at least 40% of the frame height; violet, lime and amber all readable.
- 08: the phone and stage are both legible; the FREE badge reads.
- 10: the funding tx hash is readable.
- 11: the price breakdown is readable.
- 13: the red Boss mode, then the amber "Missed".
- 14: the ticks are legible.
- 20: each number holds still at least 1.5 s.
- 21: the URL is legible; the mark lands in the last 5–10%.
