# Research brief (workflow 1, 9 Dec 2026)

# Research Brief: choosing a 1st-place Fiber product

*Synthesised 9 Dec 2026 from seven research reports plus gap-fill corrections (corrections override); no new research. Deadline: Fri 18 Dec 23:59 UTC, no extensions ([announcement](https://talk.nervos.org/t/11371)).*

**Bottom line.** Fiber is demoable on testnet with stable fnn v0.10.1, fiber-js 0.10.1 and a self-run hub; mainnet has 29 channels and no stablecoin. The obvious patterns are crowded. The publicly uncontested, evidence-backed space is live audience interaction (pay-per-effect, all-or-nothing crowd goals, request-or-refund), where Fiber mechanics (sub-second invoices, hold invoices, many-to-one routing) are the product. The likely judges, Fiber engineers, reward one closed, measured, honestly mocked loop.

## 1. Fiber reality check

**Maturity.** Stable: fnn v0.10.1, 13 Nov 2026 ([release](https://github.com/nervosnetwork/fiber/releases/tag/v0.10.1)). v0.11.0-rc2 (2 Dec) adds Hosted LSP but says "Do not use it on mainnet"; RPC and LSP APIs may change between RCs ([rc2](https://github.com/nervosnetwork/fiber/releases/tag/v0.11.0-rc2)). The Fiber team calls it "still in the process of maturing" ([AMA](https://talk.nervos.org/t/10294)).

**Network (9 Dec).** Mainnet: 42 nodes, 29 channels, CKB only, 28,746 CKB liquidity, about $38 at $0.001326/CKB ([dashboard](https://api-dashboard.fiber.channel/analysis_hourly?net=mainnet), [CoinGecko](https://api.coingecko.com/api/v3/coins/nervos-network)). Testnet: 720 nodes; open channels 1,534 CKB, 120 RUSD, 90 USDI, 16 cWBTC ([by-state](https://api-dashboard.fiber.channel/channel_count_by_state?net=testnet)). USDI is being shut down and public mainnet nodes hold none, so "UDT channels cannot be created at this time" ([network-nodes](https://github.com/nervosnetwork/fiber/blob/develop/docs/network-nodes.md), [t/10417](https://talk.nervos.org/t/10417)).

**Testnet stablecoins.** The RUSD faucet is broken; quake: "mint your own test UDT" ([#1826](https://github.com/nervosnetwork/fiber/issues/1826)). The cWBTC faucet gives 100 per request, 600 s cooldown ([faucet](https://faucet-cwbtc.ckb.dev/api/info)). Public nodes bottle and bracer auto-accept RUSD/WBTC/cWBTC channels of 10+ tokens ([udt_infos](https://api-dashboard.fiber.channel/node_udt_infos?node_id=0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71&net=testnet)). UDT channels reserve 185 CKB per side, use raw base units, and need the token whitelisted on both peers ([guide](https://www.fiber.world/docs/quick-start/transfer-stablecoin)). Most dependable USD demo: a self-minted test xUDT on your own nodes (public nodes won't route it), declared as mocked.

**Verified primitives** ([RPC](https://github.com/nervosnetwork/fiber/blob/develop/crates/fiber-lib/src/rpc/README.md)):
- One-way channels: payer funds everything, always private, built for "streaming, merchant receiving" ([docs](https://www.fiber.world/docs/concept/channels/unidirectional-channel)). External funding lets a JoyID/CCC wallet sign the funding tx ([external-funding](https://github.com/nervosnetwork/fiber/blob/develop/docs/external-funding.md)).
- Hold invoices (hash only, then settle or cancel); invoice amounts are mandatory, so tips use keysend.
- send_payment: keysend, custom_records (≤2 KB), fee caps, MPP (≤24 parts), trampoline (≤5 hops), hop hints, dry_run; success returns the preimage as proof.
- No base fee; default 0.1% per hop; 1-shannon minimum ([config.rs](https://github.com/nervosnetwork/fiber/blob/develop/crates/fiber-lib/src/fiber/config.rs)). Biscuit auth is mandatory on public RPC ([biscuit](https://github.com/nervosnetwork/fiber/blob/develop/docs/biscuit-auth.md)).
- Speed: 500/500 browser→hub→browser payments, 290 ms median, 315 ms p95, LAN hub ([LessonFare](https://github.com/GeiserX/lessonfare/blob/main/docs/fiber.md)); core team 158–165 TPS on A→B→C with 10 channels per hop ([#1814](https://github.com/nervosnetwork/fiber/issues/1814)). The README's "~20 ms" is marketing.

**Limits that shape design.**
- **Receivers cannot read keysend custom_records or list received payments** through any native or WASM RPC ([wasm api](https://github.com/nervosnetwork/fiber/blob/develop/crates/fiber-wasm/src/api.rs)). Credit an action only through an invoice the receiver issued, polled with get_invoice (LessonFare's per-tick pattern). No push events exist: poll everything.
- **Hold invoices** stay held until the earlier of invoice expiry and TLC expiry; final expiry must be 16 h–14 days; the 120 s timeout applies only to MPP parts. Multi-payer pools are app-level (one hold invoice per payer); 125 TLCs in flight per channel; a crashed receiver can lock payers' funds for 16 h or more ([channel.rs](https://github.com/nervosnetwork/fiber/blob/v0.10.1/crates/fiber-lib/src/fiber/channel.rs)).
- **Onboarding:** 100 CKB reserve per side (185 for UDT); fund 200+ CKB to a default node, 500+ to public nodes; 4 confirmations; a new user waits 120–140 s from passkey to first payment, a returning one about 6 s ([LessonFare](https://github.com/GeiserX/lessonfare/blob/main/docs/fiber.md)). No splicing or top-ups; Loop In/Out is roadmap ([#1541](https://github.com/nervosnetwork/fiber/issues/1541)).
- **Reliability:** a 14–30 s disconnect mid-update can force-close a channel, and sleeping tabs trigger it ([#1791](https://github.com/nervosnetwork/fiber/issues/1791)); force-close locks funds about 4 h ([JS SDK](https://www.fiber.world/docs/build/sdk/js)); the browser build has no watchtower, so browser users trust the hub ([KeyWay](https://github.com/officialcmg/ckb-keyway)).
- **Hub ceilings:** 16 inbound peers by default; about 36 payments/s per peer link from ~200 msg/s admission, configurable ([#1615](https://github.com/nervosnetwork/fiber/issues/1615), [#1617](https://github.com/nervosnetwork/fiber/pull/1617)); routing abandons a channel after ~90 concurrent pending payments ([Chest Hunt](https://github.com/Akane-CN/chest-hunt)); HTTP 429 above ~100 concurrent RPC calls ([#1742](https://github.com/nervosnetwork/fiber/issues/1742)).
- **Browser node:** edge-only (no inbound, no WASM-to-WASM channels), needs COOP/COEP and WSS bootnodes; mainnet bootnodes are TCP-only, so a mainnet browser pilot needs your own WSS node ([fiber-js](https://github.com/nervosnetwork/fiber/blob/develop/fiber-js/README.md)).
- **Versions:** 0.10 cannot open channels with older peers ([v0.10.0](https://github.com/nervosnetwork/fiber/releases/tag/v0.10.0)); mixing rc1 and 0.10.1 force-closed a channel (fix likely in rc2) ([#1796](https://github.com/nervosnetwork/fiber/issues/1796)); public nodes' versions are unknown, so run demo-critical flows on your own same-version nodes.
- **Hosted LSP (RC only):** the wallet keeps channel-signing keys; offline receive is buffered until the earliest of 24 h (cap 7 days), invoice expiry or TLC deadline; no JIT channels; hosted invoices reject MPP; payers must run v0.11; LSP auto-accept leaves zero spendable, so the operator funds inbound ([lsp.md](https://github.com/nervosnetwork/fiber/blob/develop/docs/lsp.md), [t/11408](https://talk.nervos.org/t/11408)). Measured 1.6–7.3 s per payment ([t/11068](https://talk.nervos.org/t/11068)); a debug rc2 build degraded to 75 s p50 signing over 4 h ([#1834](https://github.com/nervosnetwork/fiber/issues/1834)). SDKs target different RCs (fiber-lsp-sdk 0.1.1 and @fiber-pay/lsp: rc1; @peersyst alpha: rc2). No organiser LSP exists; Cellula's testnet LSP2 is a fork and its mainnet Nucleus was closed to new wallets on 6 Dec ([t/11089](https://talk.nervos.org/t/11089)).

**Feasibility verdicts (testnet unless noted)**

|Pattern|Verdict|
|---|---|
|Browser payer, self-custodial, own hub|Works now; 2–3 min first channel; hub trusted|
|Credit a specific action ("payment = command")|Works via one invoice per action (~0.3 s); not via keysend custom_records|
|Streaming for 30+ min|Works at ~1 payment/s; prefund (no top-up); batch per-token billing|
|Conditional settle/refund; all-or-nothing multi-payer goals|Works app-level with hold invoices, minutes to days|
|HTTP 402|App-level L402 works; native x402 ([#1301](https://github.com/nervosnetwork/fiber/pull/1301)) unmerged|
|USD-denominated UX|Testnet only (self-minted xUDT, cWBTC)|
|Mobile or offline receive|Effort: self-run v0.11 LSP, payers on v0.11; native mobile infeasible ([fiber-ffi](https://www.fiber.world/docs/build/ffi/ffi-user-guide) pinned to 0.9.0-rc2)|
|Split one payment to N recipients|Hub orchestration; no atomic MPP|
|Lightning in/out|Heavy: self-run FNN+LND+cWBTC hub|
|CKB asset (Spore/DOB) for a Fiber payment, atomically|Plausible with existing CKB HTLC locks ([CKB-HTLC](https://github.com/yuqiliu617/CKB-HTLC), [htlc-swap](https://github.com/LusoCryptoLabs/ckb-htlc-swap)); unverified|
|One-way channel paying a third party via the hub|Code suggests yes, undocumented: test on day 1|

**Reusable components (9 Dec).** Current: fnn 0.10.1 Docker images, fiber-js 0.10.1 ([npm](https://registry.npmjs.org/@nervosnetwork/fiber-js)), @ckb-keyway/react 0.2.16 (MIT; hosted mode keeps node keys on KeyWay servers; testnet only) ([npm](https://registry.npmjs.org/@ckb-keyway/react)). Override needed: @fiber-pay/sdk and react 0.3.3 declare fiber-js ~0.9.1 ([npm](https://registry.npmjs.org/@fiber-pay/sdk)). Stale: fiber-checkout, showcase demos (0.7–0.8), @ckb-ccc/fiber (canary). MIT infra winners (Clasp, fiber-forge, Fiber Test Lab, Lightr, Fiber LSP Kit) are reusable; FiberGuard Session is unlicensed ([results](https://talk.nervos.org/t/10671)). Pudge faucet: 300k CKB per address per month ([faucet](https://faucet.nervos.org/)).

## 2. What already exists, and crowding

**Ecosystem prior art.** The 35-project [showcase](https://www.fiber.world/showcase) already has a per-second podcast (RetricSu), L402 blog, Fiber Chat (chenyukang), tipping, checkout, EV charging, POS, two micropayment games, Fiber Game and Fiber Escrow (quake) and seven agent-payment projects. Outside it: MeterNet (Wi-Fi), FiberVPN, PagePay, Twine, Dular, Cellula (checkout, paid HTTP, LSP), ckb-on-ramp and CKBolt (Lightning↔Fiber), FiberSplit, QuotaCell, CrowdCell (L1 all-or-nothing), FiberTap ([t/11041](https://talk.nervos.org/t/11041), [t/10609](https://talk.nervos.org/t/10609)).

**This hackathon's visible entries** (about 20 public repos created 29 Nov–8 Dec):

|Cluster|Entries|
|---|---|
|Per-second live sessions|[LessonFare](https://github.com/GeiserX/lessonfare) (hosted, captioned video, outage tests), [Sesh](https://github.com/cyberhooman/sesh) (pilot planned with 5 MLBB coaches), PulseDesk, StreamHire, PayPerSecond|
|HTTP-402/AI metering|FiberTap, fiber-ai-meter, fiber-meter, FiberStream Pay, FotoLista, Blitz|
|SEA remittance, paylinks, POS|Nyebrang, KirimKilat, KirimFiber, fiber-paylink, FiberTill|
|P2P cash desks|[Kasa](https://github.com/danielamodu/kasa) (3 nodes, 25 benchmarked hold-invoice cycles), Twine, Oppalix|
|Pay-to-unlock|8+ repos from the CKBoost #8 tutorial quest ([example](https://github.com/Obiajulu-gif/ckb-fiber-paywall-demo))|
|Work/escrow|[Serio](https://github.com/solutiono1/serio) ("No mock data"), Oru|
|Games/events|BeatMe, Chest Hunt (newcomer payouts, own LSP module), [PayMOD](https://github.com/DegenerateAlchemist/paymod) (Spore gear), ZeroBreak|

**Forecast.** 109 registrations; last edition about 100 participants produced 66 submissions, so expect roughly 40–70 (low-confidence extrapolation) ([roundup](https://talk.nervos.org/t/10561)). The CKBA opportunity map already calls generic metering and receipt-based paid access "reuse now" commodities ([map](https://talk.nervos.org/t/10665)). Publicly uncontested: live-stream audience interaction (no entry or showcase project; private entries unknown) and social/community payments (no entry, but L1 and Fiber prior art). PagePay, PayMOD and FiberStream Pay filed Spark grants mid-hackathon, testing "new projects only" ([t/11430](https://talk.nervos.org/t/11430)).

## 3. Judge preference model

**Who.** No panel or weights published by 9 Dec; nine criteria, one pool ([announcement](https://talk.nervos.org/t/11371)). Prior panels were Fiber core and DevRel engineers (chenyukang, Hanssen, RetricSu, quake, zhangsoledad, xjd) who scored independently on a standard sheet, shortlisted 16 of 66, then tallied each judge's picks; Clasp won because "more judges pointed to" it ([results](https://talk.nervos.org/t/10671)). BlockDev and the BRI/MDI advisors are named only as advisors. So: clear every criterion to reach the shortlist, then be the entry most judges name first.

**Rewarded:** a "complete, demonstrable, and verifiable" closed loop (Clasp); live product, repo, screenshots and video together, with UI "fully optimised for average users" (PactAgent, [t/10173](https://talk.nervos.org/t/10173)); clear mocked/live separation (Fiber LSP Kit); runbooks and tests of "pending/failed/unknown payment states" (FiberNuts, 28/30, [t/10688](https://talk.nervos.org/t/10688)); measured profiling ([t/11068](https://talk.nervos.org/t/11068)). The Spark committee wants apps that give people a reason to transact, "not the seventh payment entry point" ([t/10576](https://talk.nervos.org/t/10576)). RetricSu watches for niche use, creator control and "real cash flow" ([AMA](https://talk.nervos.org/t/10294)); quake wants demos showing "when and why Fiber should be used" ([t/9827](https://talk.nervos.org/t/9827)); Fiber's designer: lead with payment value, hide channels, offer simple and advanced modes ([t/10332](https://talk.nervos.org/t/10332)); chenyukang: focused scope, simple elegant UI, runnable from a fresh checkout, honest README.

**Penalised:** unedited AI text ("easy to spot"); overlap with a more complete project (FiberPass vs Clasp, [t/10679](https://talk.nervos.org/t/10679)); integration without distinct value ([t/10712](https://talk.nervos.org/t/10712)); custodial ledgers that sideline Fiber (Hanssen on Dular, [t/10212](https://talk.nervos.org/t/10212)); checkout with no value loop (Zedify, [t/10751](https://talk.nervos.org/t/10751)).

**VC lens.** Markus Liman (BRI Ventures: payment rails, identity, small businesses): a painful, frequent or costly problem, customer obsession, retention over incentives, TAM/SAM/SOM ([interview](https://thenewscrypto.com/expansion-of-web3-and-blockchain-beyond-existence-bri-ventures-cio-2/)). Alvin Evander (MDI): team, market, solution, monetisation, traction, defensibility, CAC vs LTV, trust and compliance ([investortrust](https://investortrust.id/market/112836/bear-market-jadi-momentum-mdi-ventures-tetap-incar-startup-web3-blockchain-ini-syaratnya)). Both firms' former heads face TaniHub corruption charges, so inflated traction is toxic and small verifiable numbers win ([Katadata](https://katadata.co.id/indepth/telaah/6a1fcbecdfe1a/ancaman-pidana-di-tengah-musim-dingin-startup-indonesia)). The CKBoost quest (1,000 pts; 15 fields including TAM/SAM/SOM, defensibility, PMF "beyond temporary incentives", validation during the hackathon, CAC, regulatory risk) had 0 completions on 9 Dec ([CKBoost](https://ckboost.netlify.app/campaign/0x279c0e333974713deec12ddb210bb787ae07ae54b884cbc141d26fe9f03ca450)). Best Team pays $1,000; post-hackathon support requires a team. The video may show Fiber functions the hosted UI cannot.

**Per-criterion tactics**

|Criterion|Tactic|
|---|---|
|Functional completeness|One loop end to end on your own live testnet nodes; live-vs-mocked table; explorer links for channel opens/closes|
|User flow and experience|Treasury-funded accounts and pre-opened channels hide the 2-minute open; budget once, live meter, session receipt|
|Relevance to Fiber/CKB|A mechanic that dies without Fiber (per-action invoices, hold invoices, many-to-one routing, UDT/CKB assets); a "why not L1, Base USDC or Lightning" section|
|Technical soundness|Idempotency by payment hash, backoff polling, pause on hidden tabs (#1791), cooperative close, RPC pacing, raised hub limits, written trust and failure model|
|User friendliness|Dollar labels, passkeys, channels hidden in simple mode|
|Market viability|Bottom-up SOM from named communities; take rate vs incumbents; CAC including CKB locked per user and hub liquidity|
|Documentation|Team-written README tested from a fresh checkout; benchmark method; runbook|
|Practical usefulness|Users "not created for the demo", reported Dular-style: 30 users, 23 responses, 19/23 would use again ([t/10717](https://talk.nervos.org/t/10717))|
|Further development|Roadmap gated on real dependencies (mainnet stablecoin, LSP release, wallets); named post-hackathon pilot|

Video (3–4 min): a real user's problem in their words; a live two-device flow showing hash, route and fee; one failure and recovery; validation numbers; mocks; team.

## 4. Proven micropayment use cases and lessons

**What stuck.**
- Invisible, dollar-priced settlement. Lightning carried about $1.17B/month over 5.22M payments in Nov 2025 (average $223), but River says gaming and messaging micropayments "did not achieve sustained adoption" ([River](https://bitcoinmagazine.com/news/bitcoins-lightning-network-surpasses)). Félix: over $5B and 1M users, $2.99 flat on WhatsApp, "Neither party handles crypto" ([Tempo](https://tempo.com/customer-stories/felix-pago/)).
- Paying to interact live. Crowd Control: 10M effects, 70K users, 330+ games, 20% cut ([site](https://crowdcontrol.live/)). Twitch launched Custom Power-ups on 19 May 2026 and says "More than a third of viewer spending goes toward Hype Trains" ([Twitch](https://blog.twitch.tv/en/2026/05/19/new-ways-to-turn-your-community-s-participation-into-earnings/)). 68% of TikTok users have tried LIVE gifting ([Ipsos](https://www.tubefilter.com/2025/12/02/tiktok-live-ipsos-virtual-gifting-data-study/)). JOYY live-streaming revenue was $1.53B in FY2025 ([JOYY](https://finviz.com/news/336001/joyy-reports-fourth-quarter-and-full-year-2025-unaudited-financial-results)).
- Paid live human time: Astrotalk ₹1,823 crore FY26 revenue, about 91% from per-minute consultations, profitable ([Inc42](https://inc42.com/buzz/astrotalks-fy26-profit-jumps-10x-to-₹222-cr-revenue-zooms-55-yoy/)).
- Pay-as-you-go: M-KOPA has 10M customers, $600M FY2025 revenue, over 2M payments a day ([M-KOPA](https://www.m-kopa.com/newsroom/m-kopa-marks-15-years-with-10-million-customers-and-record-revenue)).
- Metered machine sessions are standardising, but demand is small: MPP sessions (escrow once, cumulative vouchers, two on-chain txs per session, [MPP](https://mpp.dev/intents/session)) settled about $25k over 115k transactions in their first weeks; x402 did about $15M adjusted over 109.6M transactions to Apr 2026 ([Visa](https://www.visa.com/en-us/thought-leadership/innovation/agentic-payments-from-the-ground-up)), ~90% from ~4,000 wallets ([Defiant](https://thedefiant.io/converge/infrastructure)).

**What failed.** Coil shut in 2023 ([Coyier](https://chriscoyier.net/2024/01/24/what-happened-with-the-web-monetization-api/)). Only about 150k of Blendle's 1M+ users ever paid ([NiemanLab](https://www.niemanlab.org/2023/08/the-poster-child-for-micropayments-for-news-is-getting-out-of-the-micropayments-business/)). Podcast value-for-value streaming draws about 38 senders a day ([PodcastIndex](https://stats.podcastindex.org/v4v)). 75% of Chivo users would not have downloaded it without the $30 bonus, 20% kept using it, and 88% of BTC-selling firms converted to USD ([BFI](https://bfi.uchicago.edu/insight/research-summary/are-cryptocurrencies-currencies-bitcoin-as-legal-tender-in-el-salvador/)). Phoenix, Wallet of Satoshi, Alby and Blink all retreated from custody or the US under regulatory pressure ([Blink](https://www.blink.sv/blog/non-custodial-accounts-in-blink-wallet)). Raiden faded once rollups arrived ([Raiden](https://medium.com/raiden-network/the-state-of-the-raiden-network-9aa4b9a9e2fc)).

**Lessons a Fiber product must apply.**
1. Kill the per-payment decision: approve a capped budget once, meter behind a live meter, refund what is unspent ([Szabo](https://nakamotoinstitute.org/micropayments-and-mental-transaction-costs/)).
2. Show dollars; hide the asset and the channel.
3. Per-action pricing must be the experience itself (interactive, live, two-sided), not a substitute for a bundle.
4. Count retention, not bonus-driven activity.
5. Non-custodial by default, trust model stated.
6. Use flows cheap L1/L2 transfers cannot serve (sub-second, many-to-one, conditional).
7. Ride surfaces people already use (stream overlays, chats).

## 5. Market pains ranked by evidence

1. **Creator rails are expensive, floored, fraud-exposed and exclusionary.** Twitch keeps about 29% (viewers pay $1.40 per 100 Bits, streamers get $1) ([Streamlabs](https://streamlabs.com/content-hub/post/what-are-twitch-bits-worth)); TikTok about 50% (unofficial) ([estimate](https://streamwrapped.com/blog/tiktok-50-percent-cut-explained)); a tip chargeback costs the tip plus $15–20 ([Streamlabs](https://streamlabs.com/content-hub/post/i-received-a-chargeback-what-now)); Stripe does not onboard Nigerian creators and Buy Me a Coffee reportedly excludes Nigeria and Ghana ([report](https://buymeamalt.com/blog/alternative-to-buy-me-a-coffee-nigeria-ghana-africa)). Global, sharpest in Africa. Indonesia probed TikTok LIVE gifts for gambling links in 2025 ([Jakarta Post](https://www.thejakartapost.com/indonesia/2025/08/31/tiktok-says-live-feature-temporarily-suspended-in-indonesia-over-protests.html)), so no cash-out-able gifts there.
2. **Paid live expertise, often in card processors' "high-risk" categories:** Astrotalk (above); Preply keeps 100% of trial lessons, then 33% falling to 18% ([Preply](https://help.preply.com/en/articles/4171383-preply-commission-model)). Strong evidence, crowded here.
3. **Global digital services priced for rich wages.** ChatGPT Plus costs ₦31,500, about 45% of Nigeria's ₦70,000 minimum wage ([Iroko](https://irokodigital.com/blog/chatgpt-price-in-nigeria)); grey markets split it 10 ways for ₦4,999 ([LinkShare](https://www.linkshare.ng/)) or sell "Plus Sharing" for Rp95,000 ([reseller](https://www.literally-apps.id/blog/harga-chatgpt-plus-go-pro-indonesia-2026)). Card access is no longer the pain: Nigerian bank FX limits are now $10k–$40k a quarter ([Nairametrics](https://nairametrics.com/2026/09/07/gtco-firstbank-zenith-bank-others-raise-dollar-spending-limits-as-fx-scarcity-eases/)). Saturated here.
4. **Small and intra-African transfers.** Sending $200 to Sub-Saharan Africa averaged 8.78% in Q1 2025; Senegal→Mali 25.7%, South Africa→Malawi 19.4%, Rwanda→Kenya 17.7%; but Canada→Nigeria is 3.3% ([World Bank via SARB](https://www.resbank.co.za/content/dam/sarb/what-we-do/payments-and-settlements/cross-border-payments-conference/documents/paper-cost-patterns-remittance.pdf)). Nearly 80% of women cross-border traders deal mainly in cash ([UNDP](https://www.undp.org/tanzania/blog/beyond-cash-east-african-cross-border-trade-what-rusumo-proof-concept-will-test)). The most regulated pain.
5. **Metered access habits.** Piso WiFi sells about 12 minutes for ₱1 ([listing](https://www.carousell.ph/p/piso-wifi-vending-machine-238328547/)); Indonesia shut 112 illegal RT/RW Net resellers in 2024 ([Bisnis](https://teknologi.bisnis.com/read/20250101/101/1828070/komdigi-tertibkan-112-rtrw-net-ilegal-sepanjang-2024-mayoritas-di-pulau-jawa)); M-KOPA customers pay KES 50–100 daily. Behaviour is proven; Fiber adds only per-second cutoff.
6. **Fiber's own cold start:** "They could create an invoice, and then nobody could pay it" ([Twine testers](https://talk.nervos.org/t/11375)); Dular users rated reliability lowest (3.39/5) and the founder calls the offline receiver "THE bottleneck" ([Dular](https://talk.nervos.org/t/10717)).

**Not pains:** domestic payments. M-Pesa moved KES 41.7T over 46.4B transactions in FY26 ([Techweez](https://techweez.com/2026/05/07/safaricom-fy26-results/)); QRIS has 59M users and 42M merchants ([QRIS](https://en.wikipedia.org/wiki/QRIS)).

**Demand signals:** crypto transfers under $100 grew 78.4% and domestic P2P stablecoin value 377.7% (Jul 2025–Jun 2026); Nigeria ranks #3 overall and #1 for P2P and cross-border ([Chainalysis](https://www.chainalysis.com/blog/2026-global-crypto-adoption-index/)); the Philippines, Thailand and Vietnam make 14.4% of the world's small P2P transfers ([Chainalysis SEA](https://www.chainalysis.com/blog/central-southeast-asia-oceania-crypto-adoption-2026/)); SEA-6 game spending was $5.63B in 2025 ([Niko](https://gamedevreports.substack.com/p/niko-partners-southeast-asias-gaming)).

## 6. Ramps, regulation, blockers, mitigations

**Ramps.** No usable mainnet stablecoin: USDI supply 207,911 and RUSD 69,138, both with 0 transactions in 24 h ([USDI](https://mainnet-api.explorer.nervos.org/api/v1/xudts/0x7f3fba3fb8d6e000176f7e1ae22e8cd02841dec6a8341dc69aeef46387a20664), [RUSD](https://explorer.nervos.org/xudt/0x71ff665b40ba044b1981ea9a8965189559c8e01e8cdfa34a3cc565e1f870a95c)); the NEAR Intents bridge proposal failed ([biweekly](https://talk.nervos.org/t/9821)). CKB is $0.001326, down 50.6% in a year and up 45.7% in 30 days ([CoinGecko](https://api.coingecko.com/api/v3/coins/nervos-network)): tolerable only for value held seconds. Transak, MoonPay, Ramp and Mercuryo do not list CKB ([Transak](https://api.transak.com/api/v2/currencies/crypto-currencies)); only Alchemy Pay does (2024, buy-only, status unverified). Local-fiat pairs exist only in KRW, IDR, INR and TRY; Indodax CKB/IDR trades about $23k a day with a ~4% price tick ([Indodax](https://indodax.com/api/ticker/ckbidr)). Nigerian, Kenyan and Filipino users must go fiat→USDT P2P→exchange→CKB→channel, and Binance P2P has 0 NGN USDT ads ([Binance](https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search)). A 100 CKB reserve costs about $0.13; acquiring the first CKB is the barrier.

**Regulation** (commercial launch; testnet demos unaffected):
- **Nigeria:** CBN rules (5 Nov 2026) license non-custodial wallet services and payment routing or settlement for people in Nigeria, even offshore; ₦1bn capital; unlicensed activity costs at least ₦100m plus ₦1m a day; crypto-backed stablecoins (RUSD-type) are banned; P2P needs CBN approval and BVN matching; non-transferable, non-cashable loyalty schemes are excluded ([CBN](https://www.cbn.gov.ng/Out/2026/CCD/REGULATIONS%20FOR%20THE%20OPERATIONS%20OF%20NON-SECURITY%20VIRTUAL%20ASSETS%20IN%20NIGERIA.pdf)).
- **Indonesia:** crypto is not a legal means of payment and payment operators may not process it ([BI](https://www.bi.go.id/id/publikasi/ruang-media/news-release/Pages/sp_200418.aspx)); OJK licenses trading only; Law 4/2026 carries up to 10 years in prison for unlicensed operation ([summary](https://achivx.org/regulation/indonesia/)).
- **Philippines:** new VASP licences frozen since 1 Sep 2025 ([BSP](https://www.bsp.gov.ph/Regulations/Issuances/2025/M-2025-031.pdf)); own-account merchants, issuer-only tokens and in-game tokens are excluded ([Circular 1108](https://www.bsp.gov.ph/Regulations/Issuances/2021/1108.pdf)).
- **Kenya:** CBK licenses custodial wallets (KES 150M capital) and payment processors (KES 10M); non-custodial software appears to be outside ([Spencer West](https://www.spencer-west.com/news/kenyas-virtual-asset-service-providers-regulations-2026-regulatory-framework-now-operational/)).
- **EU:** MiCA applies in full; non-custodial software is out of scope (recital not re-verified) ([ESMA](https://www.esma.europa.eu/esmas-activities/digital-finance-and-innovation/markets-crypto-assets-regulation-mica)).
- **Gaming:** India banned real-money online games in Aug 2025 ([TechCrunch](https://techcrunch.com/2025/08/21/as-india-bans-real-money-games-dream-sports-mpl-start-pulling-the-plug)).

**Hard blockers:** promising mainnet stable value; crypto checkout in Indonesian domestic commerce; unlicensed payment, wallet, P2P or remittance services for Nigerians, or RUSD-type tokens there; wagering or entry-fee prize pools; cash-out-able gifts in Indonesia; a new Philippine VASP licence.

**Mitigations:** non-custodial design (browser keys, or an LSP with user-held signing keys), the operator acting as first-party merchant or pure software, and disclosure that a hub able to block or delay payments may meet CBN's "Control" definition; self-minted test-USD declared as a stand-in, with a configurable token list; closed-loop, non-transferable credits where open transfer isn't essential; per-country feature switches; named licensed partners (Indodax; Coins.ph, PDAX or Maya; CBK-licensed processors) with fiat legs mocked; pilot in Kenya, the Philippines or EU-style markets first, Nigeria only with a partner, Indonesia rupiah-only.

## 7. Fiber's unfair advantages, and where it has none

|Versus|Fiber's edge|No edge|
|---|---|---|
|Cards, platform currencies|Sub-cent amounts, no base fee (Twitch's floor: 1.4¢ per Bit); preimage-final, so no chargebacks; instant payout to excluded countries; operator-set hub fee (LessonFare 2%) vs 20–50%|Users, consumer protection, fiat|
|Lightning|UDT stablecoin channels end to end (Taproot Assets USDT relies on edge-node FX and mostly custodial wallets; RGB USDT on Lightning slated for Q1 2027, [Spark](https://www.spark.money/research/lightning-network-2026-state)); hash-locked trades of CKB cells (Spore/DOB) against payments; passkey browser node|Liquidity (about 4,898 BTC public capacity vs about $38 on Fiber mainnet), wallets, merchants|
|Base/Solana USDC (x402, MPP)|Vs x402: two on-chain txs per session instead of one per payment. Vs MPP sessions (same channel model): multi-hop routing so one channel pays many recipients, native hold-invoice conditional settlement, private one-way channels|Real, liquid USDC; Stripe, Visa and Coinbase behind it; "Ordinary one-way USDC API payments already have mature external options" ([map](https://talk.nervos.org/t/10665))|
|Mobile money, QRIS, Pix|Per-second granularity and auto-cutoff; cross-platform and cross-border micro-flows|Domestic payments, cash-out, scale|

No edge anywhere on: a mainnet stablecoin, fiat ramps, mainstream wallets (JoyID: no timeline, [AMA](https://talk.nervos.org/t/10294)), native mobile, regulatory clarity.

## 8. Twelve opportunity hypotheses

|#|Hypothesis|Fiber-only mechanic|Visible crowding|
|---|---|---|---|
|H1|Stream Power-ups: viewers pay 1–10¢ per on-stream effect|One invoice per effect (~0.3 s), many-to-one via hub|None|
|H2|Hype Pool: all-or-nothing crowd goals|Hold invoice per pledger; settle all or cancel all|None (CrowdCell on L1)|
|H3|Request-or-refund: song or challenge requests, paid DMs|Hold invoice settles only on accept or reply|Low|
|H4|Ask-the-Room: paid questions and 1¢ upvotes at classes, AMAs, community calls|Per-question invoices, live leaderboard|Low (Fiber Chat)|
|H5|Atomic game-item trades|One hash across a CKB HTLC (Spore/DOB item) and a Fiber hold invoice|PayMOD adjacent|
|H6|Lightning-in for viewers and fans|Cross-chain hub: sats into Fiber UDT|ckb-on-ramp, CKBolt|
|H7|Fan support for payout-excluded creators (Nigeria, Ghana)|Instant global non-custodial receive|Low|
|H8|Payouts to offline micro-workers|LSP buffered receive plus approval hold|Blitz, Oru|
|H9|Per-minute hotspot (Piso WiFi on Fiber)|One-way channel; access stops with payment|MeterNet, EV demo|
|H10|Kenya till–supplier loop|Offline receive; value circulates|POS cluster, Dular|
|H11|Community pots and group-buy thresholds|Hold invoice per member|L1 prior art|
|H12|Changer-node cross-border trade|Multi-hop routing fees; hash-locked delivery|Low|

- **H1.** *Evidence:* the live-interaction data in §4; incumbents keep 20–50% and expose tips to chargebacks (§5); no entry or showcase project; matches RetricSu's "creator control" and "real cash flow". *Biggest risk:* viewer onboarding (120–140 s first channel, testnet CKB, no mainnet stablecoin) and unverified platform rules on third-party paid overlays. Design fork: hub-issued invoices are simplest but custody streamer earnings; a streamer-side node stays non-custodial but loads one hub→streamer channel (~36 payments/s default, ~90 pending).
- **H2.** *Evidence:* Hype Trains take over a third of Twitch viewer spending; hold invoices support minute-to-day windows. *Biggest risk:* trust, since the issuer holds preimages and could settle selectively, and a hub crash locks pledges for 16 h or more. Strongest as an H1 feature.
- **H3.** *Evidence:* Telegram's paid messages give creators 85% but use app-store billing, manual refunds and a 21-day withdrawal wait ([Telegram](https://telegram.org/tos/stars)). *Biggest risk:* unproven frequency; liquidity locked per pending request.
- **H4.** *Evidence:* gifting motives include interactivity (34%) and being noticed (34%) ([Ipsos](https://www.tubefilter.com/2025/12/02/tiktok-live-ipsos-virtual-gifting-data-study/)); reachable pilot crowds (Kaze UniTour 180+ attendees, [t/9821](https://talk.nervos.org/t/9821); NCC events in Nigeria, Kenya, Vietnam, [t/8822](https://talk.nervos.org/t/8822)). *Biggest risk:* weak willingness to pay outside entertainment.
- **H5.** *Evidence:* jjy named game-item trades; the CKBA map lists "payments connected to rights represented on CKB" as frontier; CKB HTLC locks exist; Philippine rules exclude in-game tokens. *Biggest risk:* needs a real game community; web3-gaming stigma (93% of projects dead, [CoinsPaid](https://coinspaidmedia.com/news/gamefi-projects-dead-2026/)); an on-chain leg per trade; HTLC script licence unverified.
- **H6.** *Evidence:* ckb-on-ramp turned 10,130 sats into 10,000 raw cWBTC units in about 3 s for 0.3% + 100 sats, subsidising ~184 CKB of channel capacity per user ([t/11050](https://talk.nervos.org/t/11050)). *Biggest risk:* self-running an FNN+LND+cWBTC hub with two-sided liquidity; standalone it is "the seventh payment entry point". Best as an on-ramp inside H1–H4.
- **H7.** *Evidence:* Stripe and Buy Me a Coffee payout exclusions; Nigeria's adoption rank (§5). *Biggest risk:* CBN rules cover routing to Nigerians and ban RUSD-type tokens; with no NGN pair or P2P route, cash-out is the weakest link.
- **H8.** *Evidence:* LSP offline receive; Dular's offline-receiver bottleneck; 154–435M online gig workers ([World Bank](https://documents1.worldbank.org/curated/en/099071923115632890/pdf/P1773020bb7f7c0c50b5f202234fbea3e8e.pdf)). *Biggest risk:* RC-only LSP at 1.6–7.3 s per payment with payers on v0.11; demand unvalidated.
- **H9.** *Evidence:* Piso WiFi, RT/RW Net, M-KOPA (§5). *Biggest risk:* reads as derivative of MeterNet and the EV demo; Indonesia's ban; hardware.
- **H10.** *Evidence:* Dular's 30-user pilot (57 payments, 19/23 would reuse, [t/10212](https://talk.nervos.org/t/10212)): "Users don't want a wallet. They want a loop" ([t/10717](https://talk.nervos.org/t/10717)); Kenya's lighter regime. *Biggest risk:* M-Pesa already solves this ("solution without a problem"); CKB volatility.
- **H11.** *Evidence:* social/community payments is an inspiration area with no visible entry. *Biggest risk:* low frequency (CrowdCell already does all-or-nothing on L1), volatility across multi-day holds, prior art (FiberSplit, QuotaCell, KirimFiber's split).
- **H12.** *Evidence:* intra-African corridors at 16–26% and cash-heavy trade (§5). *Biggest risk:* mocked off-ramps on both sides plus CBN routing rules make functional completeness weak.

Research view, weighing evidence, Fiber-nativeness and crowding: H1 > H2 (as H1 feature) > H3 > H5 > H4 > H6 (feature) > H7 > H10 > H8 > H11 > H9 > H12. Excluded as headlines: per-second consultations, AI/402 metering ("Sachet AI"), pay-to-unlock, remittance, P2P cash desks, generic checkout/POS, agent wallets, wagering. H1–H4 and H6 share one engine (hub-issued invoices, hold invoices, polling, test-USD channels); judges reward one loop polished end to end over breadth.

## 9. Remaining unknowns that matter

- Judging panel and weights; whether the advisors score; private entries in "uncontested" niches.
- Whether a one-way channel's payer can pay a third party through the hub (test on day 1).
- WAN latency and throughput for dozens of browser payers into one hub after tuning peer_message_policy (published figures are LAN or multi-channel).
- Platform rules (Twitch, YouTube, Kick, TikTok) on third-party, crypto-funded paid overlays; minors.
- Whether real users fund a channel up front (validate with 10–20 viewers across 2–3 live sessions; report repeat use).
- Public testnet node versions and upgrades during judging; whether the RUSD faucet is fixed or Stable++ allows collateral minting.
- Whether several payers can send partial MPP amounts under one hash (unverified; plan app-level pools).
- LSP release-build speed; standalone watchtower for fiber-js 0.10.1.
- What validation evidence CKBoost accepts; treatment of Spark-pending entries.
- Whether a hub or LSP able to block payments counts as "Control" under CBN rules or as a Kenyan payment processor.

## Decision-critical facts

- Rules:
- Only user-facing, new projects are eligible; infrastructure is not.
- A functional demo is required. A hosted UI plus a video is enough, and the video may show Fiber functions the hosted UI cannot. Code may be private.
- Deadline: Fri 18 Dec, 23:59 UTC, with no extensions.
- 9 unweighted criteria, all entries judged in one pool. No judges named as of 9 Dec; past panels were Fiber core and DevRel engineers.
- Use stable fnn v0.10.1 and fiber-js 0.10.1 on the critical path. The Hosted LSP exists only in the v0.11 release candidates, which are 'not for mainnet'.
- Payers must run v0.11 to pay hosted invoices.
- The TypeScript SDKs are split: fiber-lsp-sdk 0.1.1 and @fiber-pay/lsp target rc1; @peersyst/fiber-lsp-sdk alpha targets rc2.
- Mainnet has 42 nodes and 29 public channels, all CKB (about 28.7k CKB of liquidity). There is no stablecoin route: USDI is discontinued and the public nodes hold none. Any USD-denominated flow must run on testnet and be labelled as mocked.
- Testnet open channels: 1,534 CKB, 120 RUSD, 90 USDI, 16 cWBTC.
- The RUSD faucet is broken (#1826 still open).
- The public nodes auto-accept RUSD, WBTC and cWBTC channels of 10 units or more.
- The cWBTC faucet works.
- A self-minted test xUDT is reliable but only travels through your own whitelisted nodes.
- Receivers cannot list received keysend payments or read custom_records through any RPC, native or WASM. Payments can be credited to an action only through invoices the receiver issued, polled with get_invoice. Design 'payment equals action' products around invoices or hold invoices per action, as LessonFare does.
- Hold invoices stay held until the invoice expiry or the TLC expiry, whichever comes first; final expiry must be 16 h to 14 days. The 120 s timeout applies only to MPP parts. So deposit-or-refund, reply-or-refund and all-or-nothing crowd goals of minutes to hours work, but multi-payer pools must be built in the app with one hold invoice per payer.
- Speed: a browser→hub→browser payment takes about 290 ms median and 315 ms p95 (LAN hub, 500 of 500 succeeded).
- Default per-peer admission caps a link at about 36 payments/s (configurable).
- RPC returns 429 beyond about 100 concurrent calls.
- There is no payment event stream, so apps must poll.
- Hosted-LSP payments take 1.6–7.3 s.
- Hub limits to raise for many users: 16 inbound peers by default; 125 in-flight TLCs per channel; the sender's routing gives up on a channel after about 90 concurrent pending payments. The hub should issue invoices itself, and payouts should be batched.
- Reliability risks:
- A 14–30 s disconnect during a channel update can force-close the channel (#1791, open); browser tabs going to sleep can trigger it.
- A force-close locks funds for about 4 h.
- The v0.10.1 browser build has no watchtower.
Mitigations: pause payments when a tab is hidden, close channels cooperatively, and disclose that users trust the hub.
- Onboarding: a new user's first channel takes 120–140 s, from passkey to first payment, because of on-chain funding and 4 confirmations. Returning users take about 6 s. Treasury-funded testnet accounts and pre-opened channels are table stakes. KeyWay's default hosted node is custodial and depends on KeyWay's backend.
- Reuse needs version checks:
- @fiber-pay/sdk and react 0.3.3 on npm declare fiber-js ~0.9.1.
- fiber-checkout requires ^0.7.
- Showcase demos pin 0.7–0.8 and cannot open channels with 0.10 peers.
- Current: fiber-js 0.10.1 and KeyWay 0.2.16.
- Crowded clusters in this hackathon:
- per-second live sessions: LessonFare, Sesh, PulseDesk, StreamHire, PayPerSecond;
- HTTP-402 and AI metering: 6 or more entries;
- South-East Asian remittance, payment links and POS: 5;
- P2P cash desks: Kasa, Twine, Oppalix;
- pay-to-unlock: a CKBoost #8 tutorial, 8 or more repos;
- escrow and work: Serio, Oru, PactAgent;
- games: BeatMe, Chest Hunt, PayMOD;
- venue tab: ZeroBreak.
- No visible entry or Showcase project covers live-stream audience interaction: payment-triggered effects and all-or-nothing crowd goals. Twitch's own Custom Power-ups (May 2026) and 'more than a third of viewer spending goes toward Hype Trains' back the demand.
- Community payments have prior art outside the hackathon: FiberSplit, QuotaCell (L1), CrowdCell (L1 all-or-nothing), Fiber Link and FiberTap. ROSCA-style savings circles are monthly and exposed to price swings without a stablecoin. A winner there needs a mechanic that only works on Fiber.
- Judges reward:
- a complete, verifiable closed loop;
- measured evidence (latency, success rate, outage tests);
- a clear table of what is live versus mocked;
- tested failure paths;
- focused scope and a simple UI.
They penalise unreviewed AI text and 'the seventh payment entry point' or generic metering.
- Regulation:
- Indonesia bans crypto as a means of payment. The advisors come from BRI's and Telkom's venture arms.
- Nigeria's CBN rules (5 Nov 2026) cover non-custodial wallet services and payment routing for Nigerians, and ban crypto-backed stablecoins such as RUSD.
- The Philippines has frozen new crypto-provider licences but excludes in-game and issuer-limited tokens.
- The EU's MiCA excludes non-custodial software.
Frame the product as a non-custodial testnet pilot with named licensed partners for each market.
- No organiser-run LSP exists, and the third-party ones are not dependable: Cellula's testnet LSP2 runs a fork, and Cellula's mainnet Nucleus was closed to new wallets with no public channel as of 6 Dec. Plan to run your own hub (and LSP, if used) on a public server with WSS.
- Team: Best Team pays $1,000, and a team is required for post-hackathon support. The CKBoost project quest requires user validation, TAM/SAM/SOM, CAC and revenue model, and regulatory risks, and unedited AI text is penalised. Gather validation evidence before 18 Dec.

## Remaining unknowns (at research time)

- Who the judges are and how the 9 criteria are weighted. It is also unknown whether the BlockDev, BRI or MDI advisors score anything. Nothing was published by 9 Dec.
- Strong entries may be private. Neither CKBoost submissions nor private repos are visible, so 'uncontested' only means no public evidence was found.
- Whether a one-way channel's initiator can actually pay a third party through the acceptor. The code suggests yes, but it is untested. Verify on day 1.
- Which Fiber versions the public testnet nodes bottle and bracer run, and whether they will upgrade to v0.11 during judging.
- Whether the Stable++ RUSD faucet will be fixed before 18 Dec. Also whether the Stable++ testnet app allows minting RUSD by depositing CKB collateral; the page is a single-page app and could not be read.
- Whether a payer can send a partial amount toward an MPP invoice, which would allow several payers under one hash. The receiver checks the payment_secret and a consistent total_amount; the sender side was not verified. Plan for app-level pooling.
- Real throughput and latency for many concurrent browser payers through one team hub over WAN, after tuning peer_message_policy. Published figures cover LAN or multi-channel setups.
- How Hosted LSP signing performs in a release build on rc2. Issue #1834 measured a debug build.
- Whether a standalone watchtower can be attached to fiber-js 0.10.1, or only to builds from develop.
- Platform policies (Twitch, YouTube, Kick, TikTok) on third-party, crypto-funded paid overlays and in-game effects, plus age and gambling-adjacent rules. Not verified because the shared WebSearch budget ran out.
- What evidence of 'user validation' CKBoost reviewers accept: interviews, waitlists or testnet pilot usage.
- How judges will treat entries that are also applying for Spark grants (PagePay, PayMOD, FiberStream Pay) under the 'new projects only' rule.
