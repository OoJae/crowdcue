# The capped mainnet stream: what's deployed, and what you do

A separate Crowdcue deployment on the CKB mainnet, for one short stream with real CKB under the real-money caps. It is deployed and running, and holds no money: nothing has been sent to it, and nothing on it can move CKB until you fund it. Every step that puts real CKB in is yours.

The runbook's section "Running a capped mainnet stream" asks for a counsel review first, including the watchtower's hold on a force-closed balance. None has been done. On 17 December 2026 you said yes to running the stream.

## What runs

Railway project `crowdcue-mainnet` (61ba63ed-ad51-4a44-ad71-47f7883e6998), environment `production`. Every service is new, with its own volume; none of the testnet ones is reused.

| Service | Region | Address | Health |
|---|---|---|---|
| `hub` (H and the relay) | us-east4 | https://hub-production-4d8ee646.up.railway.app | `/api/health` |
| `watchtower` (W and the watch proxy) | europe-west4 | https://watchtower-production-fabbc9ac.up.railway.app | `/health` |
| `streamer` (your node and cue agent, slug `oojae`, image 0.1.3) | us-east4 | https://streamer-production-859ef69a.up.railway.app | `/health` |

The hub also answers at https://crowdcue-mainnet.up.railway.app, the address the site and docs link to. Its pay links, QR codes and this runbook keep the address above, because a passkey wallet belongs to the address it was made on: the wallet on your phone is at the address above.

**Checked on 17 December 2026, before any funding:**
- **Hub:** `/api/health` shows `realMoney` with the caps. There is no treasury and no free taps.
- **Pay page:** opens with "This is real money", the four caps, and an adults-only box ("not in Indonesia, Nigeria or the Philippines"). It must be ticked before any effect can be tapped.
- **Streamer node:** on mainnet, connected to the relay and the hub, with Cheer, GG and Hype at 1, 2 and 5 CKB.
- **Watchtower:** up, scanning mainnet blocks.
- **Hub channel:** `/api/health` shows `streamers.oojae.hubChannel` as `none`. That is expected: the hub won't open its channel to your node until you turn that on (step 3).

**The caps** (the documented defaults):

| Cap | Limit |
|---|---|
| One channel | at most 300 CKB, its 100 CKB deposit included |
| One effect or pledge | at most 20 CKB |
| One wallet, per UTC day | at most 60 CKB, fee included |
| One stream, per UTC day | at most 1,000 CKB |

The hub keeps its 5% fee, set when it opens its channel to your node. Its channel to your node is 400 CKB.

**The CKB node they trust.** All three read the chain through the public RPC at `https://mainnet.ckb.dev/`. A CKB node you run yourself is better, because the hub and the watchtower trust it for what is on chain. Change `CKB_RPC_URL` on all three services to switch.

## Funding: the addresses and how much

Send from your own wallet. Each node needs its own:

| Node | Address | Send | What it's for |
|---|---|---|---|
| **Hub (H)** | `ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqvu0c8n8z3ehgj4upaad0fq7hs9ep0l8egqpvhnp` | 500 CKB first, then 200 CKB per viewer you expect at once, **each as a separate send** | Its 400 CKB side of the channel to your node, plus the fee. Then 100 CKB into each viewer's channel; the rest of each 200 comes back to H as change. |
| **Streamer (S)** | `ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqfhyjms6mr0eaafye5u6leeg79n582fpfg84tc5x` | 200 CKB | At least 162: 100 CKB to accept the hub's channel, a 61 CKB change cell, the fee |
| **Watchtower (W)** | `ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtz89j4dax46f65tluf4ztxvaj2cps78vq9phaz4` | 200 CKB | Fees, and the cells it settles into if a viewer's channel is ever force-closed |

**For about 5 viewers at once: 1,900 CKB in all.**

| Node | Sends | Total |
|---|---|---|
| H | 500, then five separate sends of 200 | 1,500 CKB |
| S | 200 | 200 CKB |
| W | 200 | 200 CKB |

**What comes back:**
- H's side of a viewer channel returns to H when the viewer withdraws.
- Your node's channel returns at cash-out.
- What's left in each node's wallet can be moved out with its key (see "Afterwards").

