# Crowdcue: win the Fiber Network Product Hackathon (research → 5 ideas → champion → build plan)

## Context

**Goal:** win 1st place in *Show Me the Use Case: Fiber Network Product Hackathon*.
- Run by Nervos Community Catalyst on CKBoost.
- Prize pool $20k; 1st place gets $6,500.
- Judged on 9 unweighted criteria.
- Only user-facing, new projects are eligible.
- Deliverables: a hosted UI, a demo video, a live-vs-mocked disclosure, and code made available privately to judges.

**Founder:**
- Solo, open to recruiting 1–3 people. A team qualifies for the Best Team prize and for post-hackathon support.
- Builds with Claude Code, and has asked us to ignore the deadline and not scope anything down.
- Online-only reach.
- **Streams themselves:**
  - simulcasts on Twitch, YouTube and Kick;
  - content spans VTuber, gaming, IRL and creative/music;
  - under 10 concurrent viewers;
  - **streams from macOS**;
  - tools: "use the best", so VTube Studio (it runs on macOS and has the richest plugin API; VNyan and Warudo are Windows-only).

**Workspace:** `.` holds no code.
- A research subagent mistakenly created `.playwright-mcp/` there, containing browser logs only.
- Delete it as step 0.

**Method:** three multi-agent workflows.
1. Research: a 9-agent sweep plus gap-fill.
2. Ideation and judging:
   - about 25 ideas from 5 lenses, cut to 8 finalists, each with a dossier;
   - a 6-judge panel scoring every finalist;
   - a technical and a market red team on the top 3;
   - a final decision.
3. Verification:
   - 81 load-bearing claims checked against the Fiber v0.10.1 source, browser/OBS behaviour, platform policies and the competition;
   - a founder-fit rework;
   - a synthesis pass.

**Source artefacts** live in `/private/tmp/claude-501/s/758322455923/scratchpad/`, which is ephemeral, so step 0 copies them into the repo. Each file and its contents:

| File | Contents |
|---|---|
| `decision.md` | The panel decision and original blueprint |
| `synthesis.md` | Verified corrections, exact parameters and spikes. **Overrides `decision.md` where they differ.** |
| `founder-fit.md` | The founder-fit rework |
| `v-*.md` | Per-claim evidence |

The research brief is in `/private/tmp/claude-501/-Users-oluwademilade-Desktop-Nervos/41570482-13ab-41ce-b5b8-c640791b37b7/tasks/wiyvv92l7.output`.

## What the research established

**Fiber reality: testnet is the stage.**
- **Stack:** stable fnn v0.10.1 and `@nervosnetwork/fiber-js` 0.10.1, a browser WASM node.
- **Mainnet:**
  - 29 channels and about $38 of liquidity;
  - CKB only, with no stablecoin route;
  - so dollar UX on testnet means a self-minted test xUDT, declared as mocked.
- **Primitives:**
  - one-way channels, which must be private;
  - external funding, where a wallet signs the funding transaction (these channels cannot be one-way);
  - hold invoices: settle, or cancel;
  - keysend and multi-part payments;
  - `dry_run`;
  - the preimage as a receipt.
  - About 290 ms median payment through a hub.
