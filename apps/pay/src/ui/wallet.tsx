import type { OpenStep } from "@crowdcue/viewer";
import { useEffect, useState } from "preact/hooks";
import { amount, approxUsd, csv, figure, money as fmtMoney, percent, shortHash, signOf, type Unit, wait } from "../format.js";
import { CHANNEL_DEPOSIT, L1_RESERVE, type PaySession, type PayState, UDT_CHANNEL_DEPOSIT, UDT_OPEN_CKB } from "../session.js";
import { Check, Copyable, Row, Spinner, download } from "./bits.js";

const CKB = 100_000_000n;
/** Where a transaction or an address can be looked at: none on a local chain. */
const explorerOf = (chain: PayState["chain"]) => (chain === "testnet" ? "https://testnet.explorer.nervos.org" : chain === "mainnet" ? "https://explorer.nervos.org" : null);
const ckb = (shannons: bigint, maxDecimals = 2) => amount(shannons, 8, maxDecimals);
/** An amount in the streamer's asset, for the limit and the meter. */
/** What the streamer's prices, and so this wallet's channel, are counted in. */
const unitOf = (s: PayState): Unit => s.info?.asset ?? { symbol: "CKB", decimals: 8 };
const money = (s: PayState, v: bigint, maxDecimals = 4) => fmtMoney(v, unitOf(s), maxDecimals);

/** The wallet's card beside the effects: whatever the wallet needs from the viewer right now. */
export function WalletCard({ session, s, now, onDetails }: { session: PaySession; s: PayState; now: number; onDetails: () => void }) {
  if (s.stage === "blocked" && s.problem) return <Blocked session={session} s={s} />;
  if (s.stage === "signin") return <Unlock session={session} s={s} />;
  if (s.stage === "setup") return <Setup session={session} s={s} />;
  if (s.stage === "opening" && s.opening) return <Opening session={session} s={s} now={now} />;
  if (s.stage === "ready") return <Balance session={session} s={s} now={now} onDetails={onDetails} />;
  return (
    <section class="panel wallet">
      <h2>Your wallet</h2>
      <p class="busy">
        <Spinner /> Starting your wallet…
      </p>
      <FreeTaps s={s} />
      <p class="fine">The first visit downloads it; after that it starts in a few seconds.</p>
    </section>
  );
}

/** How long the network makes a forced close wait before the watchtower can return the money. */
const waitingPeriod = (chain: PayState["chain"]) => (chain === "dev" ? "under a minute on this local network" : "about 4 hours");

/**
 * This wallet's channels on its other devices. A passkey that syncs opens the same wallet here, but
 * each device keeps its own channel: the hub closes the other one and the money comes back to this
 * wallet's address, ready to open a channel here with.
 */
function Elsewhere({ session, s }: { session: PaySession; s: PayState }) {
  const e = s.elsewhere;
  if (!e) return null;
  // Money this page asked for shows until it is at the address, even once the hub lists its channel no more.
  const ours = new Set(e.returning.map((r) => r.channelId));
  const others = e.channels.filter((c) => !ours.has(c.channelId));
  if (!others.length && !e.returning.length) return null;
  // A channel in a token shows its tokens; its 181 CKB deposit comes back with them.
  const coming = (channelId: string, amount: bigint, how: "cooperative" | "force" | null, inToken: boolean) => (
    <div key={channelId} class="elsewhere-row" data-channel={channelId} data-state="coming">
      <p>
        <b>{inToken ? money(s, amount, 2) : `${ckb(amount)} CKB`} is on its way back</b> from your other device to this wallet's address{inToken ? ", with the channel's CKB deposit" : ""}.
      </p>
      <p class="fine">
        {how === "force"
          ? `That device was offline, so the hub closed the channel without it. The watchtower sends the money here once the network's waiting period is over: ${waitingPeriod(s.chain)}.`
          : s.stage === "ready"
            ? "It arrives at this wallet's address in a minute or so, outside this channel: the details show what the address holds."
            : "It arrives in a minute or so. Then open your wallet here with it."}
      </p>
    </div>
  );
  return (
    <div class="elsewhere" data-elsewhere>
      {e.returning.map((r) => coming(r.channelId, r.amount, r.how, r.in === "token"))}
      {others.map((c) =>
        c.state === "closing" ? (
          coming(c.channelId, c.udt ? BigInt(c.balance) : BigInt(c.balance) + CHANNEL_DEPOSIT, null, !!c.udt)
        ) : (
          <div key={c.channelId} class="elsewhere-row" data-channel={c.channelId} data-state={c.state}>
            <p>
              <b>{c.udt ? money(s, BigInt(c.balance), 2) : `${ckb(BigInt(c.balance))} CKB`}</b> is in this wallet's channel on another device you used.
            </p>
            <p class="fine">
              {c.online
                ? "That device is online now: the hub closes its channel together with it, and the money comes to this wallet's address in a minute or so."
                : e.force
                  ? `That device is offline: the hub closes its channel without it, and the watchtower sends your money to this wallet's address after the network's waiting period (${waitingPeriod(s.chain)}).`
                  : "That device is offline. Open Crowdcue on it and withdraw there, or come back here while it's open."}
            </p>
            {(c.online || e.force) && (
              <button type="button" class="btn" disabled={e.busy !== null} onClick={() => void session.bringHere(c.channelId)} data-action="bring-here">
                {e.busy === c.channelId ? (
                  <>
                    <Spinner size={14} /> Closing it there…
                  </>
                ) : (
                  "Bring it here"
                )}
              </button>
            )}
          </div>
        ),
      )}
      {e.error && (
        <p class="error" role="alert">
          {e.error}
        </p>
      )}
    </div>
  );
}

