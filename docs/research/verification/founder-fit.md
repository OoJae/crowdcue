# Crowdcue blueprint reworked for a founder who streams

Status labels: **verified** (checked against a primary source), **corrected** (partly wrong, right fact given), **refuted** (wrong in a way that breaks the design), **unverified**.

## 1. Pilot: the founder's own stream as streamer #0

**What runs where**

| Component | Host | Reason |
|---|---|---|
| H hub, relay, status page | VPS A (operator) | Same as the blueprint |
| W watchtower | VPS B, a different provider | Same as the blueprint |
| S0: fnn 0.10.1 plus cue agent | VPS C in the founder's personal name, on a provider or account other than H's, deployed with the same one-click template pilots will use | This dogfoods the template. If S0 shares H's box, "settles to the streamer's own node" is not actually shown. It also survives PC reboots: if S is offline while an effect TLC is held, H force-closes the effects channel about 5 h 20 m later (blueprint expiry table). |
| Streaming PC | OBS (goal bar, alerts and QR as browser sources), VTube Studio, Streamer.bot, multistream output | No Fiber keys and no fnn on this machine |

- **Stream-safe dashboard.** The founder shows their screen on stream, and may also do dev streams. S0's dashboard must mask RPC and Biscuit tokens and the pledge seed. If the seed behind P_i = HMAC(seed, goal‖i) appears on stream, anyone watching can derive every pledge preimage. H could then settle a failed goal, which is the attack the red team designed out.
- **Automate the operator jobs.** Accepting channels with limits, liquidity alerts and restarts must run without a person, with pager alerts to a phone. The operator is on camera during the most important pilot sessions.
- **IRL streams.** If IRL means mobile (phone or backpack), there is no streaming PC in the loop. Only the browser-source effects (alerts, goal bar, TTS) work there, wherever OBS composes the feed. Keeping S0 on a VPS is what lets this work.

**Streamer.bot becomes the local bridge for #0.**
- Its chat commands are "platform-agnostic, supporting Twitch, YouTube and Kick" (docs.streamer.bot/guide/commands). Kick events arrive as webhooks through the Streamer.bot Website Integration (v1.0.0).
- It has built-in VTube Studio (localhost:8001), T.I.T.S., Speaker.bot and OBS integrations, and a WebSocket server with a `DoAction` request. **Verified.**
- It is Windows-first; Linux and macOS are marked "Experimental". If the founder streams from a Mac, that is a risk.

**Why not drive VTube Studio straight from the hosted overlay:**
- OBS 33.0 (23 Oct 2026) moved its browser engine from CEF 127 to CEF 150.
- Chrome is extending Local Network Access restrictions to WebSockets: a Blink intent to ship was posted on 19 Feb 2026, and one vendor page says Chrome 147 enforces it.
- So a hosted https overlay opening `ws://localhost:8001` inside OBS 33 may be blocked, and a browser source cannot show a permission prompt. **Unverified.** Spike 10 must run on OBS 33.
- Fix: Streamer.bot keeps an outbound WSS connection to S0's agent and calls VTube Studio itself, so nothing on the PC listens to the internet. Streamer.bot has a "WebSocket Client" feature and a "Custom Client Message" trigger, but both docs pages are empty, so spike it.
- The browser source keeps only what needs no localhost access: goal bar, alerts, attribution and QR.

**How simulcasting changes the overlay**
- One OBS program output means the same overlay on all three platforms, whatever the multistream method. That meets Twitch's parity rule.
- Twitch Terms §11, as quoted by upstream.so (terms updated 12 Aug 2026), say:
  - "You must not show combined activity from other platforms on the Twitch stream, including merged chat";
  - streamers must not send Twitch viewers to a concurrent stream on another platform;
  - "The experience on Twitch must be at least as good."
