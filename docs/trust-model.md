# Trust model

Who holds which keys, where the money sits, what each party could do wrong, and what catches it. The short version, used word for word everywhere Crowdcue describes itself:

> Non-custodial in normal operation; force-closed balances are recovered by the operator's watchtower and returned automatically.

## Who runs what

| Party | Runs | Holds the keys to |
|---|---|---|
| **Viewer** | A Fiber node in the browser (fiber-js 0.10.1) on the pay page | Their wallet. The node key and the CKB key both come from a passkey (WebAuthn PRF), so nothing secret is stored and nothing is typed. On test chains, a browser whose passkeys can't do PRF may keep a wallet in its own storage instead, and the page says so. |
| **Streamer** | Their own node: fnn plus the cue agent, in one container on their PC, a server or a Railway service ([infra/streamer](../infra/streamer/README.md)) | Their node key and CKB key (fnn makes them on first start and encrypts them on the volume); the seed every payment's preimage comes from; their Twitch and YouTube chat tokens |
| **Overlay** | An OBS browser source on the streaming PC | Nothing. It holds no keys and listens to nothing on the internet. It keeps one outbound connection to the streamer's agent. |
| **Operator: hub (H) and relay** | One service ([infra/hub](../infra/hub/README.md)) | The hub node's keys; the relay's session secret; the treasury's key, if there is a treasury; the operator's Kick app, and the Kick tokens of streamers who connected Kick |
| **Operator: watchtower (W)** | One service, in a different region from the hub ([infra/watchtower](../infra/watchtower/README.md)) | W's node key and the CKB key it settles to. It also gets, from each viewer's wallet, what it needs to settle that viewer's side of a force-closed channel. |

## Where the money is

**In normal operation, every coin is in a channel whose keys are not the operator's alone.**

- **The viewer's channel** to H is two-way and private. The viewer funds it (or the treasury does, below), and it closes to the viewer's own CKB lock, or to any address the viewer gives when withdrawing.
- **The streamer's channel** from H is one-way and private. H funds it, and the streamer's node puts in only the 100 CKB that accepting a channel takes. Money only ever moves towards the streamer in it. Cash out closes it cooperatively to the streamer's own address, or any address they enter.
- **A tap** is a hold invoice issued by the streamer's node. The payment is locked hop by hop, viewer → H → streamer, and the streamer's node settles it only after the overlay confirms the effect ran. If the effect fails, isn't confirmed within 10 s, or the overlay is off air, the streamer's node cancels the invoice and the locked amounts unwind: the viewer is not charged. H cannot settle a tap by itself, because only the streamer's node has the preimage.
- **A pledge** to a crowd goal is the same kind of held payment, kept locked until the goal ends. The streamer's node settles every pledge if the goal is reached, and cancels every pledge if it isn't. An all-pay goal says so up front and charges either way.

**The one place the operator holds viewers' money is after a force-close.**

A browser wallet can't watch the chain while its tab is closed, and it loses its channel's secrets if the browser's storage is wiped. So each viewer's wallet hands its channel to W. If H ever closes a viewer's channel by force while the viewer is away (an idle channel before Safari deletes the storage, say, or one the viewer asked to bring to another device while the old one was offline), W settles the viewer's side to W's own key. The sweep-back then sends it on chain to the viewer's own lock, less the transaction fee. Between those two transactions, the operator holds it. This was drilled in milestone 4: with the browser's storage wiped, the balance was back at the viewer's address about 20 seconds after the close (drill `wipe-storage`, on the local chain: [m4/drill-wipe-storage.json](m4/drill-wipe-storage.json)). A channel in test dollars comes back the same way, as a token cell of the viewer's own: on the local chain, all $4.895 of a force-closed channel and 180 CKB of its deposit were back 22.8 s after the close ([m6/dollars-e2e.json](m6/dollars-e2e.json)). W never spends one viewer's token cell to pay for another's.

How often that happens is public. The hosted hub's [status page](https://hub-production-eded20a3.up.railway.app/status) counts H's force-closed channels beside its cooperative ones, straight from H's node, and links each close transaction in the testnet explorer.

The streamer's node is always on and runs fnn's own watchtower, so the streamer needs no one else's.

## What each party can and can't do