/** While the wallet gets going, free taps already work. */
function FreeTaps({ s }: { s: PayState }) {
  const sp = s.account?.sponsored;
  if (!sp || sp.left <= 0 || !s.info) return null;
  return (
    <p class="free-note" data-free-left={sp.left}>
      <b>
        {sp.left} free {sp.left === 1 ? "tap" : "taps"}
      </b>{" "}
      left: tap any effect up to {money(s, BigInt(sp.maxPrice))} meanwhile. Crowdcue pays for them, and they're used up only when the effect fires.
    </p>
  );
}

function Blocked({ session, s }: { session: PaySession; s: PayState }) {
  const p = s.problem!;
  const titles: Record<string, string> = {
    other_tab: "Crowdcue is open in another tab",
    moved_tab: "Your wallet moved to another tab",
    not_isolated: "This page can't run a wallet here",
    keys_changed: "This passkey isn't the one you used before",
    no_wallet: "No wallet can run here",
  };
  const tabs = p.kind === "other_tab" || p.kind === "moved_tab";
  const body =
    p.kind === "other_tab" && p.message.startsWith("Crowdcue is already open")
      ? session.canTakeOver()
        ? "Your wallet runs in one tab at a time. Use it here, and the other tab lets go of it."
        : "Your wallet can run in one tab at a time. Close the other tab, then reload this one."
      : p.kind === "not_isolated"
        ? "It was opened inside another app or served without the settings a browser wallet needs. Open the link in Chrome, Safari, Edge or Firefox."
        : p.message;
  return (
    <section class="panel wallet wallet-problem" role="alert" data-problem={p.kind}>
      <h2>{titles[p.kind] ?? "Your wallet didn't start"}</h2>
      <p>{body}</p>
      {p.kind === "keys_changed" && <p class="fine">Nothing was spent and nothing was opened with these keys.</p>}
      {p.kind === "keys_changed" ? (
        <button type="button" class="btn btn-primary" onClick={() => session.chooseAnotherPasskey()} data-action="other-passkey">
          Choose another passkey
        </button>
      ) : tabs && session.canTakeOver() ? (
        <button type="button" class="btn btn-primary" disabled={p.taking} onClick={() => void session.takeOver()} data-action="take-tab">
          {p.taking ? (
            <>
              <Spinner size={14} /> Moving your wallet here…
            </>
          ) : (
            "Use it in this tab"
          )}
        </button>
      ) : (
        <button type="button" class="btn" onClick={() => location.reload()}>
          Reload
        </button>
      )}
    </section>
  );
}