- Twitch reportedly stopped enforcing the merged-chat rule in Feb 2026 (secondary source; the terms are unchanged). Upstream.so quotes the terms; I could not read them directly (the page is JS-rendered).
- Consequences:
  - attribution shows a Crowdcue name only, never a YouTube or Kick badge;
  - the `!cue` reply on Twitch never names the other platforms;
  - the goal bar counts Crowdcue pledges (a third-party site, like a tip jar), not "Twitch + YouTube + Kick".
- The blueprint's "simulcast rules unverified" is now **corrected / partly verified**.
- **Latency.** Viewers see an effect only after the platform's delay. YouTube says most viewers get under 5 s on ultra-low latency and under 10 s on low latency. Twitch and Kick figures are unverified, so measure them. The p50 ≤ 800 ms target is tap to overlay acknowledgement. Publish glass-to-glass delay per platform separately, and never say "sub-second on stream".

**`!cue` across three chats, with a claim code instead of OAuth or DMs (YouTube has no DMs)**
1. The overlay always shows a short URL and a QR code. At under 10 viewers spread over three chats, the QR is the main way in.
2. `!cue` on any platform: Streamer.bot replies on the same platform with the URL.
3. The pay page shows a 4-character code. The viewer types `!cue 7KQ2` in any chat. A Streamer.bot regex command captures platform, user ID and display name and POSTs them to S0's agent, which binds them to the passkey session.
4. Attribution shows linked names only. Unlinked payers appear as "a viewer", so nobody can type a regular's name into the pay page.
5. Twitch Shared Chat (co-streams) mirrors each message into every channel in the session. The bot must ignore mirrored messages, or every co-streamer's bot will reply (twitch4j docs; secondary).
6. The agent logs platform and user ID against each payment hash. That gives the per-platform split and the regulars check in section 2.

## 2. Small audience: reaching the targets honestly

**Raids are Twitch-only in practice:**
- Kick's raid button needs at least 5 viewers and allows 2 raids per 24 h (third-party guide).
- YouTube Live Redirect needs more than 1,000 subscribers and the target's opt-in list (2022 sources; unverified now).

**Supply.** The founder's channel might give 6-10 distinct pay-page openers over two sessions. That is an assumption: replace it with the real count of unique chatters over 30 days. The 60/40/25 targets therefore have to come mostly from other streamers:

| Source | Mechanism | Reported as |
|---|---|---|
| 5-6 pilot streamers | People the founder already raids or collabs with, or shares a VTuber artist or rigger with. Approach them in the Streamer.bot and VTube Studio Discords where the founder is a member: warm contact, not cold DMs. | External pilot rows; these count toward the targets |
| "Crowdcue night" | Pilots stream back to back on Twitch, each raiding the next. A viewer's channel with H pays any Crowdcue streamer, so raided viewers can tap at once. This is the one network effect visible at this scale. | Each passkey counted once |
| Co-streams | The founder guests on pilots' streams; each streamer runs their own effects and goals. No joint goals: Fiber cannot split one payment atomically between two receivers (brief: "hub orchestration; no atomic MPP"). | Each host's row |
| Nervos community stream on the founder's channel | Crypto-native viewers. This is also the only realistic way to reach the "15 paying viewers" on the capped mainnet CKB stream. | Separate row, not "regulars" |
| Dev streams (founder building live) | Testers | Separate row, never in user totals |

**Goal sizing.** At this audience size, "$10 in 3:00" with pledges of 25¢-$2 needs at least 5 pledgers all at the top tier. Instead, publish one rule before the pilot and use it on every stream: target ≈ 60% of the summed budgets of viewers connected when the goal opens, with a 2-3 minute window. A completion rate of 30-70% then cannot have been tuned after the fact.