The hub accepts as many viewer channels at once as it has cells that can each fund one. That is why the 200 CKB amounts go as separate sends, not one large one. Viewers who come later need more cells, or a viewer who withdraws frees theirs.

Look each address up on https://explorer.nervos.org before going on.

## Steps, in order

1. **Send** 500 CKB to H, 200 CKB to S and 200 CKB to W. If an exchange's minimum withdrawal makes that one large send to H, split it from H yourself: `pnpm mainnet:wallet split` shows the transaction (200 CKB to S, 200 to W, four 200 CKB cells back to H for viewer channels), and `pnpm mainnet:wallet split --send` signs it with H's key from `.testnet/mainnet.env` and sends it. `pnpm mainnet:wallet status` shows what each wallet holds.
2. **Wait for them on chain.** A minute or two.
3. **Turn on the hub's channel to your node.** In Railway, open `crowdcue-mainnet` › `hub` › Variables, set `CROWDCUE_OPEN_STREAMER_CHANNELS` to `1`, and let it redeploy (about a minute).
   - Within 30 seconds of the hub starting, it opens its 400 CKB channel to your node, and your node accepts.
   - `/api/health` then shows `hubChannel` `ready`, and the studio shows **Hub channel** ready.
4. **Send the viewer cells:** 200 CKB to H for each viewer you expect at once, each as a separate send. Send them after step 3, so the streamer channel doesn't use them.
5. **Set up the studio:** https://streamer-production-859ef69a.up.railway.app/studio/
   - Sign in with the setup code, `S_CROWDCUE_CONTROL_TOKEN` in `.testnet/mainnet.env`. Then add a passkey so you don't need the code again.
   - Keep every price at 20 CKB or less, or those effects show as above the limit.
   - Copy the overlay's address into OBS as a Browser source. It's a different address from your testnet one.
6. **Give viewers the pay page:** https://hub-production-4d8ee646.up.railway.app/s/oojae
   - Nobody is given CKB here: each viewer brings their own.
   - The page shows their wallet's address. They send it 200 to 300 CKB, then open their channel (at most 300 CKB, the 100 CKB deposit included). For your own test wallet, `pnpm mainnet:wallet send hub <its address> 300` shows a send from the hub's change, and `--send` sends it.

## On stream

Say it before anyone pays. The runbook's points:
- it is real CKB;
- it is capped;
- it is for adults;
- it is not offered in Indonesia, Nigeria or the Philippines.

For example: "This stream takes real CKB. It's capped: at most 20 CKB an effect and 60 CKB a day per wallet. It's for adults only, and not offered in Indonesia, Nigeria or the Philippines."

The pay page says the same before any money moves.

**Keep it short:** one goal and a few effects. Watch https://hub-production-4d8ee646.up.railway.app/api/health for:
- `realMoney.today`
- `refusedViewer`
- `refusedStreamer`
- `hub.overCapRefused`

If anything looks wrong, pause the stream in the studio: new taps stop, and a tap whose effect doesn't fire is released, not charged.

## Afterwards

1. **In the studio:** close any open goal (or call it off), then End stream, then Cash out to an address of your own. Cash-out closes the hub's channel to your node cooperatively.
2. **Stop new channels:** set `CROWDCUE_OPEN_STREAMER_CHANNELS` back to `0` on the hub, so it doesn't open a new channel to your node.
3. **Viewers withdraw** from the pay page. Each withdrawal closes their channel cooperatively, and H's side goes back to H's wallet.
4. **Report the stream separately** from every testnet number, in [live-vs-mocked.md](../live-vs-mocked.md). Include the caps' totals from https://hub-production-4d8ee646.up.railway.app/api/status.
5. **Taking back what's left:**
   - The keys of all three node wallets are in `.testnet/mainnet.env`: `HUB_CKB_SECRET_KEY`, `S_CKB_SECRET_KEY` and `W_CKB_SECRET_KEY`. Each is also the service's `CKB_SECRET_KEY` variable on Railway.
   - Once every channel is closed, stop the services. Then move each wallet's CKB to your own address: `pnpm mainnet:wallet sweep <hub|streamer|watchtower> <your ckb1 address>` shows the transaction, and the same with `--send` sends it.
   - Keep W running until no viewer channel is left open, because W is what returns a force-closed balance.
   - That file also holds every token and key password for this deployment. Keep a copy offline, and never paste it anywhere.