/** A passkey opens the wallet: made on the first visit, used on every one after. */
function Unlock({ session, s }: { session: PaySession; s: PayState }) {
  const k = s.keys;
  const terms = s.info?.sponsored;
  const passkeysWork = k.passkeys && k.prf !== false;
  // This passkey can't hold a wallet: trying it again won't help, so the browser wallet comes first.
  const noPrf = k.failure === "no_prf";
  return (
    <section class="panel wallet unlock" aria-label="Open your wallet">
      <h2>{k.known ? "Welcome back" : "Start tapping"}</h2>
      {passkeysWork ? (
        <>
          <p class="lede">Your wallet lives in this browser and opens with a passkey: your face, fingerprint or screen lock. No app to install and no seed phrase to write down.</p>
          {terms && !k.known && (
            <p class="free-note">
              <b>Your first {terms.perViewer} taps are free.</b> Tap an effect to start, or make your wallet first.
            </p>
          )}
          <button type="button" class={noPrf && k.device ? "btn" : "btn btn-primary"} disabled={k.unlocking} onClick={() => void session.unlock(k.known ? "existing" : "create")} data-action="unlock">
            {k.unlocking ? (
              <>
                <Spinner size={14} /> Waiting for your passkey…
              </>
            ) : k.known ? (
              "Unlock with your passkey"
            ) : (
              "Make my wallet"
            )}
          </button>
          <p class="fine">
            <button type="button" class="link" disabled={k.unlocking} onClick={() => void session.unlock(k.known ? "create" : "existing")} data-action="unlock-other">
              {k.known ? "Make a new wallet instead" : "I made a Crowdcue passkey before"}
            </button>
          </p>
        </>
      ) : (
        <p class="lede">
          {k.passkeys ? "This browser can't make the kind of passkey a wallet needs (it has no PRF support)." : "Passkeys don't work in this browser on this address."} Chrome, Safari and Edge on a phone or computer from the last two years can.
        </p>
      )}
      {k.error && (
        <p class="error" role="alert">
          {k.error}
        </p>
      )}
      {k.device && (!passkeysWork || k.error) && (
        <>
          <button type="button" class={passkeysWork && !noPrf ? "btn" : "btn btn-primary"} disabled={k.unlocking} onClick={() => void session.useBrowserWallet()} data-action="device-wallet">
            Keep a wallet in this browser instead
          </button>
          <p class="fine">Test networks only. The keys stay in this browser's storage: clearing this site's data deletes them.</p>
        </>
      )}
    </section>
  );
}

/**
 * Setting up a wallet for a streamer who prices in a token (test dollars): the viewer brings the
 * token, and CKB for the channel's cells, which comes back at withdrawal.
 */
function SetupInToken({ session, s }: { session: PaySession; s: PayState }) {
  const unit = unitOf(s);
  const one = 10n ** BigInt(unit.decimals);
  const range = session.fundingRange();
  const minWhole = Number(range.min / one);
  const maxWhole = Number(range.max / one);
  const [chosen, setChosen] = useState<number | null>(null);
  // $20 unless the wallet holds less; the viewer can move it.
  const funding = Math.max(minWhole, Math.min(maxWhole, chosen ?? 20));
  const l1 = s.wallet.l1;
  const token = s.wallet.token ?? null;
  const name = signOf(unit) ? "dollars" : unit.symbol;
  const testName = s.chain === "mainnet" ? name : `test ${name}`;
  const deposit = Number(UDT_CHANNEL_DEPOSIT / CKB);
  const funded = s.opening?.funded ? s.opening : null;
  const f = session.fundingOffer();
  return (
    <section class="panel wallet" aria-label="Set up your wallet" data-asset="token">
      <h2>Set up your wallet</h2>
      <Elsewhere session={session} s={s} />
      <FundedTrouble session={session} funded={funded} f={f} />
      <FreeTaps s={s} />
      <p class="lede">
        This streamer's prices are in {testName}. {funded?.error || f ? "You can bring your own. " : ""}Your money stays in your own wallet, in this browser: you bring some once, then every tap is instant.
      </p>
      <ol class="steps">
        <li class={range.enough ? "done" : "now"}>
          <span class="step-n">{range.enough ? <Check /> : "1"}</span>
          <div>
            <b>Send {testName} and some CKB to your wallet</b>
            <Copyable value={s.wallet.address} label="your wallet address">
              {shortHash(s.wallet.address, 14, 10)}
            </Copyable>
            <p class="fine" data-holds>
              {l1 === null || token === null ? "Checking what it holds…" : `It holds ${money(s, token, 2)} and ${ckb(l1)} CKB.`}{" "}
              {range.ckbShort
                ? `A channel in ${name} also needs ${Number(UDT_OPEN_CKB / CKB)} CKB on the address: ${deposit} CKB of it is the channel's deposit, returned when you withdraw.`
                : !range.enough && `A channel needs at least ${money(s, one, 2)}.`}
            </p>
          </div>
        </li>
        <li class={range.enough ? "now" : ""}>
          <span class="step-n">2</span>
          <div>
            <b>Choose how much to bring</b>
            {range.enough ? (
              <>
                <input type="range" min={minWhole} max={maxWhole} step={1} value={funding} onInput={(e) => setChosen(Number((e.target as HTMLInputElement).value))} aria-label={`${name} to bring`} />
                <p class="split">
                  <span>
                    <b>{money(s, BigInt(funding) * one, 2)}</b> to spend
                  </span>
                  <span>+ {deposit} CKB deposit, returned when you withdraw</span>
                </p>
              </>
            ) : (
              <p class="fine">Available once your wallet holds enough.</p>
            )}
          </div>
        </li>
      </ol>
      {s.opening?.error && (
        <p class="error" role="alert">
          {s.opening.error}
        </p>
      )}
      <button type="button" class="btn btn-primary" disabled={!range.enough} onClick={() => void session.openChannel(BigInt(funding) * one)} data-action="open">
        Open my wallet
      </button>
      {s.chain !== "mainnet" && <p class="fine">Test build: these {name} are a token minted for testing, with no value.</p>}
    </section>
  );
}