**Presentation**
- One row per stream: platform mix, viewers present (from platform analytics), opened, tapped, funded with 3+ taps, returned unprompted, goals hit and missed.
- Flag the founder's row: "builder's own channel; operator and streamer are the same party, so the dual-signed goal log is not independent here." Show it as a subtotal, never merged in silently.
- Exclude taps and pledges by the founder, teammates and alt accounts. Keep sponsored taps out of retention, as the blueprint says.
- Write "x of y". No percentages when n is under 20.
- Regulars check: the blueprint has the streamer confirm who their regulars are, which is self-certification when the streamer is the founder. Use Twitch's Get Channel Followers `followed_at` instead (needs the `moderator:read:followers` scope) and show follows that predate the project's first commit. **Verified** for Twitch; YouTube and Kick equivalents unverified.
- Synthetic load test: its own panel, different colour and hatching, titled "50 headless nodes, synthetic, not users", on its own axis. Never added to real figures.

## 3. Demo video (3:45), set on the founder's stream

Record the OBS program output plus separate recordings of the pay page (phone or second PC), S0's dashboard and the three chats. Every real-stream shot shows the date, time and VOD link.

| Time | Shot |
|---|---|
| 0:00-0:15 | **Cold open, a real miss.** The founder's live VTuber stream: "Hat rain: $3.00 in 2:00" stops at $2.10 from 4 pledgers on two platforms. The model shrugs (hotkey). Two pay pages flip to "Released, not charged". The dashboard shows 4 released and 0 force-closes. |
| 0:15-0:35 | **Problem.** The founder, in model, gives two lines on running three platforms with three separate gift systems. Then a pilot streamer's clip in their own words, then the data card (Bits $1.40 → $0.80-1.00, $15 chargeback, payout floors, all-pay Piñatas). |
| 0:35-1:00 | **Onboarding.** A consenting regular's screen, or the founder's second device labelled as such: QR → passkey → a sponsored tap throws an item while "Setting up your wallet" counts down → $5 budget approved → `!cue 7KQ2` typed in YouTube chat → the name appears on the overlay. Advanced view: the funding transaction on the explorer. |
| 1:00-1:35 | **Effects over WAN.** Three chat panes. Taps from viewers linked on Twitch, YouTube and Kick land as throws and expressions on the model. Split screen: pay page "Fired" with hash, S0 shows "Paid", route viewer → hub → S0, 5% fee. Latency card: tap-to-overlay p50/p95 next to measured glass-to-glass per platform, with the synthetic histogram labelled. |
| 1:35-2:05 | **A real hit.** A later goal crosses its target, every pledge settles at once and "boss mode" post-processing fires. Caption: "On this stream, streamer and operator are the same person." Cut for 5 s to a pilot streamer's hit, with their signed outcome beside the hub's count: the independent version. |
| 2:05-2:45 | **Failure and recovery**, run on the founder's channel and announced to chat (drills shouldn't risk a pilot's show). A viewer hides their tab mid-goal, is cleanly disconnected, the goal resolves, they return and the release applies. The founder kills S0's agent live: buttons grey out for every viewer on every platform, the agent restarts and reconciles, with no duplicate fire. Then the hub restarts with a goal open and the reconciliation log scrolls. Force-closes: 0. |
| 2:45-3:15 | **Pilots.** Clips from 3 pilot streamers (VTuber, gaming, music) with one-line quotes. The per-stream x-of-y table with the founder's row flagged, and the refundable vs all-pay result. |
| 3:15-3:37 | **Proof.** Live-vs-mocked table, explorer links, the synthetic panel kept separate, repo and README. |
| 3:37-3:45 | **Team.** |

## 4. Effects library, in ship order

