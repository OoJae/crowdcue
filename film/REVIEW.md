# REVIEW: Crowdcue, "The cue call" (voiced cut)

146.7 s, 1920×1080, 30 fps. Twelve scenes, timed to the founder's Clipchamp voice (`assets/audio/vo.m4a`, 127.3 s).

## Creative calls

- **Storyline A, "The cue call", built as planned.** It opens cold on a tap that never fired and cost nothing, then a tap that fired and was paid. The rest of the film is proof.
  - The light follows the money: violet = held, lime = fired and paid, amber = released. Lime is the only accent colour.
- **Storylines not built:**
  - B, "One coin": strong on the mechanism, thin on the streamer's side.
  - C, "A streamer's night": needs a real live stream that doesn't exist yet.
- **Voice handling.** Each of the 21 lines is its own audio clip cut from the one file, so every beat can sit on its words.
  - Lines 6, 13 and 20 are split at their sentence break, so the picture gets room to breathe between sentences.
- **Sound effects stay restrained** (17 in total, from the bundled set):
  - a soft click on each tap;
  - a pop on each fired effect;
  - nothing on a released one: silence is the "not charged";
  - one bass hit on Boss mode;
  - a riser and a chime into the end card.
- **No music in the render.** The founder adds a stock music bed in Clipchamp, at about 12–15% volume, under the voice.
- **Real screens throughout:** the live testnet hub, the stage, the CKB explorer and the Railway template, all captured on the hosted URLs on 18 Dec. The studio stills come from the local studio test run. Mainnet frames come from the founder's phone recording of 17 Dec.
  - Nothing is mocked except the 3D key, which is the site's own 3D scene.

## What was measured

- `npx hyperframes check`: ok, 0 errors.
  - Runtime, layout, motion, contrast, craft and audio checks are all clean, except the one flaky warning listed below.
- **Sync, against estimated word times.**
  - Word times are spread proportionally inside each spoken segment that `tools/vo-align.py` found with silence detection. Clipchamp leaves about 0.5 s of silence after each sentence, so segment boundaries are accurate to roughly ±0.05 s, and words inside a segment to roughly ±0.15 s.
  - I checked every beat frame against its word: 49 sync frames, plus the review sheets for beats, cuts and phone width.
  - No Whisper transcript was made, because it needs a model download.
- **Sound was measured, not heard.**
  - Each sound effect sits on its frame.
  - The riser is trimmed to the loud part of its file (it was silent where it first sat).
  - Nobody has listened to the mix. Play it once in the HyperFrames desktop app with headphones before rendering.

## Fixed in this pass

- t=8.1–10.3 s · problem scene · the frame was black under "Tipping a streamer runs on trust." → added the mono cue label "Tipping runs on trust", written word by word. "Paid before it happens." still lands on "You pay first".
- t=128.4–130.5 s · proof scene · the label sat alone under "Across fifty nodes on three continents" → it now writes on its words: "50 viewer nodes" on "fifty", then the three cities on "three continents".
- t=74.0, 93.0 s · goals and withdraw · a tap ring showed before the tap → the ripple clips in goals, withdraw and channel now start on their taps.
- Earlier passes:
  - the price-equation labels collided;
  - explorer text was too small;
  - the withdraw label covered the hash;
  - the studio tour landed mid-move on each word, now hard cuts;
  - the next line in the problem scene peeked into frame;
  - the key was stranded at the frame's edge in the idea opener;
  - "Open, on chain." was on screen too briefly to read.

## Weakest shot

The proof scene's status-page tower (t≈122–128 s).
- It's a long real page, panned in three moves. At phone width the small stats are only readable in the punch-ins.
- With more time I'd crop to the three numbers the voice names (channels, closes, watchtower) and cut between them, instead of panning the whole page.

## Warnings kept on purpose

- `nested_media_start_basis_ambiguous` (15): media times inside each scene are local to the scene, as intended. Every clip was checked on its frame.
- `timeline_track_too_dense` (8): the scenes that carry phone, stage and explorer cuts hold 5–15 timed clips. Splitting them would scatter one shot across files.
- `duplicate_media_discovery_risk` (2): the strip-reveal technique. Proof and chat show one image through several cropped strips, so the same image appears more than once.
- Layout info notes (`container_overflow`, `escaped_container`, `panel_out_of_canvas`): the same strip crops, plus camera wrappers that scale past the frame on purpose.
- `first_frame_empty` (appeared on one run of the check, not the one before): frame 0 snapshots as the full phone effect grid, so it was a video-decode race inside the check. The thumbnail is fine.