/** Why the wallet Crowdcue funds isn't on its way: it failed here (with a retry), was had once, or has run out for now. */
function FundedTrouble({ session, funded, f }: { session: PaySession; funded: PayState["opening"] | null; f: ReturnType<PaySession["fundingOffer"]> }) {
  if (funded?.error)
    return (
      <div class="funded-failed">
        <p class="error" role="alert">
          {funded.error}
        </p>
        {f && (f.state === "available" || f.state === "busy") && (
          <button type="button" class="btn" onClick={() => void session.retryFunding()} data-action="retry-funding">
            Try again
          </button>
        )}
      </div>
    );
  if (f?.state === "used") return <p class="fine">Crowdcue already set up a channel for this wallet once.</p>;
  if (f?.state === "limit") return <p class="fine">Crowdcue can't set up more wallets for now.</p>;
  return null;
}

/** Hooks stay in the two screens: which one shows can change when the streamer's info arrives. */
function Setup({ session, s }: { session: PaySession; s: PayState }) {
  return session.channelAsset() ? <SetupInToken session={session} s={s} /> : <SetupInCkb session={session} s={s} />;
}

function SetupInCkb({ session, s }: { session: PaySession; s: PayState }) {
  const range = session.fundingRange();
  const minCkb = Number(range.min / CKB);
  const maxCkb = Number(range.max / CKB);
  const [chosen, setChosen] = useState<number | null>(null);
  // 300 unless the wallet holds less; the viewer can move it.
  const funding = Math.max(minCkb, Math.min(maxCkb, chosen ?? 300));
  const l1 = s.wallet.l1;
  const testnet = s.chain === "testnet";
  const funded = s.opening?.funded ? s.opening : null;
  const f = session.fundingOffer();
  return (
    <section class="panel wallet" aria-label="Set up your wallet">
      <h2>Set up your wallet</h2>
      <Elsewhere session={session} s={s} />
      <FundedTrouble session={session} funded={funded} f={f} />
      <FreeTaps s={s} />
      <p class="lede">{funded?.error || f ? "Or bring your own CKB: " : ""}Your money stays in your own wallet, in this browser. You bring some CKB once, then every tap is instant.</p>

      <ol class="steps">
        <li class={range.enough ? "done" : "now"}>
          <span class="step-n">{range.enough ? <Check /> : "1"}</span>
          <div>
            <b>Send {s.chain === "mainnet" ? "" : "test "}CKB to your wallet</b>
            <Copyable value={s.wallet.address} label="your wallet address">
              {shortHash(s.wallet.address, 14, 10)}
            </Copyable>
            <p class="fine">
              {l1 === null ? "Checking what it holds…" : `It holds ${ckb(l1)} CKB.`} {!range.enough && `A channel needs at least ${minCkb + Number(L1_RESERVE / CKB)} CKB: ${minCkb} for the channel and ${Number(L1_RESERVE / CKB)} that stays in the wallet.`}{" "}
              {testnet && (
                <a href="https://faucet.nervos.org/" target="_blank" rel="noreferrer noopener">
                  Get test CKB from the faucet ↗
                </a>
              )}
            </p>
          </div>
        </li>
        <li class={range.enough ? "now" : ""}>
          <span class="step-n">2</span>
          <div>
            <b>Choose how much to bring</b>
            {range.enough ? (
              <>
                <input type="range" min={minCkb} max={maxCkb} step={1} value={funding} onInput={(e) => setChosen(Number((e.target as HTMLInputElement).value))} aria-label="CKB to bring" />
                <p class="split">
                  <span>
                    <b>{(funding - Number(CHANNEL_DEPOSIT / CKB)).toLocaleString("en-US")} CKB</b> to spend
                  </span>
                  <span>+ {Number(CHANNEL_DEPOSIT / CKB)} CKB deposit, returned when you withdraw</span>
                </p>
              </>
            ) : (
              <p class="fine">Available once your wallet holds enough.</p>
            )}
          </div>
        </li>
      </ol>

      {s.opening?.error && !funded && (
        <p class="error" role="alert">
          {s.opening.error}
        </p>
      )}
      <button type="button" class="btn btn-primary" disabled={!range.enough} onClick={() => void session.openChannel(BigInt(funding) * CKB)} data-action="open">
        Open my wallet
      </button>
      {s.chain !== "mainnet" && <p class="fine">Test build: use it with test CKB.</p>}
    </section>
  );
}