| # | Effect | Content types | Mechanism (evidence) | Why this position |
|---|---|---|---|---|
| 1 | Goal bar plus sound and visual alerts with attribution | All four | Browser source fed by S0's agent over WSS; no localhost | Works on OBS 33 whatever the local-network outcome; goals need it |
| 2 | VTube Studio hotkeys and expressions | VTuber | `HotkeyTriggerRequest`, `ExpressionActivationRequest` (VTS README lines 677, 793), through Streamer.bot | Smallest VTS surface; the response gives the "Fired" acknowledgement |
| 3 | Item throw plus hit reaction | VTuber | `ItemLoadRequest` with custom data items (each effect carries its own art), `ItemMoveRequest`, and `InjectParameterDataRequest` in "add" mode, which the README says suits "bonk/throwing type plugins" (line 1430). Or fire the streamer's existing T.I.T.S. or Karasubonk setup through Streamer.bot's T.I.T.S. integration. | The demo's hero shot, and many VTubers already own a throw setup |
| 4 | Goal rewards ("boss mode") | VTuber, then all | `PostProcessingUpdateRequest`, `ColorTintRequest`, an OBS filter and a sound | Makes a goal hit visible on video |
| 5 | OBS-level effects (shake, flip, zoom, colour) | Gaming, desk IRL, creative | Streamer.bot OBS actions | Works with any game, with no anti-cheat exposure |
| 6 | TTS, charged only if read | All | Hold invoice: settle when spoken, cancel if rejected or the streamer is away. Word filter plus approval, voiced by Speaker.bot or VTS P.O.G. Twitch: "As a streamer, you are responsible for the content on your stream," and it advises muting unmoderated TTS when you step away. | A new use of hold invoices (request-or-refund) |
| 7 | Song or challenge requests, charged only if played | Creative/music | One hold invoice per request; invoice expiry = queue cap (e.g. 90 min) | Play only owned or licensed tracks, or perform live. Twitch's Music Guidelines bar recordings you don't own outside the DJ Program; the live-cover exception is worded differently across versions (unverified). YouTube Content ID on the simulcast is also unverified. |
| 8 | Game hook | Gaming | One game the founder plays: a Streamer.bot keypress for single-player only, or a game with a mod or RCON API | Last: it is per-game work, carries anti-cheat risk, and Crowd Control already covers 330+ games |

Holds for items 6 and 7 are feasible. In release builds the minimum `final_expiry_delta` is 160 minutes: config.rs lines 39-55 give 1 epoch × 4 h × 2/3, and rpc/invoice.rs lines 242-253 enforce at least that and at most 14 days. **Verified.** Each held request takes a TLC on the H→S goals channel, so count requests against the 60-TLC cap shared with pledges.

## 5. Credibility, the validation section and the team

- **Validation.** The founder is a real user with a specific pain: simulcasting to three platforms with three separate gift systems. Use it, disclose that the founder is the builder, and pair it with at least two pilot quotes, because judges will discount testimony from the builder. Don't claim cross-platform as unique: Crowd Control already sells cross-platform effects. Claim the non-custodial edges.
- **Credibility.** A channel with under 10 viewers gives peer credibility with the 5-100 viewer beachhead, not reach. That is enough for warm pilot recruiting.
- **Team.** The founder fills "community lead and effect designer". The first hire becomes the Fiber/Rust reliability engineer, because:
  - the likely judges are Fiber engineers;
  - the expiry tests use a Rust cfg(test) harness;
  - upstream issue reports need that depth;
  - someone has to cover hub operations while the founder is live.

  Where to find one: commenters on #1791, #1615 and #1742, and the Infrastructure Hackathon winners.
- **Second hire.** The founder's own Live2D artist or rigger (VTubers usually commission one), for VTS items and overlay art, as a team member or on commission. A pilot VTuber who writes VTS plugins could be an optional fourth. Three people qualifies for Best Team.
- **Founder-fit paragraph.** The blueprint's line "the one gap is credibility with streamers" is now backwards. The gap is Fiber/Rust depth and on-call cover.

## 6. What the founder's situation makes wrong or unnecessary