| Party | Can | Can't |
|---|---|---|
| **H and the relay** (operator) | Delay or refuse a viewer's taps; refuse to accept a viewer's channel. See amounts, timing, which streamer each viewer pays, a viewer's IP address (for the per-address limits), and read-aloud messages and song picks in transit to the streamer's agent. Keep the activity record the pilot report counts: streams, visits, taps and goals under keyed-hash pseudonyms, with no keys, addresses or names in it. The operator holds the key, so it can check whether a wallet it already knows is in the record. Sign a wrong count of a goal's pledges, which makes that goal's record fail on every viewer's page but moves no money. | Take money out of a channel: closing one pays each side what the latest state says, and broadcasting an older state is penalised. Settle a tap or a pledge without the streamer's node, which alone has the preimage. Charge a viewer more than the page showed: the viewer's own node checks every invoice first (below). |
| **W** (operator) | Hold a force-closed viewer balance between settling it and the sweep-back | Anything in normal operation. It only acts on a channel that was closed by force. Its proxy passes on only the calls that keep it up to date, and each channel belongs to the first wallet that registered it, so one wallet can't touch another's. |
| **Treasury** (operator, optional) | Decide who gets a funded first channel or a streamer's start-up grant, and refuse to sign | Take back a funded channel. The treasury signs only its own inputs to the funding transaction, after checking the transaction against the chain, and the channel closes to the viewer's lock. A start-up grant is a plain payment to the streamer's node. |
| **Relay and chat** (operator) | See which chat name a viewer linked for each streamer. For a streamer who connected Kick: read their Kick chat and post there as them, because Kick sends chat only to one webhook per app, and the relay holds their Kick token. | Read or post in a streamer's Twitch or YouTube chat: those tokens stay on the streamer's node. Put a chat name on a tap without that viewer's own signed-in session. |
| **Streamer** | Decide a goal's outcome and sign the record of it; skip a read-aloud message or a song request, which releases it, not charged | Keep a pledge without settling it, and settling hands the pledger the preimage as proof. Leave a pledge out of a goal's record, or charge one against the goal's rules, without every viewer's page saying so. |
| **Viewer** | Spend up to the limit they approved. Their own page keeps and enforces the limit; the relay never sees it. Withdraw at any time with a cooperative close. | Have an effect fire with no payment behind it: the streamer's node fires an effect only once a payment for it is held on the node. A free first tap is paid by the hub, and only if it fires. |

## What a viewer's page checks for itself

The relay and the hub are not trusted with any of this. Before paying, the viewer's own node reads the invoice, and the page refuses it if:
- it doesn't pay the streamer's node key, which the page pinned the first time it saw that streamer (a later change asks the viewer first);
- its amount isn't the price the page showed, or the relay's amount differs;
- the hub's fee isn't its published rate (5%), or is above 10% whatever the relay says;
- its hash isn't sha256, so a receipt couldn't be checked;
- it is in another asset than the page showed, or is about to expire.

A fired tap's receipt is the payment's preimage, which hashes to the invoice's payment hash. Only the streamer's node could have released it.

When a goal ends, the streamer's node signs a record of every pledge and the outcome, and H signs its own count of the pledges it saw held. Each viewer's page checks both signatures, checks that the two counts agree, and checks its own pledges against what its wallet saw.

**The first contact is trusted.** The streamer's node key reaches a new viewer's page through the relay, so a relay that lied on that first visit could point the page at another node. Every later visit is checked against the pinned key.

## What is outside this model

- **Test money only.** Everything runs on the CKB testnet, where CKB has no value ([live-vs-mocked.md](live-vs-mocked.md)).
- **The overlay's word.** "Charged only if it fired" means: charged only if the overlay reported that VTube Studio, OBS or the game confirmed the effect. A streamer who rewrote their own overlay to always say yes could charge for effects that didn't show. Their viewers can see the stream, and the fired log lines up each charge with the VOD.
- **The operator's availability.** H being down stops taps; it doesn't put money at risk. Restarts were drilled in milestone 4: the streamer's node and the viewer's page were back 3.1 seconds after the hub started, with every channel kept.

## The hosted deployment today

| Piece | Where | Note |
|---|---|---|
| H and the relay | Railway, US East (Virginia) | Watchtower on, and the Kick app is set. Free taps and the treasury are on: the treasury funds 150 test CKB channels, one per passkey. |
| W | Railway, EU West (Amsterdam) | A different region from H, so one outage takes out only one of them |
| Load-test streamers (`load-1`…`load-5`) | Railway, US East | Streamer images run by the operator for the load run only; a real streamer runs their own |

The design's reasoning, with Fiber's parameters, is in [design.md](design.md) §6 and §9.