const STEP_COPY: Record<OpenStep, string> = {
  registering: "Introducing your wallet to the hub",
  connecting: "Connecting to the hub",
  queued: "Waiting for a turn: everyone is setting up at once",
  opening: "Opening your channel",
  signing: "Crowdcue signs for the CKB it puts in",
  waiting: "Waiting for the network to confirm it",
  ready: "Ready",
};
/** The funded steps that name what Crowdcue puts in. */
const fundedCopy = (what: string): Partial<Record<OpenStep, string>> => ({ registering: `Setting ${what} aside for your wallet`, signing: `Crowdcue signs for the ${what} it puts in` });
const OWN_ORDER: OpenStep[] = ["registering", "connecting", "opening", "waiting"];
const FUNDED_ORDER: OpenStep[] = ["connecting", "registering", "opening", "signing", "waiting"];

function Opening({ session, s, now }: { session: PaySession; s: PayState; now: number }) {
  const o = s.opening!;
  // What Crowdcue puts in: test CKB, or the streamer's token (test dollars).
  const offer = session.fundingOffer();
  const unit = unitOf(s);
  const inToken = !!session.channelAsset();
  const testWord = s.chain === "mainnet" ? "" : "test ";
  const what = inToken ? `${testWord}${signOf(unit) ? "dollars" : unit.symbol}` : "CKB";
  const amountText = offer ? (inToken ? `${money(s, BigInt(offer.amount), 2)} in ${what}` : `${ckb(BigInt(offer.amount), 0)} ${testWord}CKB`) : inToken ? `some ${what}` : `some ${testWord}CKB`;
  const FUNDED_COPY = fundedCopy(what);
  const order = o.funded ? FUNDED_ORDER : OWN_ORDER;
  const at = order.indexOf(o.step === "queued" ? "registering" : o.step);
  const elapsed = now - o.startedAt;
  const left = o.expectedMs !== null ? o.expectedMs - elapsed : null;
  return (
    <section class="panel wallet" aria-label="Setting up your wallet" aria-busy="true" data-funded={o.funded ? "yes" : "no"}>
      <h2>{o.funded ? "Setting up your wallet" : "Opening your wallet"}</h2>
      {o.funded && (
        <p class="countdown" data-left-ms={left ?? ""}>
          {left === null ? "Usually under two minutes" : left > 0 ? `About ${wait(left)} left` : "Almost there: the network is a little slow"}
        </p>
      )}
      <ol class="progress">
        {order.map((step, i) => (
          <li key={step} class={i < at ? "done" : i === at ? "now" : ""}>
            <span class="step-n">{i < at ? <Check /> : i === at ? <Spinner size={12} /> : ""}</span>
            {i === at && o.step === "queued" ? STEP_COPY.queued : ((o.funded ? FUNDED_COPY[step] : undefined) ?? STEP_COPY[step])}
          </li>
        ))}
      </ol>
      <FreeTaps s={s} />
      <p class="fine">
        {o.funded
          ? `Crowdcue puts ${amountText} into a channel that only ${s.keys.source === "passkey" ? "your passkey" : "this wallet"} controls. `
          : ""}
        {elapsed >= 5000 ? `${wait(elapsed)} so far. ` : ""}This happens once{s.chain === "testnet" ? " and can take a few minutes on testnet" : ""}; you can leave this tab open and watch the stream.
      </p>
    </section>
  );
}