1. **"Recruit the community lead first"** (§3b step 1, §3m item 1): **corrected.** The founder is that person.
2. **Switch triggers 1, 2 and 4 must count external streamers only.** S0 trivially satisfies trigger 2's premise ("a streamer runs an always-on node"), so including it would hide a real trigger.
3. **The "streamer confirms regulars" check is self-certification for #0.** Replace it with follow dates.
4. **Demo cold open** ("$10 in 3:00", 23 pledges): **refuted** for the founder's channel, since it can't reach that crowd. Replaced in section 3.
5. **"Zero-install overlay drives VTube Studio on localhost:8001"**: at risk on OBS 33 / CEF 150 (unverified). The Streamer.bot bridge moves from wow item 11 into core plumbing; the game hook itself stays last.
6. **"The VTube Studio README integrations table accepts pull requests"**: **corrected.** The README's PR table (line 84) is the developer "Available Examples" list. The user-facing plugin list is the wiki Plugins page, where you ask on Discord to be added.
7. **"Raids carry viewers across"**: **corrected.** Raids only reliably work on Twitch.
8. **Platform rules "unverified"**: Twitch is partly verified, and the overlay must carry no platform labels.
9. **The operator "accepts viewer channels manually"**: this must be automated, because the operator is live on camera.
10. **The fiber-js-in-an-OBS-dock spike** is unnecessary for #0. Keep it only as the trigger-2 fallback for pilots, and test it on CEF 150.
11. **Capped mainnet CKB stream** (wow item 12): run it on the founder's channel so no pilot carries real-money or platform risk. It contradicts roadmap phase 2's gate (30 days of mainnet stability plus counsel review), so pick one.
12. **Research brief: "final expiry must be 16 h-14 days"**: **corrected.** The minimum is 160 min. The blueprint's 3 h and 4 h values are valid.
13. **Heard fallback**: it gets cheaper. Hold-until-played requests ship inside Crowdcue (section 4, items 6-7), and the founder's music streams can dogfood them.
14. **Letters of intent and "would use again" counts**: the founder's own don't count.
15. **Desktop-first**: the device split of the YouTube and Kick audiences is unknown. Read it from the founder's own platform analytics before fixing the phone scope.

**Sources**
- Fiber v0.10.1: `crates/fiber-lib/src/fiber/config.rs`, `crates/fiber-lib/src/rpc/invoice.rs`, `crates/fiber-types/src/invoice.rs`, rpc README (`settle_invoice` and `cancel_invoice`, lines 745-771)
- [VTube Studio README](https://github.com/DenchiSoft/VTubeStudio), [VTS Plugins wiki](https://github.com/DenchiSoft/VTubeStudio/wiki/Plugins)
- [Streamer.bot commands](https://docs.streamer.bot/guide/commands), [Kick](https://docs.streamer.bot/guide/platforms/kick), [installation](https://docs.streamer.bot/get-started/installation), [WebSocket requests](https://docs.streamer.bot/api/servers/websocket/requests)
- [upstream.so on Twitch Terms §11](https://upstream.so/blog/twitch-allows-unified-chat-simulcasting-rules/), [Restream](https://restream.io/blog/twitch-multistreaming-rules-explained/)
- [OBS 33.0 release notes](https://obsproject.com/blog/obs-studio-33-0-release-notes), [Chrome Local Network Access](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access), [Blink intent to ship (WebSockets)](https://groups.google.com/a/chromium.org/g/Blink-dev/c/O6GMKt44Ups)
- [YouTube latency](https://support.google.com/youtube/answer/7444635), [Twitch Get Channel Followers](https://dev.twitch.tv/docs/api/reference/channels#get-channel-followers), [twitch4j Shared Chat](https://twitch4j.github.io/chat/shared-chat)
- [Twitch Music Guidelines](https://legal.twitch.com/legal/music/), [Twitch CG FAQ update (2018)](https://blog.twitch.tv/en/2018/03/02/community-guidelines-faq-update-a322c82b8038)
- [Kick raids (third-party guide)](https://stream-rise.com/blog/how-to-raid-on-kick), [YouTube Live Redirect](https://www.searchenginejournal.com/youtube-live-streamers-can-redirect-viewers-to-other-channels/448626/)