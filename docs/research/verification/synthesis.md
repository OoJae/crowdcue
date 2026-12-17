# Crowdcue: corrections the final build plan must carry

I re-checked every finding that changes the architecture or contradicts another agent against the v0.10.1 source. Those items are marked **(re-checked)** below. Three conflicts between agents are now settled:

- **Default `rpc.enabled_modules`:** agents A and B were both half right. It is `cch,channel,graph,payment,info,invoice,peer,watchtower` when fnn is built with the `watchtower` feature, which is the default (`rpc/config.rs` L3-6).
- **OBS reaching localhost (browser-obs vs founder-fit):** loopback access works today. Both allowances, obs-browser commits 058c30f1e6 and a1624431ae, are in the obs-browser version pinned by OBS 33.0.0, 33.0.2 and 33.0.3. Upstream marks them "temporary".
- **On-stream attribution (founder-fit vs platforms):** the overlay shows the Crowdcue handle only. Platform user IDs stay internal.

Separately, I found one fact that makes the watchtower question worse. Channel secrets are derived from the node key plus random entropy drawn at each start (`network.rs` L6082-6092, L8419-8422), not from anything the passkey can reproduce. If a viewer's IndexedDB is lost, their settlement key is gone too.

---

## 1. Corrections table

### Fiber