/** "Allow up to …": taps the viewer pays for stay under this. */
function Limit({ session, s, onDone }: { session: PaySession; s: PayState; onDone?: () => void }) {
  const choices = session.budgetChoices();
  const first = !s.budget;
  return (
    <div class="limit" role="group" aria-label="Spending limit">
      <p class="limit-title">{first ? "How much may taps spend?" : "Raise your limit"}</p>
      <div class="limit-choices">
        {choices.map((v) => (
          <button
            key={v.toString()}
            type="button"
            class="btn"
            onClick={() => {
              session.approveBudget(v);
              onDone?.();
            }}
            data-action="allow"
            data-amount={v.toString()}
          >
            Allow up to {money(s, v, 2)}
            {approxUsd(v, unitOf(s), s.info?.hub.ckbPrice) && <small class="btn-usd">{approxUsd(v, unitOf(s), s.info?.hub.ckbPrice)}</small>}
          </button>
        ))}
      </div>
      <p class="fine">{first ? "Choose once. Your wallet refuses any tap that would take it over, and you can raise it any time." : "Taps you've paid for so far still count."}</p>
      {first && <p class="fine" data-notice="adults">Paying for effects is for adults: 18 or over, and an adult where you live.</p>}
    </div>
  );
}

function Balance({ session, s, now, onDetails }: { session: PaySession; s: PayState; now: number; onDetails: () => void }) {
  const symbol = s.info?.asset.symbol ?? "CKB";
  const closing = s.closing;
  const held = s.channel?.held ?? 0n;
  const left = session.budgetLeft();
  const [raising, setRaising] = useState(false);
  const [elsewhere, setElsewhere] = useState(false);
  const [to, setTo] = useState("");
  return (
    <section class="panel wallet" aria-label="Your wallet">
      <h2>Your wallet</h2>
      <p class="balance" data-balance={s.channel ? s.channel.balance.toString() : ""}>
        {!s.channel ? "…" : signOf(unitOf(s)) ? figure(s.channel.balance, unitOf(s), 2) : <>{ckb(s.channel.balance, 4)} <small>{symbol}</small></>}
        {s.channel && approxUsd(s.channel.balance, unitOf(s), s.info?.hub.ckbPrice) && <span class="balance-usd">{approxUsd(s.channel.balance, unitOf(s), s.info?.hub.ckbPrice)}</span>}
      </p>
      <Elsewhere session={session} s={s} />
      {s.budget ? (
        <>
          <div class="meter" data-left={left?.toString() ?? ""}>
            <span>
              Spent <b>{figure(s.budget.spent, unitOf(s), 4)}</b>
            </span>
            <span>
              Held <b>{figure(held, unitOf(s), 4)}</b>
            </span>
            <span>
              Left <b>{left === null ? "…" : figure(left, unitOf(s), 4)}</b>
              <small> of {figure(s.budget.limit, unitOf(s), 2)}</small>
            </span>
          </div>
          {left !== null && approxUsd(left, unitOf(s), s.info?.hub.ckbPrice) && (
            <p class="fine meter-usd" data-meter-usd>
              {approxUsd(s.budget.spent, unitOf(s), s.info?.hub.ckbPrice)} spent, {approxUsd(left, unitOf(s), s.info?.hub.ckbPrice)} left of {approxUsd(s.budget.limit, unitOf(s), s.info?.hub.ckbPrice)}
            </p>
          )}
          {s.heldInGoals > 0n && (
            <p class="fine goal-held" data-held-in-goals={s.heldInGoals.toString()}>
              {money(s, s.heldInGoals)} of that is held in goals: charged only if they hit.
            </p>
          )}
          {raising ? (
            <Limit session={session} s={s} onDone={() => setRaising(false)} />
          ) : (
            session.budgetChoices().length > 0 && (
              <p class="fine">
                <button type="button" class="link" onClick={() => setRaising(true)} data-action="raise-limit">
                  Raise your limit
                </button>
              </p>
            )
          )}
        </>
      ) : (
        <Limit session={session} s={s} />
      )}
      <FreeTaps s={s} />
      {closing && !closing.error ? (
        <p class="busy">
          <Spinner /> Withdrawing to {closing.to ? shortHash(closing.to, 10, 6) : "your address"}… {wait(now - closing.startedAt)}
        </p>
      ) : (
        <>
          <div class="actions">
            <button type="button" class="btn" onClick={onDetails} data-action="details">
              Receipts and details
            </button>
            <button type="button" class="btn btn-quiet" onClick={() => void session.withdraw()} data-action="withdraw">
              Withdraw
            </button>
            {!elsewhere && (
              <button type="button" class="link" onClick={() => setElsewhere(true)} data-action="withdraw-elsewhere">
                Withdraw to another address
              </button>
            )}
          </div>
          {elsewhere && (
            <form
              class="withdraw-to"
              onSubmit={(e) => {
                e.preventDefault();
                void session.withdraw(to);
              }}
            >
              <input type="text" inputMode="text" autoComplete="off" spellcheck={false} placeholder={s.chain === "mainnet" ? "ckb1…" : "ckt1…"} value={to} onInput={(e) => setTo((e.target as HTMLInputElement).value)} aria-label="CKB address to withdraw to" />
              <button type="submit" class="btn" disabled={!to.trim()} data-action="withdraw-to">
                Withdraw there
              </button>
            </form>
          )}
        </>
      )}
      {closing?.error && (
        <p class="error" role="alert">
          {closing.error}
        </p>
      )}
      {s.storage.webkit && s.storage.persisted !== true && (
        <p class="fine notice" data-notice="webkit-storage">
          This browser deletes a site's stored data after 7 days without a visit, and your channel lives in that data. Come back within a week, or withdraw when you're done.
          {s.env?.ios && !s.env.standalone && " A Home Screen shortcut doesn't help: it gets storage of its own, without this wallet."}
        </p>
      )}
    </section>
  );
}