- **Hard limits (verified in the source):**
  - **Crediting:** a receiver can credit an action only through one invoice it issued for that action.
  - **No push events:** browser nodes have no events at all. Native nodes have an undocumented `subscribe_store_changes`.
  - **Final expiry:** 160 min to 14 days. The "16 h" figure in the docs is stale.
  - **TLC cap:** 125 in-flight TLCs per channel.
  - **Reserves:** 100 CKB per side for a CKB channel, 181 CKB for a UDT channel with 32-byte args.
  - **Peer admission:**
    - default limit of about 200 messages/s per peer;
    - every violation disconnects the peer;
    - 36 payments/s is an empirical plateau measured on 0.9.0.
  - **Private channels:** `update_channel` cannot change their fees.
  - **Browser node:**
    - has no watchtower;
    - its channel secrets are random at each start, so if IndexedDB is lost, the channel is lost;
    - a 14–30 s disconnect can force-close a channel (#1791).
- **The v0.11 Hosted LSP** is a release candidate only. Keep it off the critical path.

**Crowding.**
- About 20 public hackathon repos, and 40–70 submissions expected.
- **Saturated:** per-second sessions (LessonFare is strong), 402/AI metering, remittance/POS, cash desks, pay-to-unlock, escrow and games.
- **Live-stream audience interaction has no visible Fiber entry.**
- Off-Fiber, the space is occupied:
  - Crowd Control, which has refundable coin pools;
  - Twitch Custom Power-ups;
  - LNbits StreamerCopilot, Zap Alerts and zap.stream (NIP-75), all on Lightning.

**Judges.**
- Likely Fiber core and DevRel engineers.
- Past panels tallied each judge's first pick.
- **Rewarded:**
  - a closed loop anyone can verify;
  - benchmarks;
  - tested failure states;
  - live-vs-mocked honesty;
  - a UI that hides channels.
- **Penalised:**
  - unedited AI text;
  - "the seventh payment entry point";
  - custodial ledgers;
  - overlap with a more complete entry.

**Micropayment lessons.**
- Approve a budget once, then meter.
- Show dollars.
- Per-action pricing must *be* the experience.
- Count retention.
- Ride existing surfaces such as overlays and chats.

**Regulation.**
- **Hard blockers:**
  - promising mainnet stable value;
  - Indonesian crypto checkout;
  - unlicensed service to Nigerians;
  - wagering.
- **Our posture:** testnet by default, non-custodial in normal operation, and switches per market.

## The 5 ideas (panel-scored)

**How the composite is calculated:** 0.4 × official average × 10, plus 0.25 × P(1st), plus 0.2 × first-pick share, plus 0.15 × wow × 10.

| # | Idea | Composite | Official avg | First picks | P(1st): panel / red team | Wow |
|---|---|---|---|---|---|---|
| 1 | **Crowdcue**: pay-per-effect stream overlays with refundable crowd goals | **71.3** | **7.9** | **6 of 6** | 25.7% / 22% tech, 14% market | 8.8 |
| 2 | Kibblecast: rescue-cam feeding, paid only when the food drops | 44.4 | 7.0 | 0 | 11.3% / **killed** by the market red team | 9.0 |
| 3 | Gavel: auctions where each bid is held money | 42.0 | 7.0 | 0 | 8.7% / 12%, 9% | 7.9 |
| 4 | Heard: music submissions paid only when reviewed | 40.5 | 7.1 | 0 | 8.5% / not red-teamed | 6.7 |
| 5 | Slop Bond: refundable bonds for open-source security inboxes | 39.8 | 6.8 | 0 | 8.7% / not red-teamed | 7.0 |

The judges called Matchpot (37.9) and Tally (37.6) features of Crowdcue. PlayProof scored 33.8.

1. **Crowdcue: the champion.**
   - **Scores:** Fiber relevance 9.1, technical soundness 8.3 and wow 8.8 lead the field.
   - **Weakness:** market viability is 6.1, because testnet can't prove willingness to pay and Crowd Control already exists.
2. **Kibblecast.**
   - **For:** the most memorable demo.
   - **Why the market red team killed it:**
     - paid feeding is mostly free or ad-funded;
     - Purrrr already sells a $438 feeder into the US and EU;
     - Lightning Cats and Pollofeed were there first;
     - it needs hardware and animals.
3. **Gavel.**
   - **For:** the most CKB-native, since it delivers a DOB atomically under the winning hash.
   - **Against:**
     - BidLock is a visible entry with the same mechanic;
     - its YCH venue bans NFTs;
     - auctions there have a median of 2 bids;
     - the technical red team found three breaks.
4. **Heard.**
   - **For:** the cleanest trust design.
   - **Against:**
     - the "reviewed" trigger is attested by the operator;
     - the market is about $16–35M a year;
     - pay-to-play stigma.
5. **Slop Bond.**
   - **For:** the most acute verified pain: 85,520 GitHub private vulnerability reports in Jan–Aug 2026.
   - **Against:** maintainers call fees hostile, and testnet can't show deterrence.

## Champion: Crowdcue

**Why it wins.**
- **Judges:** the only idea any judge named first, with a 27-point composite lead. Both red-team lenses returned "survives with changes".
- **Fiber fit:**
  - it is high-frequency, many-to-one and conditional all at once, which answers "when and why Fiber";
  - it has no visible Fiber entry.
- **Founder fit:**
  - the founder is streamer #0, the demo set and the effect designer;
  - all recruiting happens online: VTube Studio HQ 33k, Streamer.bot 32k, Crowd Control 74k, r/vtubers.

**Fallback: Heard.**
- It reuses the hub, passkey wallet, hold engine and overlay.
- It gets its own red-team pass before any switch.

**Switch triggers, counting external streamers only (any one):**
1. Fewer than 3 of 40 contacted streamers agree to a pilot.
2. No external pilot can run an always-on node, and the zero-install fallback fails.
3. A more complete public Fiber stream-effects entry appears.
4. After two sessions with at least 6 external streamers, fewer than 15% of session-1 tappers return unprompted, and streamers prefer all-pay goals.

## What verification changed (the blueprint below already includes these)

1. **Effects become hold invoices, settled only when the overlay confirms the effect fired.**
   - On a one-way H→S channel the streamer can't refund, so settling on Paid could charge for an effect that never fired.
   - VTube Studio refuses hotkeys when its queue is full or a cooldown is active.
   - "Charged only if it fired" is now a core claim.
2. **The 5% hub fee is fixed when the channel opens** (`tlc_fee_proportional_millionths: "0xc350"`). `update_channel` rejects private channels.
3. **Streamers need CKB.** An empty wallet can't accept a channel, so grant about 270 CKB (CKB channels) or about 430 CKB (UDT channels) per streamer, and count it in CAC.
4. **Viewer force-close recovery needs an operator watchtower, W.**
   - W receives each viewer's settlement key, settles to its own key, and a sweep job returns the funds to the viewer's passkey address.
   - Claim wording: "non-custodial in normal operation; force-closed balances are recovered by the operator's watchtower and returned automatically", disclosed.
5. **Passkey PRF has gaps.**
   - Missing on Windows 10, Firefox Android and Android WebViews.
   - Derived keys are bound to the domain, so the pay-page domain is permanent.
   - Always pass both keys to fiber-js `start()`; otherwise it generates random keys.
6. **#1791 handling:** the viewer's own page disconnects from the hub when hidden and reconnects when visible. Wake Lock is dropped, because it's released whenever the page is hidden.
7. **Safari deletes IndexedDB after 7 days without use.**
   - H cooperatively closes idle viewer channels within 5 days while the viewer is online.
   - Otherwise H force-closes and W recovers the funds.
8. **Positioning:** claim only the self-custodied refundable pledge, "charged only if fired", and budgets the viewer's own node enforces.
9. **Platforms: all three allow an external pay page plus an OBS overlay.** Conditions:
   - Twitch ToS s.11 on simulcasts: no other-platform names or chat on stream, and no links to the other streams.
   - Branded-content disclosure wherever we give a streamer anything.

## Build blueprint

### 1. Positioning

**One-liner:** "Crowd goals your chat pays for only if they hit, and effects you pay for only if they fire, settled over Fiber straight to the streamer's own node."

**Claim:**
1. A pledge stays locked in the viewer's own channel, and a miss releases it as money, not coin credit.
2. Goals are refundable. Zap goals and Zap Alerts goals keep the money when they miss.
3. Viewers are charged only when the effect actually fires.
4. Per-effect cooldowns, plus a budget enforced by the viewer's own node.
5. Fiber-specific:
   - stable-unit UDT channels (testnet only);
   - a passkey browser node;
   - CKB L1 settlement.

**Do not claim any of these as new:**
- paid effects, goal bars or "no chargebacks";
- settling to the streamer's own wallet;
- approve-once budgets (cite Clasp, Trickle and FiberPass);
- one balance across creators (Fiber Link and Crowd Control already do it).

State plainly that refundable pools could be ported to Lightning through NWC hold invoices.

**Never say:** bet, odds, win, payout, pot or jackpot. On stream, say "pay for effects", never "get a wallet". Use the pitch wording in `synthesis.md` §4.

### 2. System architecture

| Node | Where | What it runs |
|---|---|---|
| **H**, the hub | VPS A (operator) | fnn 0.10.1, pinned by Docker digest. WSS through nginx stream TLS. RPC on loopback. Not announced. |
| **Relay and status** | VPS A (operator) | Invoice and hop-hint handout, channel-accept policy, rate caps, heartbeats, treasury co-signing, hub-count co-signing, public goal log and status page |
| **W**, the watchtower | VPS B (different provider) | fnn behind `watch-proxy`, a WSS proxy with a method filter and Biscuit tokens mapped per viewer, plus the sweep-back job |
| **S**, the streamer node | Always-on host in the streamer's name: a one-click Railway template or Docker Compose on any VPS | fnn plus the cue agent. S0 is the founder's own node, on a different provider from H. |
| **Streaming PC** (macOS) | Founder's machine | OBS ≥ 33.0.2 with the Crowdcue browser source, VTube Studio and multistream output. No Fiber keys. Nothing listens to the internet. |
| **V**, the viewer | Browser | fiber-js 0.10.1 on the pay page (`pay.<domain>`, a permanent domain). Constructed on the main thread with COOP `same-origin`, COEP `require-corp` and CSP `worker-src blob:`. |

**Data paths.**
- **Effects:** the overlay keeps an outbound WSS connection to S's agent. It then calls VTube Studio on `ws://localhost:8001` and obs-websocket on `ws://localhost:4455` (spike 5).
- **Chat:** bots run server-side in the agent:
  - Twitch EventSub chat plus Helix;
  - the YouTube Live Chat API;
  - the Kick Public API.

  This handles `!cue` replies and the `!cue 7KQ2` claim codes, so the streamer installs nothing locally. Streamer.bot is an optional bridge for Windows pilots.

  **Built 17 Dec 2026:** the Streamer.bot bridge. An effect can run a Streamer.bot action (`streamerbot.action`); the overlay signs in to Streamer.bot's WebSocket server with its password and runs the action by id, and the tap is charged once Streamer.bot takes the request. `pnpm e2e:streamerbot` passes 30 of 30 checks against a stand-in that follows docs.streamer.bot. Not yet run against a real Streamer.bot (design.md, "Streamer.bot actions").

**Repo layout** (pnpm monorepo, TypeScript, Node 22):

```
apps/pay        viewer pay page: passkey, budget meter, tap, goals, receipts, withdraw
apps/overlay    OBS browser source: goal bar, alerts, QR/short URL, VTS + obs-websocket bridge, ack
apps/studio     streamer onboarding (normal browser, passkey), effect editor, live dashboard, cash-out
services/agent  beside S's fnn: invoice pools, subscribe_store_changes + 2 s sweep, hold-on-ack,
                goal engine, outcome signer, chat bots, reconciliation on restart
services/relay  operator: invoice + hint handout, accept_channel policy, caps, heartbeats,
                treasury co-sign, hub count, goal log, idle-channel policy, status API
services/watch-proxy  W's WSS proxy (method filter, Biscuit mapping) + sweep-back job
packages/fiber-rpc    typed fnn 0.10.1 client: 0x-hex codecs, ms/s units, terminal error-string matching
packages/protocol     zod schemas for relay/agent/overlay/pay messages
packages/keys         PRF → HKDF: fiberKeyPair = HKDF(PRF, device salt); ckbSecretKey + shutdown lock = HKDF(PRF)
packages/ckb          CCC helpers: test-USD xUDT mint (no flags, 32-byte args), treasury slot locks, funding-tx checks
infra/{hub,streamer,watchtower,config}  compose files, Railway template, fnn YAMLs (H, S, W), fiber-js YAML
tools/{loadgen,drills,bench}  50-node WAN harness, failure drills, latency/throughput → JSON
docs/  research/ (copied artefacts), design.md, trust-model.md, runbook.md, benchmarks.md, live-vs-mocked.md, spikes/
```

**Reuse; don't rebuild:**
- `@nervosnetwork/fiber-js@0.10.1` and the fnn 0.10.1 images;
- `@ckb-ccc/core` for transactions and minting;
- the in-page settler pattern from `@ckb-keyway/react` (MIT);
- LessonFare's `docs/fiber.md` for measured patterns;
- Clasp, fiber-forge and Fiber Test Lab (MIT): evaluate them for the budget meter and the test infrastructure.

### 3. Fiber design

Exact values are in `synthesis.md` §2. Every numeric RPC field is a 0x-hex string. Invoice `expiry` is in seconds; everything else is in milliseconds.

**Effects (hold invoice, settled on the overlay's acknowledgement).**
1. S's agent pre-issues invoices:
   ```
   new_invoice {amount, currency "Fibt", payment_hash sha256(P_e),
                hash_algorithm sha256, udt_type_script, allow_trampoline_routing true,
                expiry "0x258", final_expiry_delta "0xdbba00" (4 h)}
   ```
   where P_e = HMAC(seed, "fx" ‖ id).
2. The relay hands V the invoice plus a hop hint:
   `{H pubkey, H→S effects outpoint, fee_rate "0xc350", tlc_expiry_delta "0xdbba00"}`.
3. V checks the invoice with `parse_invoice` (the payee must be S's pinned key), then calls:
   ```
   send_payment {invoice, hop_hints, max_fee_rate "0x3c",
                 max_fee_amount ceil(5%)+1, tlc_expiry_limit "0x337f980" (15 h)}
   ```
4. When the invoice reaches Received, S pushes "fire" to the overlay. The overlay calls VTube Studio or OBS and acknowledges, then S calls `settle_invoice`.
   - An error, a full queue, or no acknowledgement within 10 s → `cancel_invoice`, and the viewer sees "not charged".
5. V polls its own `get_payment`. The preimage is the receipt; cast the type to read it, because the TypeScript type leaves it out.

**Goals (the streamer's node decides; the hub counts independently).**
1. For each pledge slot, S derives P_i = HMAC(seed, goal ‖ i) and issues a hold invoice:
   `expiry = goal_end + 120 − now` (seconds), `final_expiry_delta "0xa4cb80"` (3 h).
2. V pays with `tlc_expiry_limit "0x3010b00"` (14 h).
3. S cancels any pledge whose incoming expiry is later than now + 8 h.
4. At the deadline the relay first cleanly disconnects hidden or stale viewers.
5. S then settles every **Received** pledge if the total is at or above the goal, and cancels all other pledges.
6. S signs the outcome, and H co-signs its own count taken from the pending TLCs. The public log shows the hashes, both counts and the outcome.
7. The agent cancels at goal end, and again on every restart, because only about 60 s separate S's auto-fail from H's force-close.
8. Terminal error strings to match are in `synthesis.md` §2.
9. The seed is never shown on stream.

**Expiry table** (random padding is k = 1, forced by the pinned limits):

| Payment | V→H TLC | H→S TLC | Backstops |
|---|---|---|---|
| Effect | 12 h | 8 h | App cancels after 10 s without an acknowledgement. S fails the TLC at about 5 h 19 m. H force-closes at about 5 h 20 m. |
| Pledge | 11 h | 7 h | App cancels at goal end. S fails the TLC at about 4 h 19 m. H force-closes at about 4 h 20 m. Settled pledger absent → H force-closes V↔H at about 8 h 19 m. |

**Channels.**

| Channel | How it opens | Settings |
|---|---|---|
| **V↔H** | `open_channel_with_external_funding` | Two-way, `public:false`. `shutdown_script` = the passkey-only lock. Funded from a treasury slot; signed and submitted within 300 s. |
| **V↔H** | H's relay calls `accept_channel` | `funding_amount` `"0x2540be400"` (CKB) or `"0x0"` (UDT, which adds 181 CKB automatically). `max_tlc_number_in_flight "0x14"`. |
| **H→S × 2** (effects and goals) | `open_channel` | `public:false`, `one_way:true`, fee `"0xc350"`. The app caps the goals channel at 60 TLCs, counting pledges plus held requests. |

- If spike 1 fails, fall back to a private two-way H↔S channel.
- Keep `commitment_delay_epoch` at its default and `tlc_expiry_delta` at 4 h everywhere.

**Node config.**
- **H:** no announcement:
  ```yaml
  announced_addrs: []
  announce_listening_addr: false
  auto_announce_node: false
  bootnode_addrs: []
  min_outbound_peers: 0
  ```
  Plus:
  ```yaml
  max_inbound_peers: 512
  pending_channels_number_limit: 300
  auto_accept_channel_ckb_funding_amount: 0
  store_sync_writes: true
  rpc.enabled_modules: "cch,channel,graph,payment,info,invoice,peer,watchtower,pubsub"
  ```
  Also: `peer_message_policy` taken from the load test, and test-USD in `udt_whitelist` with no `auto_accept_amount`.
- **S:** the same keys, with `bootnode_addrs: [H]` and its built-in watchtower on.
- **V:** fiber-js YAML with H as the WSS bootnode, test-USD whitelisted and `standalone_watchtower_rpc_url` pointing at `watch-proxy`.

**Relay caps:**
- at most 20 concurrent RPC calls;
- at most 4 VTube Studio hotkey effects per second per streamer;
- at most 2 taps per second per viewer.

**Trust model** (shown in the UI and in `docs/trust-model.md`):
- **Viewers:**
  - H can delay or censor payments but gains nothing from broadcasting an old state.
  - Force-close recovery goes through W, which is disclosed and returns funds automatically.
  - Balances are capped at the session budget.
- **Streamers:** protected by their own always-on node and its built-in watchtower.
- **Goals:** S decides the outcome, H publishes an independent count, and pledgers keep the preimages.

### 4. User flows

**Viewer.**
1. **Join:** lobby link, overlay QR code or `!cue` reply.
2. **Passkey:** PRF. Android in-app WebViews are told to open the page in Chrome.
3. **First taps:** up to 5 sponsored taps fire straight away, on the same terms for everyone. Meanwhile "Setting up your wallet" counts down while the treasury funds the viewer's channel; returning viewers reconnect in about 6 s.
4. **Approve once:** "Allow up to $5." The meter then reads "Spent · Held in goals · Left".
5. **Tap:** each tap shows "Firing…", then one of:
   - "Fired #hash";
   - "Didn't fire, not charged";
   - "Checking…".
6. **Goals:** each pledge shows "Held", then either "Charged, boss mode fired" or "Released, not charged".
7. **Link a chat name:** the viewer types `!cue 7KQ2` in any chat. Unlinked payers appear as "a viewer".
8. **Receipts:** amount, fee, hash and preimage; exportable as CSV or JSON.
9. **Withdraw:** a cooperative close.
10. **Advanced view:** channel, route (rebuilt from the invoice, the hint and `list_channels`) and expiries.

**Streamer.**
1. Passkey sign-up in a normal browser. WebAuthn is denied inside OBS 33.0.2 and later.
2. One-click deployment of S. The treasury grant arrives, and the hub opens two channels.
3. Paste the OBS browser-source URL and click Allow in VTube Studio. Do not enable "Shutdown source when not visible".
4. In the effect editor, set price, cooldown, per-viewer limit, and the target (VTube Studio hotkey, item or parameter, or OBS action). "Fire test" runs inside OBS.
5. Configure goals: target, window of 30 minutes or less, refundable or all-pay.
6. Watch the dashboard. It is stream-safe, masking tokens and the seed, and shows per-effect hashes, health and force-close counts. Health gating stops invoices when the overlay is off air (`window.obsstudio` events).
7. "End stream" waits until no payments are in flight. Then cash out with a cooperative close, and download the hash-to-VOD-timestamp log.

**Operator** (automated, with pager alerts, because the operator is live on camera):
- channel acceptance with limits per passkey, IP and day;
- liquidity alerts and refills when a channel falls below 30%;
- an idle-channel policy;
- W health checks;
- runbooks for force-close, a stuck open (`abandon_channel`; spend an external-funding input), hub restart and version pinning.

### 5. Build order (nothing cut; judge-visible loop first)

| Milestone | Scope | Exit criterion |
|---|---|---|
| **M0 Foundations** | Step 0 housekeeping; monorepo scaffold; H, W and S0 on testnet; test-USD mint; spikes 1, 2, 12, 4, 11 first (they shape the architecture), then the rest | Spike results written in `docs/spikes/`, with design updated where any failed |
| **M1 Effects loop** | `fiber-rpc`, agent invoice pools and sweep, relay hints, desktop pay page with dev keys, overlay with VTube Studio hotkeys, hold-on-ack, receipts | A tap on a desktop page moves the founder's VTuber model through V→H→S on testnet; a forced VTube Studio failure gives "not charged" |
| **M2 Onboarding** | PRF keys (`packages/keys`), treasury external funding with slot locks, sponsored taps, budget meter, withdraw, Safari persistence prompt | A fresh browser profile goes from QR to first fired tap |
| **M3 Goals** | Pledge engine, dual-signed public log, goal-bar overlay, refundable and all-pay modes, paid votes ("charged only if your option is picked") | 60-pledge settle-all and cancel-all with 0 stuck pledges |
| **M4 Reliability** | #1791 sticky disconnect, W plus `watch-proxy` plus sweep-back, idle-channel policy, restart reconciliation, runbooks, every drill scripted in `tools/drills` | Every drill in the Verification section passes |
| **M5 Streamer product** | Railway and Compose deploy, studio app, effect editor, chat bots on 3 platforms with claim codes, effects library in order: (1) goal bar and alerts; (2) VTube Studio hotkeys and expressions; (3) item throw (ItemLoad, ItemMove and add-mode parameter injection); (4) boss mode (post-processing, tint, OBS filter); (5) OBS-level effects; (6) TTS charged only if read; (7) requests charged only if played (owned music only); (8) game hook | A pilot streamer onboards without the founder touching their machine |
| **M6 Evidence** | 50-node WAN harness in 2–3 regions; benchmarks; public dashboard; README run from a fresh checkout; live-vs-mocked page; trust model | Raw JSON and charts published |
| **M7 Pilot** | Section 8 | Targets reported as "x of y" |
| **M8 Submission** | Hosted URLs, demo video, CKBoost fields (TAM/SAM/SOM, validation, CAC and so on), private repo access for judges, Nervos Talk post | Judge-view check passes (Verification) |

### 6. Day-1 spikes (in order; full table in `synthesis.md` §7, with macOS changes applied)

| # | Spike | Pass, otherwise fallback |
|---|---|---|
| 1 | Hop-hinted payment V→H→S over a private one-way H→S channel with fee `0xc350`. Untested upstream. | 50 of 50 succeed and the `dry_run` fee is ceil(5%). Otherwise a two-way H↔S channel. |
| 2 | Measure S's funding floor for both channels, CKB and UDT | ≤ 270 or ≤ 430 CKB. Otherwise one channel per streamer, or CKB only. |
| 3 | Viewer force-close recovery: tab closed and IndexedDB wiped → W settles → sweep to the passkey address. Also W down at `start()`, and W's socket dropped. | Full balance returned with no manual step. Otherwise an in-page settler plus disclosed manual recovery. |
| 4 | Hold-on-ack effects, with forced VTube Studio failures and a full queue | ≤ 300 ms added at p50 and 0 charged-but-not-fired in 500 taps. Otherwise settle on Paid, disclosed. |
| 5 | **OBS 33.0.3 on macOS** (and Windows for pilots): the https overlay reaches VTube Studio on 8001 and obs-websocket on 4455; the VTube Studio token survives a restart; `crossOriginIsolated` in a source | All pass. Otherwise a small local companion; Streamer.bot on Windows. |
| 6 | PRF passkeys on macOS Safari/Chrome, iOS Safari, Android Chrome, Windows 11 Chrome, and hybrid QR | The same 32 bytes on create→get and on a second device. Otherwise a "use your phone" path. |
| 7 | 10 concurrent treasury-funded opens | No collisions. Otherwise serialise the opens. |
| 8 | #1791: 100 app switches on iOS and Android with the sticky disconnect | The force-close rate decides how much phone support ships |
| 9 | Cut the streamer link for 20 s, plus an admission overflow | Measured and published |
| 10 | `subscribe_store_changes` compared with the 2 s sweep | Loss and latency measured |
| 11 | 60 held pledges: expiry table, the one-minute race and error strings (cfg(test) plus an overnight run) | Table confirmed, 0 stuck |
| 12 | Test-USD xUDT with 32-byte args on H, S and V | 181 CKB reserve. Otherwise CKB at a fixed display rate. |
| 13 | Server-side chat bots: Twitch EventSub, YouTube Live Chat API (check the quota) and Kick Public API, plus claim codes | All 3 bind within 5 s. Otherwise QR only. |
| 14 | WAN load with 50 headless nodes; tuned `peer_message_policy`; VTube Studio hotkey rate | Published curves and final caps |
| 15 | Railway template: fnn persistence on a volume, plus restart survival | Passes. Otherwise Compose on a VPS. |

### 7. Live vs mocked

| Item | Status |
|---|---|
| Hub, streamer and viewer nodes; channel opens and closes (explorer links); one invoice per effect; hold-on-ack; pledge holds settled or cancelled; dual-signed log; receipts; dashboard computed from node RPC; failure drills | **Live, testnet** |
| "Dollars" | **Mocked:** self-minted test-USD with no value |
| Budgets and sponsored taps | Treasury test money, capped, and excluded from retention figures |
| 50-node load | **Synthetic**, shown in a separate panel |
| Fiat ramps and price oracle | None |
| Capped mainnet CKB stream on the founder's channel | Real money, if run; reported separately |

### 8. Pilot and validation

**Streamer #0 is the founder.**
- S0 runs on the founder's own VPS. The streaming PC holds no keys.
- Simulcast rules:
  - attribution shows Crowdcue handles only;
  - no other-platform chat appears on stream;
  - nothing links to the other live streams;
  - the founder's own streams carry the builder disclosure.
- Report glass-to-glass delay per platform separately from tap-to-overlay latency.

**Supply.**
- 5–6 pilot streamers, from warm contacts in the VTube Studio and Streamer.bot Discords.
- "Crowdcue night": back-to-back raids, on Twitch only.
- Co-streams, without joint goals.
- A Nervos community stream on the founder's channel. This is also where the capped mainnet CKB stream runs, after the drills pass.
  - **Built 17 Dec 2026, not run:** the relay's real-money caps (one channel, one tap or pledge, one wallet's day, one stream's day; no treasury, no free taps), the pay page's adults-only terms with the excluded markets, and mainnet fnn configs in every image. Checked on the local chain by `pnpm e2e:real-money` (design §12). Running it needs the founder's yes, real CKB and a counsel review (runbook).
- Dev streams never count as users.

**Rules for reporting.**
- **Goal sizing:** target ≈ 60% of the summed budgets of viewers connected at the open, with a 2–3 minute window, published in advance.
- **Small numbers:** write "x of y" whenever n is under 20.
- **Exclusions:** flag the founder's row as builder-operated; exclude the team and alt accounts.
- **Regulars check:** Twitch `followed_at` dates that predate the project.
- **Experiment:** an A/B of refundable vs all-pay goals.

**Targets, counting external pilots only:**
- at least 6 streamers, each running two sessions;
- at least 60 viewers open the pay page;
- at least 40 tap;
- at least 25 fund a channel and make 3 or more taps;
- at least 30% of session-1 tappers return unprompted;
- at least 10 goals, with a 30–70% completion rate;
- 0 stuck pledges;
- at least 5 letters of intent naming fee and currency (the founder's own don't count).

### 9. Demo video (3:45)

| Time | Shot |
|---|---|
| 0:00–0:15 | **A real miss** on the founder's VTuber stream: "Hat rain $3.00 in 2:00" stops at $2.10. Pay pages flip to "Released, not charged". 0 force-closes. |
| 0:15–0:35 | The founder's three-platform pain; a pilot streamer's quote; a corrected data card (Bits cut 19–29% cheered / 34–43% in extensions; $15–20 chargebacks; $50 payout floors; Piñatas non-refundable) |
| 0:35–1:00 | Onboarding on a labelled second device: QR, passkey, a sponsored tap throws an item while the wallet sets up, budget approved, claim code |
| 1:00–1:35 | Cross-platform taps on the model with neutral attribution; route and fee; a forced VTube Studio failure shows "not charged"; latency card (synthetic panel labelled) |
| 1:35–2:05 | **A real hit:** pledges settle and boss mode fires ("streamer = operator" caption), then 5 s of a pilot's independent hit with the dual-signed log |
| 2:05–2:45 | Drills on the founder's channel: hide a tab mid-goal, kill the agent (effects grey out, it reconciles, no double fire), restart the hub; force-close counter |
| 2:45–3:15 | Pilot clips; the "x of y" table; the refundable vs all-pay result |
| 3:15–3:37 | Proof: live-vs-mocked table, explorer links, repo |
| 3:37–3:45 | Team |

### 10. Platform and regulatory posture

**Platforms.**
- **Twitch:** allowed, with conditions.
  - It cannot be an Extension (Extension Guidelines 5.2).
  - Simulcast rules (s.11) as in section 8.
  - Branded Content tool (s.9).
  - Re-check s.11 before the demo, because a new CEO starts in January 2027.
  - **Re-checked 17 Dec 2026** (ToS "Last modified on 08/12/2026"). Its third condition bars third-party services that bring other platforms' activity onto a simulcast Twitch stream, so names linked from YouTube or Kick can't show there. Built: a simulcast setting in the studio; ticked, only Twitch-linked names show (design §3).
- **YouTube:** allowed.
  - Incentivised pilots count as branded content under Google Ads policy, so never pitch "set up a wallet".
  - Chat links aren't clickable on vertical streams, so keep the QR code.
- **Kick:** allowed.
  - Incentivised streams carry "#Ad" plus a verbal disclosure.
  - Kick Partners must use the Multistream toggle.

**Non-wagering rules:**
- fixed, visible targets;
- no randomness or draws;
- no reward to backers;
- sponsored taps never tied to follows or subscriptions;
- funding for adults only ("18+ and an adult where you live"), and streamers who receive money must also be 18+.

**Regulation.**
- **Default:** testnet.
- **Mainnet:** no stable-value promise.
- **Per market:**
  - Indonesia excluded;
  - Nigeria only through a licensed partner;
  - the Philippines testnet-only.
- Counsel review before any mainnet launch, including the watchtower custody qualifier.

### 11. Business model and GTM

**Revenue.**
- A 5% hub forwarding fee. Released pledges pay nothing.
- Later, a Pro tier (assumption: about $5.99 a month).
- Real revenue needs a mainnet stablecoin and a ramp.

**Unit economics** (assumption): about $30 GMV per streamer-month, which is about $1.50 in fees.

**CAC per streamer:**
- sponsored taps;
- a CKB grant of about 270 CKB (CKB channels) or 430 CKB (UDT channels);
- hub working capital: 100 or 181 CKB per viewer, plus 2 × (reserve + liquidity) per streamer;
- optional hosting;
- about 30–45 minutes of concierge time.

**Market size:**
- Beachhead: fewer than 6,000 active VTubers, about $216K GMV a year.
- SAM proxy: Crowd Control's 70K users, about $25M GMV a year.

State that the SOM is small. The case rests on the mechanism and on expansion: a game-developer SDK and charity matching (Matchpot as a feature).

**Distribution:**
- on-stream attribution;
- one viewer wallet pays any Crowdcue streamer;
- Twitch raids;
- published session numbers;
- listing on the VTube Studio wiki Plugins page (requested via Discord).

### 12. Team

The founder covers community, effect design and streamer #0.

| Order | Hire | Owns | Where to find them |
|---|---|---|---|
| 1st | **Fiber/Rust reliability engineer** | Hub operations, expiry tests, upstream issues, on-call while the founder is live | Commenters on #1791, #1615 and #1742; Infrastructure Hackathon winners |
| 2nd | **Live2D artist or rigger** | VTube Studio items and overlay art | VGen, Ko-fi |
| Optional | A pilot VTuber who writes VTube Studio plugins | Plugins and integrations | Pilot streamers |

A team of 2–4 qualifies for the Best Team prize.

### 13. Roadmap

| Phase | Scope | Gate |
|---|---|---|
| 0 | Testnet core, pilot and benchmarks | Spikes pass |
| 1 | 25 streamers; a second hub; an open effect SDK | WAN p95 ≤ 2 s at 100+ concurrent viewers; ≥ 30% of viewers return |
| 2 | Capped mainnet CKB streams for others | 30 days of stability; counsel review |
| 3 | USD mode; Lightning-in through a cWBTC hub | A mainnet stablecoin with liquidity, and a ramp |
| 4 | Game-developer SDK, charity matching, platform partners | 500 active streamers |

**Watch list:** the v0.11 Hosted LSP leaving release candidate, a fix for #1791, splicing, and OBS's loopback allowance (marked temporary upstream).

### 14. Judging-criteria map (panel score → what lifts it)

| Criterion (panel score) | What lifts it to 8+ |
|---|---|
| Functional completeness (8.4) | The full loop live on our own nodes, plus the live-vs-mocked table |
| User flow (8.3) | Sponsored taps hide the first channel open; budget approved once; "not charged" states |
| Fiber relevance (9.1) | Streamer-issued holds; hold-on-ack; dual-signed goals; burst data the core team lacks; upstream issue reports |
| Technical soundness (8.3) | Pinned expiries; drills; force-close counts; W recovery tested; the one-minute race handled |
| User friendliness (7.9) | Zero-install overlay; one-click node; dollars; time-to-first-tap measured |
| Market viability (6.1) | Corrected competitor table; A/B results; letters of intent; the real-CKB stream; honest SOM. Needs a real-money signal to reach 8. |
| Documentation (8.4) | README from a fresh checkout; benchmark method; runbook; trust model; spike reports |
| Practical usefulness (7.0) | External pilots' return rate; the founder's own use |
| Further development (7.7) | Gated roadmap; team of 3 |

### 15. Top risks (full list in `synthesis.md` §8)

| Risk | Mitigation |
|---|---|
| Custody on the force-close path (W) | Disclosed; budgets capped; automatic sweep-back |
| Losing IndexedDB loses the channel | `persist()`, a Home Screen prompt, closing idle channels |
| Fragile H↔S link (one session; violations disconnect it) | Tuned limits, quiescence before stopping, published counts |
| OBS loopback allowance removed | Pin OBS; re-test each release; companion fallback |
| The one-minute auto-fail race | Cancel discipline, plus reconciliation on restart |
| Gaps in PRF support | Detection plus a "use your phone" path |
| Willingness to pay unproven | Real-CKB stream; letters of intent; everything labelled |
| Crowd Control's refundable pools and Twitch Power-ups | Claim only the self-custody edges |
| Private rivals | Win on depth |

## Verification (proving it works end to end)

**Unit tests:**
- `fiber-rpc` hex and unit codecs, and error-string matching;
- the goal engine state machine (property tests: one-way states, settle only when Received);
- agent idempotency (fire once per hash);
- PRF → HKDF key determinism.

**Integration on testnet** (`pnpm test:testnet`):
- scripted H, S and V (fnn plus headless Chromium running fiber-js);
- effect paid, then fired, then settled;
- effect paid, VTube Studio error, cancelled;
- goal hit and goal miss with 60 pledges;
- the expiry table checked against `pending_tlcs`.

**Browser end to end:** Playwright with Chromium's CDP virtual authenticator (PRF enabled):
- QR → passkey → funded channel → tap → overlay (against a mock VTube Studio WebSocket server) → acknowledgement → receipt → withdraw.

**Failure drills** (`tools/drills`), each with recovery time and 0 stuck or double-fired payments:
- hide a tab mid-goal;
- kill the agent;
- restart H mid-goal;
- cut the S link for 20 s;
- wipe IndexedDB and recover through W;
- W down at start;
- force an admission overflow.

**Load:**
- 50-node WAN harness;
- at least 1,000 real taps;
- targets: p50 ≤ 800 ms and p95 ≤ 2 s tap to overlay; ≥ 99% success;
- raw JSON committed.

**Real setup:** the founder's macOS OBS 33.0.3 plus VTube Studio, with a live testnet stream on Twitch, YouTube and Kick at once.

**Judge-view check:**
- the hosted URLs work from a fresh browser profile on another network;
- the README runs from a fresh checkout on a clean machine;
- every live-vs-mocked row matches reality;
- the Twitch s.11 text is re-checked and the date recorded.

## First actions after approval

1. **Housekeeping:**
   - delete `Desktop/Nervos/.playwright-mcp/`;
   - `git init`;
   - copy the scratchpad artefacts and the research brief into `docs/research/`;
   - write `docs/design.md` from this plan plus `synthesis.md`.
2. **Memory:** save the founder profile (solo, streams on macOS across 3 platforms, ignore the deadline) and the project (Crowdcue, goal 1st place).
3. **Build:** scaffold the monorepo and start M0, beginning with spikes 1, 2, 12, 4 and 11 on testnet.