| Blueprint claim (section) | Verdict | Correct fact | Evidence | Change to the design |
|---|---|---|---|---|
| Hub fee set to 5% with `update_channel` (e) | **Refuted** | `update_channel` returns "Only public channel can be updated" for private channels. H→S channels are private, so their fee, `enabled` flag and delta are fixed when the channel opens. | `channel.rs` L2891-2901 (re-checked) | H passes `tlc_fee_proportional_millionths: "0xc350"` in `open_channel` for each H→S channel. To change the fee, open a new channel. Gate health in the app by stopping invoice issuance. The two-way fallback channel has the same limit. |
| Spike 2: S can accept with an empty wallet (e, h) | **Refuted** | On a CKB channel the acceptor's `funding_amount` must be at least the 100 CKB reserve, otherwise the call errors. On a UDT channel the acceptor may fund 0 UDT, but about 181 CKB of reserve is still taken from its wallet. The acceptor also pays its share of the funding fee. | `channel.rs` L6627-6660; `network.rs` `create_inbound_channel` L6544-6575 (re-checked) | Grant each streamer about 270 CKB (two CKB channels plus a ≥61 CKB change cell plus fees) or about 430 CKB (two UDT channels). Put this in CAC. Spike 2 becomes "measure the floor". |
| Force-close: funds return on-chain to the passkey-derived address after about 4 h (e) | **Refuted** | The settlement tx pays the unlocked share to the settling watchtower's own secp256k1 lock, not to `shutdown_script`. fiber-js has no watchtower at all. Channel secrets cannot be re-derived from the passkey. | `watchtower/actor.rs` L1242-1245, L1636-1639; `fiber-wasm/src/lib.rs` L253-310 and `Cargo.toml` L9 (`default-features=false`); `network.rs` L6082-6092 (re-checked) | Without W, a force-closed viewer's share stays in the commitment cell for good. See section 3.4. Fix the UI copy and the trust model. |
| W protects viewers, separate from H; spike 9 tests CORS and per-user tokens (c, e, h) | **Refuted** | fiber-js reaches W over a browser WebSocket (CORS is irrelevant) and never sends `standalone_watchtower_token`. W cannot bind publicly without Biscuit. W receives each channel's `local_settlement_key` secret and later settles to W's own key. `start()` fails if W is unreachable. If the socket drops, later updates are only logged and lost. | `fiber-wasm/src/lib.rs` L262-272 (`WasmClientBuilder::default()`, no token); `rpc/mod.rs` L289-290; `event_handler.rs` (`create_watch_channel` with `secret_bytes`, `update_local_settlement`) (re-checked) | W becomes a disclosed recovery custodian with an automatic sweep back to the viewer's address. Put it behind a WSS proxy with a method filter. Spike 9 is rewritten as the new spike 3. |
| UDT reserve is 185 CKB per side (e) | Corrected | Per side: 100 CKB on a CKB channel, 181 CKB on a UDT channel with 32-byte type args, 185 CKB only with 36-byte args (xUDT with the flags field). `docs/public-nodes.md` still says 99, which is the old figure. | `channel.rs` L6668-6700 `occupied_capacity` (re-checked); `fiber-types` `lock_args_len` = 58 | Mint test-USD as xUDT without the flags field. |
| Hub's matching reserve is about 100 CKB per viewer (k) | Corrected | 100 CKB on a CKB V↔H channel, 181 CKB on a UDT one. The viewer's side is the same. | as above | Fix "CKB locked per viewer" and the hub capital plan. |
| Hold-invoice final expiry must be 16 h to 14 days (brief) | Corrected | The rule is 160 min ≤ `final_expiry_delta` ≤ 14 d. "16 h" is a stale doc comment from the old 6-epoch delay. If the field is omitted, it defaults to 160 min. | `config.rs` L39-58; `rpc/invoice.rs` L242-255 (re-checked) | Keep 4 h and 3 h, always pass them, and keep `commitment_delay_epoch` at 1 on every channel. |
| Random padding: k × 4 h added to every hop (e) | Corrected (wording) | One random value R = k × 4 h is drawn per route and added to all hops. The pinned limits force k = 1. | `graph.rs` L2125-2163 | Wording only. The table in section 2 stands. |
| `peer_message_policy` default allows about 36 payments/s per link; 20 violations bring a ban (e) | Corrected | The code default is 5 ms per message (about 200 msg/s per peer), burst 400. 36/s is an empirical keysend plateau from #1615 on 0.9.0, not re-measured on 0.10.1. Every violation below 20 disconnects the peer at once. It is config-file only. | `peer_message_policy.rs` L12-20, admit() L356-369 (re-checked); issue #1615 | A rate overflow on H↔S disconnects S and takes down both H→S channels. Set limits from the load test, and keep relay caps well under the measured ceiling. |
| Two H→S channels, so one force-close does not stop the stream (e) | Corrected | Both channels share one peer session and one rate budget. A link cut or an overflow takes both down. Each then force-closes if it has an unacknowledged update (#1791). | A6 | Describe this as protection against per-channel failures only. It is not link redundancy. |
| At most 60 pledges, against the ~90-pending point where routing abandons a channel (e) | Corrected | The ~90 figure is a sender-side path-finding heuristic (0.95^pending < 0.01) counted per payer, so it never binds across many viewers. Only the 125-TLC cap per direction binds. | `graph.rs` L47, ~L2850-2864 | Justify the 60 cap by the 125 limit alone. Count held TTS and song requests against it too. |
| Auto-accept off; accept with the hub's reserve (e) | Corrected | Turn it off with `fiber.auto_accept_channel_ckb_funding_amount: 0`, and leave `auto_accept_amount` out of the `ckb.udt_whitelist` entry. On UDT channels the reserve is not a parameter: `funding_amount` is the UDT amount (0 is fine) and the reserve CKB is added automatically. | `network.rs` L1771-1800; `contracts.rs` L454-461 | Use the exact values in section 2. |
| Not announced and does not dial public bootnodes (e) | Corrected | `auto_announce_node: false` alone still allows the hourly announcement. You need empty `announced_addrs`, `announce_listening_addr: false` (the testnet sample sets it true), empty `bootnode_addrs`, and `min_outbound_peers: 0`. | `network.rs` L6037-6042, L8741-8770 | Use the full key set in section 2. |
| `pubsub` enabled in `rpc.enabled_modules` (e) | Corrected | Setting the list replaces the default, so every needed module must be listed. | `rpc/config.rs` L3-6 (re-checked) | `"cch,channel,graph,payment,info,invoice,peer,watchtower,pubsub"` |
| `InvoiceAlreadyPaid` and `AlreadyCancelled` count as done (e) | Corrected | Over RPC only message strings arrive. `settle_invoice` succeeds only in Received. `cancel_invoice` works on Open, Expired, and Received without a preimage. | `invoice/store.rs` L39-69; `rpc/utils.rs` L112-121 | Match the strings listed in section 2. Treat "still open", "already expired" and "preimage already exists" as terminal. |
| Pledge invoice expiry is goal_end + 2 min (e) | Corrected | `expiry` is a duration in seconds from the invoice timestamp. Once an invoice is Received, its expiry does not release the held TLC. | `network.rs` L4435-4470 | Pass `goal_end + 120 − now` in seconds. The app must cancel at goal end. |
| Fees and the route viewer → hub → streamer are shown from the node (i, d) | Corrected | `routers` is returned only in debug builds. fiber-js's TypeScript type also leaves out `payment_preimage` (the WASM returns it). | `fiber-json-types/payment.rs` L88; fiber-js `dist/types/payment.d.ts` | Build the route view from the invoice, the hint and H's `list_channels`. Cast the type to read the preimage. |
| On hide or stale heartbeat, H calls `disconnect_peer`, so later updates queue (e) | Corrected | `disconnect_peer` only stops the caller's own redials. V redials H automatically, starting after about 2 s. | `network.rs` L2670-2712, L2755-2768, L7130-7145 (re-checked) | On `visibilitychange` → hidden, the pay page calls its own `disconnectPeer(H)`, and calls `connectPeer(H)` when visible again. The disconnect by H is only a second line of defence. |
| Runbook: stuck open (#1785, #1560), abort by spending a funding input (d) | Corrected | #1785: use `abandon_channel`. #1560: `shutdown_channel {force:true}` is allowed in v0.10.1. Spending an input applies only to external-funding opens after submit and before confirmation. | `channel.rs` L2758-2784; issues #1785, #1560 | Rewrite the runbook. |
| Effects fire on Paid (e) | Corrected (design) | VTube Studio can refuse a hotkey when its queue is full or a cooldown is active. On a one-way H→S channel S cannot refund. So "charged but not fired" cannot be fixed afterwards. | VTS README L703; `channel.rs` L8452-8458 (re-checked) | Effects become hold invoices, settled when the overlay acknowledges the effect (section 3.1). |
| Relay cap of 10 effects/s per streamer (e) | Corrected | VTS runs one queued hotkey every 5 frames (6/s at 30 fps), a given hotkey at most once per 5 frames, and the queue holds 32. | VTS README L703 (re-checked) | Cap VTS-hotkey effects at 4/s per streamer. Measure in spike 14. |

### Browser, OBS and VTube Studio

| Blueprint claim | Verdict | Correct fact | Evidence | Change |
|---|---|---|---|---|
| V runs fiber-js in a Web Worker (e) | Corrected | fiber-js already starts its own inline Blob workers. The Fiber object is an RPC proxy. The bundle is 16.6 MB, and two 50 MiB SharedArrayBuffers are allocated by default. | fiber-js `src/index.ts` L22-39; unpkg `?meta` | Construct Fiber on the main thread. Add CSP `worker-src blob:`. Use smaller buffers on phones. |
| Keys are derived in the browser, nothing to write down (d) | Corrected | PRF is missing on Windows 10, Firefox Android and Android WebView. On Windows 11 it needs 24H2 or later plus Chrome/Edge 147 or later. Derived keys are bound to the RP ID (the domain). Channel state cannot be recovered from the passkey. | Corbado PRF matrix (29 Sep 2026); `network.rs` L8419-8422 | Build PRF plus HKDF in-house (JoyID, CCC and KeyWay don't provide it). Call `get()` right after `create()`. Pin the pay-page domain permanently. Always pass both keys to `start()`, otherwise fiber-js generates random ones on each start. |
| Shutdown lock from the passkey alone; identity = passkey + per-device salt (e) | Corrected | Correct for `shutdown_script`. `ckbSecretKey` must also come from the passkey alone, because it is the funding and fee lock and the in-page settler's destination. Only `fiberKeyPair` takes the device salt. | `fiber-wasm/src/lib.rs` L119-137 | Derive two keys: `fiberKeyPair` = HKDF(PRF, device salt); `ckbSecretKey` and the shutdown lock = HKDF(PRF). |
| Streamer signs up with a passkey; spike 10 runs fiber-js in an OBS dock (d, h) | Corrected | OBS 33.0.2 and later deny WebAuthn in browser sources and docks. | obs-studio PR #14181 | Streamer sign-up happens in a normal browser. A dock receiver needs a key handed in from outside OBS (pairing or encrypted export), which must be disclosed. |
| Screen Wake Lock while a tap is in flight (e, p) | Corrected | The lock is released whenever the page is hidden, so it cannot help with #1791. | MDN Screen Wake Lock | Drop it as a mitigation. |
| Idle balances auto-withdrawn after 14 days to survive WebKit eviction (d) | **Refuted** | Safari deletes IndexedDB after 7 days of browser use without interaction (Home Screen apps are exempt). A closed page cannot withdraw anything. | WebKit storage-policy post; MDN storage quotas | H cooperatively closes idle viewer channels at 5 days or less while the viewer is online. Otherwise H force-closes and W recovers the funds (section 3.4). Call `navigator.storage.persist()` and prompt Safari users to add the page to the Home Screen. |
| COOP/COEP probably blocks embedding the stream player (e) | Now confirmed | Twitch and Kick players send no COEP. YouTube sends COEP report-only. COOP same-origin also breaks cross-origin popups. | curl headers 9 Dec; MDN | Pay page stays a second screen. Any popup step goes on a separate page that is not cross-origin isolated. |
| fiber-js in an OBS dock or source can run (h) | **Unverified, load-bearing for trigger 2** | OBS 33 runs CEF 150 and does not disable isolation, but nobody has tested `crossOriginIsolated` there. | obs-browser `browser-app.cpp` L130-167 | Spike 5. |
| Hosted overlay → `ws://localhost:8001` (founder-fit: "may be blocked") | Verified, with a caveat | obs-browser auto-accepts the loopback permission and disables `LocalNetworkAccessChecksWebSockets`. Both are present in OBS 33.0.0 through 33.0.3 and marked temporary. A normal Chrome tab may show a Local Network Access prompt. | obs-browser 058c30f1e6, a1624431ae; submodule compare (re-checked) | Keep the overlay as the local bridge. Run "Fire test" inside OBS. Re-test on every OBS release. |

### Market and competition

| Blueprint claim | Verdict | Correct fact | Evidence | Change |
|---|---|---|---|---|
| Only finalist in a category with no visible entry (1, 2) | Corrected | No visible Fiber entry or showcase project, but the category is occupied outside Fiber: LNbits StreamerCopilot, Zap Alerts, zap.stream and Crowd Control. | E1-1, E2-2, E2-5 | Say "no visible Fiber entry". |
| One viewer channel pays any Crowdcue streamer (a) | Corrected | Fiber Link (custodial, cross-community, Community Fund DAO $20k, pushed 4 Dec) and Crowd Control Global Coins already do this. | talk.nervos.org/t/9845; crowdcontrol.live | Reword to "one self-custodied channel", and name Fiber Link. |
| Lead with refundable goals; nothing shows crowds want refunds (a, p) | Corrected | Crowd Control pools auto-refund coins if an effect doesn't trigger or the session ends. TikTok Coin Goals fire effects. Geyser launched non-custodial All-or-Nothing crowdfunding on 15 Jan 2026. | crowdcontrol.live/blog/how-crowd-control-coins-work; Geyser blog | The only edge is self-custody of the held pledge. Add these to the counter-evidence list. |
| Crowd Control keeps 20% (a, k) | Corrected | 20% on Coins. Via Bits the streamer gets about 57% of viewer spend. Payout floor $50, paid 30 days after month end. | crowdcontrol.live/twitch | Fix section k. |
| Bits keep about 29% / 43%; payout floors (a, k) | Corrected | About 19-29% when cheered, about 34-43% in extensions, depending on pack and device. Twitch's payout minimum is $50. Since 13 May 2026, Bits are available to eligible streamers globally. | Twitch blog 13 May 2026; Streamlabs | Use ranges. The "exclusion" pain is weaker than claimed. |
| Streamlabs chargeback costs the tip plus $15 (a) | Corrected | $15 on cards (waived if the dispute is won), $20 on PayPal. | streamlabs.com content-hub | Fix the data card. |
| Piñatas are all-pay (a) | Corrected | Contributions are not refunded, but swingers get a consolation emote. The break point is hidden, and badges go to the final hit and the top contributor. | Twitch blog 7 Dec 2026 | Quote this precisely. Never copy the hidden threshold or top-backer rewards with real money. |
| "Interaction Portal" (a) | Corrected | The current name is "Interact Link". | crowdcontrol.live | Rename. |

### Platforms

| Blueprint claim | Verdict | Correct fact | Evidence | Change |
|---|---|---|---|---|
| Twitch simulcast and branded-content rules unverified (l) | Corrected | Twitch ToS s.11: during a simulcast, no third-party service may combine activity from other platforms on the Twitch stream, and nothing may send Twitch viewers to the other live streams. Twitch ToS s.9 requires the Branded Content tool. | legal.twitch.com ToS (12 Aug 2026) | See section 4. |
| Kick and YouTube rules on crypto-funded overlays unverified (l) | Corrected | Neither bans crypto. YouTube branded content must follow Google Ads policy, which prohibits promoting unhosted software wallets. Kick requires "#Ad" in the title plus a verbal disclosure. | support.google.com/adspolicy/answer/14009787; kick.com ToS | See section 4. |
| 18+ attestation; Twitch admits users from 13 (l) | Corrected | Minimum ages: 13 (16 in Australia, or local law) on Twitch, 13 on YouTube and Kick, with parental supervision below 18. | ToS of each platform | Word it "18+ and an adult where you live". Require streamers who receive money to be 18+ too. |
| No crypto wording (p) | Corrected | Disclosures and pay-page terms must still name Fiber/CKB and say that testnet tokens have no value. | P-findings | Carve this out. |

### Founder fit

| Blueprint claim | Verdict | Correct fact | Change |
|---|---|---|---|
| Recruit the community lead first; the one gap is credibility (b, m) | Corrected | The founder is that person. The gap is Fiber/Rust depth and cover for hub operations while the founder is live. | The first hire is the Fiber/Rust reliability engineer. |
| Demo cold open: "$10 in 3:00", 23 pledges (i) | **Refuted** for the founder's channel | Under 10 viewers cannot produce it. | Use the shot list in section 6. |
| Streamer confirms the regulars (j) | Corrected | For streamer #0 this is self-certification. | Use Twitch `followed_at` (needs `moderator:read:followers`), and only follows that predate the project. |
| Raids carry viewers across (b) | Corrected | In practice only on Twitch. Kick's raid button needs ≥5 viewers (third-party source). | Run "Crowdcue night" on Twitch only. |
| The VTS README integrations table accepts PRs (b) | Corrected | That table lists developer examples. The user-facing plugin list is the wiki Plugins page, added via Discord. | Ask on Discord. |
| Capped mainnet CKB stream (wow 12) vs the phase-2 gate (n) | Contradiction | | Keep it as one optional capped stream on the founder's channel, after the testnet drills pass. Apply the phase-2 gate to opening mainnet to others. |

---

## 2. Revised Fiber parameters

All numbers are 0x-hex strings. `expiry` is in seconds. `final_expiry_delta`, `tlc_expiry_limit` and the hint's `tlc_expiry_delta` are in milliseconds.

**Invoices (issued by S)**
- **Effect (hold, settled on overlay acknowledgement):** `new_invoice {amount, currency:"Fibt", payment_hash: sha256(P_e), hash_algorithm:"sha256", udt_type_script, allow_trampoline_routing:true, expiry:"0x258", final_expiry_delta:"0xdbba00"}`, where P_e = HMAC-SHA256(seed, "fx" ‖ invoice_id).
- **Pledge:** the same, with P_i = HMAC(seed, goal ‖ i), `expiry` = hex(goal_end + 120 − now) (for example a 3-minute goal is `"0x12c"`), and `final_expiry_delta:"0xa4cb80"`.
- S keeps the seed. fnn deletes receiver preimages after Paid.

**send_payment (V)**
- `{invoice, hop_hints:[{pubkey:H, channel_outpoint:<H→S outpoint from H's list_channels>, fee_rate:"0xc350", tlc_expiry_delta:"0xdbba00"}], max_fee_rate:"0x3c", max_fee_amount: hex(ceil(amount×0.05)+1), tlc_expiry_limit: "0x337f980" (effect, 15 h) or "0x3010b00" (pledge, 14 h)}`.
- The hint's delta must be at least H's `tlc_expiry_delta` on the incoming V↔H channel. Keep 4 h everywhere (`channel.rs` L1959-1967, re-checked).

**Channel opens**

| Channel | Call | Values |
|---|---|---|
| V↔H | V calls `open_channel_with_external_funding` | `public:false` (the default is true), `shutdown_script` = passkey-only lock, `funding_lock_script` = treasury slot. Sign and call `submit_signed_funding_tx` within 300 s. Leave `commitment_delay_epoch` and `tlc_expiry_delta` at their defaults. |
| V↔H | H calls `accept_channel` | `funding_amount`: `"0x2540be400"` (100 CKB, CKB channel) or `"0x0"` (UDT channel, 181 CKB reserve added automatically). `max_tlc_number_in_flight:"0x14"`. |
| H→S (×2) | H calls `open_channel` | `public:false, one_way:true, tlc_fee_proportional_millionths:"0xc350"`. Funding = liquidity + reserve. |
| H→S | S calls `accept_channel` | `funding_amount`: `"0x2540be400"` (CKB) or `"0x0"` (UDT). `max_tlc_number_in_flight:"0x7d"`. The app caps the goals channel at 60 TLCs, counting pledges plus held requests. |

**Reserves and grants**

| Item | CKB channel | UDT channel (32-byte args) |
|---|---|---|
| Reserve per side | 100 CKB | 181 CKB |
| Streamer grant (2 channels + ≥61 CKB change + fees) | ~270 CKB | ~430 CKB |
| Hub capital per viewer | 100 CKB | 181 CKB |
| Hub capital per streamer | 2 × (100 + liquidity) | 2 × (181 CKB + liquidity) |
| Viewer fee reserve, only if the in-page settler ships | ~62 CKB (KeyWay's figure, unverified for Crowdcue) | same |

**Expiry table (k = 1, pinned)**

| Payment | Pinned values | V→H TLC | H→S TLC | Backstops (after the TLC is sent) |
|---|---|---|---|---|
| Effect | final 4 h / limit 15 h | 12 h | 8 h | **App:** cancels if no acknowledgement within 10 s. **S node:** fails the held TLC at about 5 h 19 m. **H:** force-closes the effects channel at about 5 h 20 m. **H vs V:** if V vanished after S settled, H force-closes V↔H at about 9 h 19 m. **V:** if H is unresponsive, V force-closes at about 9 h 20 m. |
| Pledge | final 3 h / limit 14 h | 11 h | 7 h | **App:** cancels at goal end (≤30 min). **S node:** fails the held TLC at about 4 h 19 m. **H:** force-closes the goals channel at about 4 h 20 m. **H vs V:** settled pledger absent, H force-closes V↔H at about 8 h 19 m. **V:** H unresponsive, V force-closes at about 8 h 20 m. |

- Limits that keep k = 1: effects 12 h ≤ L < 20 h, pledges 11 h ≤ L < 19 h.
- S cancels any pledge whose incoming expiry is later than now + 8 h.
- S's auto-fail comes only about 60 s before H's force-close (`channel.rs` L3896-4025, re-checked). The agent must cancel promptly, and on restart must cancel every Received invoice that is past its window.
- After a force-close:
  - balances unlock after about 4 h (1 epoch, which varies);
  - a TLC claimable with a preimage unlocks after 1/3 of the delay;
  - an expired TLC unlocks after 2/3 of the delay and after its own expiry;
  - funds move only when a watchtower settles them, and they go to that watchtower's key.

**Goal resolution strings**
- Settle only pledges in Received. Cancel every other pledge.
- Treat these responses as terminal outcomes:
  - "Invoice is already paid"
  - "Invoice is already cancelled"
  - "Invoice is still open"
  - "Invoice is already expired"
  - "invoice can not be canceled, current status: Paid"
  - "invoice can not be canceled, current status: Cancelled"
  - "invoice can not be canceled because payment preimage already exists"

**H config**
```yaml
fiber:
  announced_addrs: []
  announce_listening_addr: false
  auto_announce_node: false
  announce_node_interval_seconds: 0   # what 0 does is unverified; the first two keys are what stop announcement
  bootnode_addrs: []
  min_outbound_peers: 0
  sync_network_graph: false
  max_inbound_peers: 512
  pending_channels_number_limit: 300   # default 100 counts all pending opens
  auto_accept_channel_ckb_funding_amount: 0
  store_sync_writes: true
  peer_message_policy: {...}           # config file only; values from spike 14; set the same on S
rpc:
  listening_addr: 127.0.0.1:8227
  enabled_modules: "cch,channel,graph,payment,info,invoice,peer,watchtower,pubsub"
ckb:
  udt_whitelist: [test-USD {script, cell_deps}]   # no auto_accept_amount
```

**S config:** the same no-announce key set, `bootnode_addrs: [H]`, the same modules, `store_sync_writes: true`, built-in watchtower on (the default).

**V config (fiber-js YAML):** `fiber.bootnode_addrs: [/dns4/<hub>/tcp/443/wss/p2p/<H>]`, `announce_listening_addr: false`, test-USD in `ckb.udt_whitelist`, and `standalone_watchtower_rpc_url` per section 3.4.

**Relay:** one RPC queue of at most 20 concurrent calls; at most 4 VTS-hotkey effects/s per streamer; at most 2 taps/s per viewer.

---

## 3. Architecture changes

1. **Effects become hold invoices settled on overlay acknowledgement.**
   - Flow: Received → the agent pushes "fire" → the overlay calls VTS → the overlay acknowledges → `settle_invoice`.
   - A VTS error, a full queue or no acknowledgement within 10 s → `cancel_invoice`, and the viewer sees "not charged".
   - Why: on a one-way channel S cannot refund, so this is the only way to never charge for an effect that didn't fire. It also makes the "Fired" state exactly true.
   - Former wow item 10 becomes core.
2. **Fee and health gating.**
   - The 5% fee is fixed at open, and a private channel cannot be disabled.
   - Health gating means S stops issuing invoices and the relay stops handing out hints.
   - To change the fee, open a new channel and stop hinting the old one.
3. **Streamer funding.** Grant about 270 or 430 CKB per streamer (spike 2). Two H→S channels are not link redundancy, so say so.
4. **Viewer force-close recovery (new component).**
   - W is the only holder of a viewer's settlement key once IndexedDB is gone, so W stays. It is disclosed as a custodian on the force-close path only.
   - W runs fnn behind a WSS proxy that:
     - forwards only `create_watch_channel` and the `update_*` calls;
     - blocks `remove_watch_channel` from the public (W prunes closed channels itself);
     - maps a secret in each viewer's URL to a Biscuit token.
   - A sweep-back job pays each settled viewer share, minus fee, to that viewer's passkey-derived address and logs it publicly.
   - Health-check W before `start()`, because if W is down, `start()` fails. Restart the node when the page becomes visible again, because a dropped socket stops updates reaching W.
   - Optional: an in-page settler (KeyWay pattern) for viewers who are online.
   - Cap viewer balances at the session budget.
   - Rewrite the "non-custodial" claim as: "non-custodial in normal operation; force-closed balances are recovered by the operator's watchtower and returned automatically".
5. **Idle-channel policy.**
   - H cooperatively closes a viewer channel at 5 days or less while the viewer is online.
   - Channels whose peer has not returned are force-closed by H at 7 days and recovered through W.
6. **#1791 handling.**
   - Sticky disconnect from the viewer's side: `disconnectPeer(H)` on hidden or `pagehide`, `connectPeer(H)` on visible.
   - H-side disconnect on a stale heartbeat is a second line.
   - Remove Wake Lock.
7. **Pay page.**
   - Headers: COOP `same-origin`, COEP `require-corp`, CSP `worker-src blob:`.
   - Fiber runs on the main thread.
   - Detect Android in-app WebViews (no SharedArrayBuffer, no PRF) and show "open in Chrome".
   - Web Locks with `ifAvailable`, plus a BroadcastChannel handshake so the old tab calls `fiber.stop()` before a new tab steals the lock.
   - No popups.
8. **OBS: the browser source is the only local bridge.**
   - It keeps an outbound WSS connection to S's agent.
   - It talks to VTS on `ws://localhost:8001` and to Streamer.bot on `ws://127.0.0.1:8080`. Streamer.bot `Subscribe` (chat claim codes) and `DoAction` (OBS and T.I.T.S. effects) are verified in its docs.
   - Nothing on the PC listens to the internet.
   - Pin OBS ≥ 33.0.2. Forbid "Shutdown source when not visible" and "Refresh when scene becomes active".
   - Feed `window.obsstudio` visibility events into health gating.
   - Fallback if OBS removes the loopback allowance: Streamer.bot's WebSocket Client connecting out to S (unverified).
9. **Goal settlement.**
   - The engine settles only Received pledges and cancels everything else, matching on message strings.
   - The agent cancels everything at goal end and on restart reconciliation, because of the one-minute race.
10. **Route and receipt display** are built from the invoice, the hint and H's `list_channels`.

---

## 4. Platform posture

**Twitch: allowed, with conditions.**
- No ToS clause bars an external pay page plus an OBS overlay (s.12, s.16, Monetized Streamer Agreement).
- A Twitch Extension is not possible: Extension Guidelines 5.2 and 4.6.3.
- On a simulcast (s.11):
  - attribution by Crowdcue handle only, with no YouTube or Kick names, badges or "via" labels;
  - no other-platform chat relayed onto the stream;
  - the QR code, `!cue` reply and lobby never link to the YouTube or Kick live streams;
  - the bot runs on Twitch too.
- The founder's own Crowdcue streams, and any pilot who receives anything from us, use the Branded Content tool plus a verbal disclosure (s.9).
- No Twitch logos, and no "approved" or "compliant" claims.
- The Feb 2026 relief on combined chat is unwritten and secondhand. Re-check s.11 before the demo, because the CEO changes in January 2027.

**YouTube: allowed.**
- Simulstreaming is officially supported.
- Incentivised pilots are branded content under Google Ads rules. On stream, say "pay for effects", never "set up a wallet" or "hold CKB".
- Live-chat links are not clickable on vertical streams, so keep the QR code and a short URL.

**Kick: allowed.**
- If the founder is a Kick Partner, the Multistream toggle is mandatory, with a 50% cut to Kick Partner Program earnings.
- Incentivised streams carry "#Ad" in the title plus a verbal disclosure.
- Bots use the official Public API.
- Streamer.bot's Kick support depends on its cloud relay.

**Hard constraints on all three:**
- A goal's only condition is a visible, fixed target in a fixed window.
- No hidden or random thresholds, no random effects, no draws.
- No reward of value to backers.
- Released money never moves to anyone.
- Sponsored taps go to every new viewer on the same terms and are never conditioned on follows, subscriptions or likes.
- Rename paid polls to "paid vote: you're charged only if your option is picked".
- Never use: bet, odds, win, payout, pot, jackpot.

**Pitch wording:** "Crowdcue runs outside the streaming platforms, as an OBS browser source on the streamer's PC and a pay page viewers open from a QR code or a !cue chat command, the same pattern as tip pages and alert overlays. It is not a Twitch Extension and never touches Bits. On a simulcast it shows only Crowdcue handles, never chat or alerts from other platforms. Goals and votes are not gambling: there is no element of chance, no participant can win anything, and a missed goal releases every pledge uncharged. Funding is limited to adults (18+). Pilot streams run on testnet and carry each platform's sponsored-content disclosure where we gave the streamer anything; the builder's own streams are disclosed as such. Platform rules were checked on 9 Dec 2026 against Twitch's Terms of Service (s.9, s.11) and Extension Guidelines (5.2), YouTube's External links, Regulated goods and Branded Content policies, and Kick's Community Guidelines (Guideline 11)."

---

## 5. Competition update

**New hits**

| Where | Name | What it does | Relevance |
|---|---|---|---|
| Fiber/CKB | Fiber Link | Custodial cross-community tipping, Community Fund DAO $20k; RetricSu debated it in the thread | Judges know it |
| Fiber/CKB | FiberTap; Backr; Fiber Audio Player; CrowdCell; DripFund | Tipping widget, creator memberships, a Fiber audio player, L1 all-or-nothing crowdfunding | Creator and crowdfunding prior art |
| Fiber/CKB | Trickle; FiberPass; Clasp | Approve-once budgets (Clasp won the Infrastructure Hackathon) | Cite or reuse for the budget meter |
| Fiber/CKB | BidLock | Same mechanic as Gavel, still mocked | Gavel only |
| Fiber/CKB | toastmanAu outlet | Pi-plus-fnn pay-per-use outlet | Kibblecast only |
| Off Fiber | Crowd Control | Refundable coin pools, TikTok Coin Goals, Global Coins, VNyan built-in, VTS via tuberyeets | Contests the VTuber beachhead |
| Off Fiber | Twitch Custom Power-ups | Native paid effects | The most direct native competitor |
| Off Fiber | LNbits StreamerCopilot | Paid invoice → webhook plus OBS animation, since 2023 | Lightning prior art for effects |
| Off Fiber | zap.stream / NIP-75 | Zap goals: a tally only, nothing held, all-pay | Lightning prior art for goals |
| Off Fiber | Zap Alerts | 11 OBS widgets, all-pay poll and auction, settles to the streamer's wallet, no chargebacks | Closest Lightning analogue |
| Off Fiber | Alby Hub / NWC | Hold invoices plus per-app budgets | Approve-once exists on Lightning |
| Off Fiber | Fountain / Helipad | Paid boosts on live shows | Low uptake: a caution |
| Off Fiber | Geyser AON | Non-custodial all-or-nothing crowdfunding | Refundability has some value |

**Positioning.** Do not claim any of these as new:
- per-invoice paid effects;
- goal bars;
- no chargebacks or payout floor;
- settling to the streamer's own wallet;
- approve-once budgets;
- hold invoices;
- one balance that works across creators.

Claim only these:
1. A pledge stays locked in the viewer's own channel and a miss releases it as money, not a coin credit. This answers Crowd Control pools.
2. Goals are refundable. A NIP-75 or Zap Alerts goal keeps the money when it misses.
3. You are charged only when the effect actually fires (hold settled on acknowledgement). Crowd Control refunds custodial coins instead.
4. Per-effect buttons with cooldowns and a per-viewer budget enforced by the viewer's own node. This answers Copilot's amount thresholds.
5. Fiber-specific: stable-unit UDT channels end to end (testnet only), a passkey browser node the app controls, and CKB L1.

State plainly that the refundable-pool design could be ported to Lightning through NWC hold invoices. Before claiming a stable-unit advantage, check whether Taproot Assets stablecoins are routable on Lightning today (unverified).

---

## 6. Founder-fit changes

**Pilot**
- S0 runs on a VPS in the founder's name, on a different provider from H, deployed with the same template pilots will use.
- The streaming PC holds no keys.
- The dashboard is stream-safe: it masks RPC and Biscuit tokens and the pledge seed. A leaked seed lets anyone derive every pledge preimage.
- Operator jobs are automated, with pager alerts.
- `!cue` claim codes: the viewer types `!cue 7KQ2` in any chat, and the overlay's Streamer.bot subscription forwards it to S0. Mirrored Shared Chat messages are ignored.
- Report glass-to-glass delay per platform separately from tap-to-overlay latency.

**Supply**
- 5-6 pilot streamers from warm contacts in the Streamer.bot and VTS Discords.
- "Crowdcue night" back-to-back streams with raids, on Twitch only.
- Co-streams without joint goals.
- A separate Nervos community stream, which is also where the capped mainnet stream runs.
- Dev streams never count as users.

**Rules for reporting**
- Goal target ≈ 60% of the summed budgets of viewers connected when the goal opens, with a 2-3 minute window, published in advance.
- Write "x of y" whenever n is under 20.
- Flag the founder's row as builder-operated.
- Exclude the team and alt accounts.
- Show the synthetic load panel separately.

**Demo (3:45)**

| Time | Shot |
|---|---|
| 0:00-0:15 | A real miss on the founder's stream ("Hat rain $3.00 in 2:00" stops at $2.10, 4 pledgers, released) |
| 0:15-0:35 | The founder's three-platform pain, a pilot streamer's clip, the corrected data card |
| 0:35-1:00 | Onboarding on a labelled second device, including the claim code |
| 1:00-1:35 | Cross-platform taps with neutral attribution, route and fee, latency card |
| 1:35-2:05 | A hit on the founder's stream, captioned "streamer = operator", then 5 s of a pilot's independent hit |
| 2:05-2:45 | Drills on the founder's channel: tab hide, agent kill, hub restart; force-close count |
| 2:45-3:15 | Pilot clips and the x-of-y table |
| 3:15-3:37 | Proof |
| 3:37-3:45 | Team |

**Effects order**
1. Goal bar and alerts
2. VTS hotkeys and expressions
3. Item throw, built from ItemLoad, ItemMove and `add`-mode parameter injection (VTS has no throw request)
4. Boss-mode post-processing
5. OBS-level effects through Streamer.bot
6. TTS charged only if read (hold invoice, moderated)
7. Requests charged only if played (owned or licensed music only; rights unverified)
8. Game hook, last

**Validation and team**
- The founder's own letters of intent and "would use again" answers don't count.
- Switch triggers 1, 2 and 4 count external streamers only.
- First hire: Fiber/Rust reliability engineer. Second: the founder's own Live2D artist or rigger.

---

## 7. Day-1 spikes (final order)

| # | Spike | Pass | Fallback |
|---|---|---|---|
| 1 | Hop-hinted V→H→S over a private one-way H→S channel opened with fee `0xc350`; hint `fee_rate 0xc350`, delta `0xdbba00`. Untested upstream. | 50/50 succeed; `dry_run` fee = ceil(5%) | Private two-way H↔S channel, fee still set at open |
| 2 | S funding floor: S accepts both H→S channels (CKB and UDT); measure the exact CKB needed | Both channels ChannelReady with ≤270 CKB (CKB) or ≤430 CKB (UDT) | One shared channel per streamer, or CKB-only |
| 3 | Viewer force-close recovery: H force-closes with V's tab closed and IndexedDB wiped → W behind the proxy settles → sweep-back to the passkey address. Also: W down at `start()`, W socket dropped mid-session. | Full balance arrives at the passkey address with no manual step | In-page settler for the online case, plus a disclosed manual operator recovery. Keep budgets small. |
| 4 | Hold-on-acknowledgement effects, including forced VTS failures and a full queue | Adds ≤300 ms p50; 0 charged-but-not-fired in 500 taps | Paid-based effects, with "may be charged without firing" disclosed |
| 5 | OBS 33.0.3 on Windows and macOS: https overlay reaches VTS 8001 and Streamer.bot 8080 (Subscribe, DoAction); VTS token survives restart; `crossOriginIsolated` in a source and a dock | All true on both operating systems | Streamer.bot WebSocket Client connecting out to S. The dock receiver is only for trigger 2. |
| 6 | PRF passkeys: Chrome + Google Password Manager on Windows 10/11, macOS Safari, iOS Safari, Android Chrome, hybrid QR | Same 32 bytes on create→get and on a second device | "Use your phone" path; per-device key with export |
| 7 | 10 concurrent treasury-funded opens (`public:false`, 300 s signing window, raised pending limit) | No collisions; ChannelReady p50/p95 | Serialise the opens |
| 8 | #1791: 100 app switches on iOS Safari and Android Chrome with the viewer-side sticky disconnect | Force-close rate decides the phone scope | Desktop-only |
| 9 | Streamer link cut for 20 s, plus a forced admission overflow | Measured: both channels drop together; force-close count | Raise limits further; quiescence before stopping |
| 10 | `subscribe_store_changes` vs the 2 s sweep, with the full module list | Loss and latency measured | Sweep only |
| 11 | 60 held pledges: settle-all, cancel-all, error strings, expiry table, the one-minute race (cfg(test) plus one overnight run at release timings) | Expiry table confirmed; 0 stuck pledges | Shorter windows; cancel earlier |
| 12 | Test-USD xUDT without flags (32-byte args) on H, S and V; reserve measured | 181 CKB; `max_fee_rate 0x3c` works | CKB with a fixed display rate |
| 13 | Chat claim codes on Twitch, YouTube and Kick through Streamer.bot | 3/3 platforms bind within 5 s | QR only; unlinked payers shown as "a viewer" |
| 14 | WAN load with 50 headless nodes; tuned `peer_message_policy`; VTS hotkey rate at the streamer's fps | Published curves; final relay caps | Lower caps |

Old spike 2 (empty wallet) and old spike 9 (CORS and tokens) are replaced. Old spike 10 is amended.

---

## 8. Residual risks raised by verification

- **Custody on the force-close path.** W receives viewers' settlement keys and their settled funds. The regulatory "non-custodial" line needs this qualifier, and possibly counsel's view.
- **Losing IndexedDB loses the channel.** The viewer cannot close cooperatively. Recovery depends entirely on W having received every update, and a dropped wasm socket loses updates.
- **Fragile hub-to-streamer link.** There is one H↔S session, every rate violation disconnects it, and #1791 is still open. One link event can force-close both H→S channels. The ~36/s throughput figure is not measured on 0.10.1.
- **OBS loopback could disappear.** The allowance is explicitly temporary upstream, and a future OBS update could cut the overlay off from VTS.
- **One-minute race.** About 60 s separate S's auto-fail from H's force-close, so the agent's cancel discipline is safety-critical.
- **PRF gaps.** Windows 10, Firefox Android and in-app WebViews lack it. Changing the pay-page domain orphans every derived key.
- **Phones.** fiber-js loads 16.6 MB and allocates about 100 MiB of SharedArrayBuffer by default.
- **Twitch policy.** Enforcement of s.11 on cross-platform goal totals is unclear, and the CEO changes in January 2027.
- **YouTube branded content.** Any pitch to "set up a wallet" breaches Google Ads policy on unhosted wallets.
- **Competition.** Crowd Control already offers refundable pools and has VTuber integrations. Twitch Custom Power-ups are native. Lightning could copy refundable goals through NWC.
- **The stable-unit claim** may not hold if Lightning stablecoins are live (unverified). Willingness to pay is still unproven on testnet.
- **Streamer.bot.** Kick support depends on its cloud relay, and macOS support is experimental.
- **Private rivals.** CKBoost submissions could not be read.

**Process note:** the crowding agent wrote two files despite the read-only rule: `/private/tmp/claude-501/s/758322455923/scratchpad/e1_repos.txt` and a Playwright snapshot under `.playwright-mcp/`. Nothing from Playwright was used as evidence. I wrote no files.

Inputs: `/private/tmp/claude-501/s/758322455923/scratchpad/decision.md` and `/private/tmp/claude-501/-Users-oluwademilade-Desktop-Nervos/41570482-13ab-41ce-b5b8-c640791b37b7/tasks/wiyvv92l7.output`.