/** Receipts, and the plumbing for anyone who wants to see it: keys, route, fee, addresses. */
export function WalletSheet({ session, s, onClose }: { session: PaySession; s: PayState; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);
  const receipts = session.receipts();
  const info = s.info;
  const explorer = explorerOf(s.chain);
  const save = (kind: "csv" | "json") => {
    const rows = session.exportReceipts();
    const name = `crowdcue-receipts-${new Date().toISOString().slice(0, 10)}.${kind}`;
    if (kind === "csv") download(name, "text/csv", csv(rows));
    else download(name, "application/json", `${JSON.stringify(rows, null, 2)}\n`);
  };
  return (
    <div class="sheet-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside class="sheet" role="dialog" aria-modal="true" aria-label="Receipts and details">
        <header>
          <h2>Receipts and details</h2>
          <button type="button" class="btn btn-quiet" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>

        <h3>Receipts</h3>
        {receipts.length === 0 ? (
          <p class="fine">No effect has fired from this wallet yet.</p>
        ) : (
          <>
            <p class="fine">
              {receipts.length} fired {receipts.length === 1 ? "tap" : "taps"} kept in this browser. Each row has the payment hash and its receipt, which anyone can check.
            </p>
            <div class="actions">
              <button type="button" class="btn" onClick={() => save("csv")}>
                Download CSV
              </button>
              <button type="button" class="btn" onClick={() => save("json")}>
                Download JSON
              </button>
            </div>
          </>
        )}

        <h3>How a tap is paid</h3>
        <p class="route">
          <span>You</span>
          <i>→</i>
          <span>Crowdcue hub</span>
          <i>→</i>
          <span>{info?.name ?? "Streamer"}</span>
        </p>
        <p class="fine">
          The payment is locked on its way to the streamer's own node and is only released to them when their overlay confirms the effect fired. If it doesn't, the lock is undone and nothing leaves your wallet.
          {info && ` The hub's fee is ${percent(info.hubFeeMillionths)} of each tap that fires.`}
        </p>

        {s.channel && (
          <>
            <h3>Your channel with the hub</h3>
            {s.channel.id && (
              <Row label="Channel">
                <Copyable value={s.channel.id} label="the channel's id">
                  {shortHash(s.channel.id, 10, 8)}
                </Copyable>
              </Row>
            )}
            {s.channel.fundingTx && (
              <Row label="Opened by">
                {explorer ? (
                  <a href={`${explorer}/transaction/${s.channel.fundingTx}`} target="_blank" rel="noreferrer" class="mono" data-link="funding-tx">
                    {shortHash(s.channel.fundingTx, 10, 8)}
                  </a>
                ) : (
                  <Copyable value={s.channel.fundingTx} label="the funding transaction">
                    {shortHash(s.channel.fundingTx, 10, 8)}
                  </Copyable>
                )}
              </Row>
            )}
            <Row label="Yours in it">{money(s, s.channel.balance)}</Row>
            {s.channel.held > 0n && <Row label="Locked in taps and pledges">{money(s, s.channel.held)}</Row>}
            <p class="fine">
              A tap's payment is settled or released within seconds: as soon as the overlay says whether the effect fired, or after 10 seconds without an answer. A pledge stays locked until its goal ends. If the streamer's node stopped answering altogether, the lock would undo itself, within a day at most, and the money would come back to your wallet on its own.
            </p>
          </>
        )}

        <h3>Who holds your money</h3>
        <p class="fine" data-notice="custody">
          Non-custodial in normal operation; force-closed balances are recovered by the operator's watchtower and returned automatically.
        </p>
        <p class="fine">
          Your money is in a payment channel between your wallet and the Crowdcue hub, on chain. Only your wallet can spend your side: closing the channel pays each side what the latest state says, and broadcasting an older state is penalised. The hub can delay or refuse a tap, but it can't take money out of the channel or settle a tap without the streamer's node.
        </p>
        <p class="fine">
          A browser can't watch the chain while its tab is closed, so your wallet hands its channel to the operator's watchtower. If the hub ever has to close your channel while you're away (an idle one, say, before this browser deletes its storage), the watchtower settles your side and sends it on to your address. In that one case the operator holds your balance for a short while, and the hub's{" "}
          <a href="/status">status page</a> counts every channel the hub has closed by force.
        </p>

        <h3>Keys and addresses</h3>
        {s.nodePubkey && (
          <Row label="Your wallet's node">
            <Copyable value={s.nodePubkey} label="your node key">
              {shortHash(s.nodePubkey, 10, 8)}
            </Copyable>
          </Row>
        )}
        {info && (
          <>
            <Row label="Streamer's node">
              <Copyable value={info.nodePubkey} label="the streamer's node key">
                {shortHash(info.nodePubkey, 10, 8)}
              </Copyable>
            </Row>
            <Row label="Hub">
              <Copyable value={info.hub.pubkey} label="the hub's node key">
                {shortHash(info.hub.pubkey, 10, 8)}
              </Copyable>
            </Row>
          </>
        )}
        <Row label="Opens with">{s.keys.source === "passkey" ? "Your passkey" : s.keys.source === "device" ? "Keys kept in this browser" : "…"}</Row>
        <Row label="Your address">
          <Copyable value={s.wallet.address} label="your wallet address">
            {shortHash(s.wallet.address, 12, 8)}
          </Copyable>
        </Row>
        <Row label="On that address">
          {s.wallet.l1 === null ? "…" : s.wallet.token !== undefined && s.wallet.token !== null ? `${money(s, s.wallet.token, 2)} and ${ckb(s.wallet.l1)} CKB` : `${ckb(s.wallet.l1)} CKB`}
          {explorer && s.wallet.address && (
            <>
              {" · "}
              <a href={`${explorer}/address/${s.wallet.address}`} target="_blank" rel="noreferrer" data-link="address">
                On the explorer
              </a>
            </>
          )}
        </Row>
        <Row label="Network">{s.chain === "dev" ? "Local test chain" : s.chain === "testnet" ? "CKB testnet" : s.chain === "mainnet" ? "CKB mainnet" : "…"}</Row>
        {s.keys.source === "passkey" && (
          <p class="fine">
            Your address comes from your passkey, so it is the same on every device that has it. Each device runs a wallet node of its own, which this browser keeps.
          </p>
        )}
        <p class="fine">
          This browser remembers the first node it saw for each streamer and refuses invoices that pay any other node. Every invoice is checked by your own wallet before it is paid: who it pays, how much, and that it can still be undone.
        </p>
      </aside>
    </div>
  );
}

/** The relay names another node for this streamer than the one this browser pinned. */
export function KeyChanged({ session, s }: { session: PaySession; s: PayState }) {
  const k = s.keyChanged!;
  const [sure, setSure] = useState(false);
  return (
    <div class="sheet-back">
      <div class="modal" role="alertdialog" aria-modal="true" aria-label="This streamer's node changed">
        <h2>This streamer's node changed</h2>
        <p>
          Taps pay the streamer's own node. Crowdcue now names a different node for <b>{s.info?.name}</b> than the one this browser saw before, so taps are off.
        </p>
        <Row label="Before">
          <span class="mono">{shortHash(k.known, 10, 8)}</span>
        </Row>
        <Row label="Now">
          <span class="mono">{shortHash(k.offered, 10, 8)}</span>
        </Row>
        <p class="fine">Streamers do move to a new node sometimes. Only continue if they have said so themselves, on stream or on their own channels.</p>
        <label class="check">
          <input type="checkbox" checked={sure} onChange={(e) => setSure((e.target as HTMLInputElement).checked)} /> The streamer confirmed they moved
        </label>
        <div class="actions">
          <button type="button" class="btn btn-primary" disabled={!sure} onClick={() => session.acceptNewKey()}>
            Pay the new node
          </button>
        </div>
      </div>
    </div>
  );
}
