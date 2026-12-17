import { PAUSE_COPY, type PauseReason } from "@crowdcue/protocol";
import { chromeIntent } from "../env.js";
import { useEffect, useState } from "preact/hooks";
import type { PaySession, PayState } from "../session.js";
import { Activity } from "./activity.js";
import { Wordmark } from "./bits.js";
import { ChatName } from "./chatname.js";
import { EffectGrid } from "./effects.js";
import { Goals } from "./goals.js";
import { useNow, useSession } from "./hooks.js";
import { RealMoney } from "./realmoney.js";
import { KeyChanged, WalletCard, WalletSheet } from "./wallet.js";

export function App({ session }: { session: PaySession }) {
  const s = useSession(session);
  const now = useNow(500);
  const [details, setDetails] = useState(false);

  if (s.stage === "not_found") {
    return (
      <Shell>
        <div class="lonely">
          <h1>No streamer here</h1>
          <p>
            Nobody on Crowdcue uses the name <b>{s.slug}</b>. Check the link on the stream or in the chat.
          </p>
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <StreamerHead s={s} />
      {s.env?.inApp && <InApp s={s} />}
      {s.offline && (
        <div class="banner banner-offline" role="status">
          <span class="dot" /> Can't reach Crowdcue right now. Trying again…
        </div>
      )}
      {(s.protection === "offline" || s.protection === "reconnecting") && (
        <div class="banner banner-offline" role="status" data-protection={s.protection}>
          <span class="dot" />{" "}
          {s.protection === "reconnecting"
            ? "Reconnecting your wallet's protection… Paid taps and pledges wait a moment."
            : "Your wallet's protection can't be reached, so paid taps and pledges are paused. Your money is safe in your channel. Trying again…"}
        </div>
      )}
      <div class="columns" data-stage={s.stage} data-free={(s.account?.sponsored?.left ?? 0) > 0 ? "yes" : "no"}>
        <div class="col-main">
          {s.info ? (
            <>
              <Goals session={session} s={s} now={now} />
              <EffectGrid session={session} s={s} now={now} />
            </>
          ) : s.stage === "loading" ? (
            <div class="grid" aria-hidden="true">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} class="card card-skeleton" />
              ))}
            </div>
          ) : (
            <div class="lonely">
              <h2>Not live right now</h2>
              <p>The effects appear here when the stream starts. You can set up your wallet meanwhile.</p>
            </div>
          )}
        </div>
        <div class="col-side">
          <RealMoney session={session} s={s} now={now} />
          {(!session.realMoney() || s.realMoneyAgreed) && <WalletCard session={session} s={s} now={now} onDetails={() => setDetails(true)} />}
          <ChatName session={session} s={s} now={now} />
          <Activity s={s} now={now} />
        </div>
      </div>
      {details && <WalletSheet session={session} s={s} onClose={() => setDetails(false)} />}
      {s.keyChanged && <KeyChanged session={session} s={s} />}
    </Shell>
  );
}

/** Apps' built-in browsers can't hold a passkey wallet, and lose what they store. */
function InApp({ s }: { s: PayState }) {
  const env = s.env!;
  return (
    <div class="banner banner-inapp" role="alert" data-inapp={env.inApp}>
      <span>
        <b>Open this page in your browser.</b> {env.inApp === "an app" ? "This app's" : `${env.inApp}'s`} built-in browser can't keep a wallet.{" "}
        {env.ios ? "Tap ··· or the share button, then “Open in Safari”." : !env.android ? "Copy the link into Chrome, Safari, Edge or Firefox." : ""}
      </span>
      {env.android && (
        <a class="btn" href={chromeIntent(location.href)} data-action="open-in-chrome">
          Open in Chrome
        </a>
      )}
    </div>
  );
}

function StreamerHead({ s }: { s: PayState }) {
  const info = s.info;
  const name = info?.name ?? s.slug;
  const live = !!info && !info.paused;
  return (
    <div class="streamer">
      <span class="avatar" aria-hidden="true">
        {name.slice(0, 1).toUpperCase()}
      </span>
      <div>
        <h1>{name}</h1>
        <p class={`status${live ? " status-live" : ""}`} data-live={live ? "yes" : "no"}>
          <span class="dot" />
          {!info ? (s.stage === "loading" ? "Loading…" : "Not live right now") : info.paused ? PAUSE_COPY[info.paused] : "Live · taking effects"}
        </p>
      </div>
    </div>
  );
}

function Shell({ children }: { children: preact.ComponentChildren }) {
  return (
    <div class="page">
      <header class="top">
        <Wordmark />
        <span class="tagline">Pay for an effect only if it fires</span>
      </header>
      <main>{children}</main>
      <footer class="foot">
        <a href="/privacy">Privacy</a>
      </footer>
    </div>
  );
}

interface StreamerRow {
  slug: string;
  name: string | null;
  online: boolean;
  paused: PauseReason | null;
}
/** Taking taps first, then online but paused, then offline; by name within each. */
const rank = (r: StreamerRow) => (r.online && r.paused === null ? 0 : r.online && r.paused !== "ended" ? 1 : 2);
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const stateOf = (r: StreamerRow) => (!r.online ? "Offline" : r.paused === null ? "Live: taking taps" : cap(PAUSE_COPY[r.paused].replace(/^The streamer's /, "its ").replace(/^The /, "")));

/** The page without a streamer's link: what this is, and the streamers on this hub. */
export function Landing() {
  const [rows, setRows] = useState<StreamerRow[] | null>(null);
  const [chain, setChain] = useState<string | null>(null);
  const [stage, setStage] = useState<{ url: string; slug: string } | null>(null);
  useEffect(() => {
    let stopped = false;
    const load = () =>
      fetch("/api/status", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { chain?: string; streamers?: StreamerRow[]; stage?: { url: string; slug: string } | null } | null) => {
          if (stopped || !j) return;
          setRows(Array.isArray(j.streamers) ? [...j.streamers].sort((a, b) => rank(a) - rank(b) || (a.name ?? a.slug).localeCompare(b.name ?? b.slug)) : []);
          setChain(j.chain ?? null);
          setStage(j.stage && /^https:\/\//.test(j.stage.url) ? j.stage : null);
        })
        .catch(() => undefined);
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, []);
  return (
    <Shell>
      <div class="lonely landing">
        <h1>Pay for stream effects only when they fire</h1>
        <p>
          Tap an effect on a streamer's page and it plays on their stream. The payment goes over Fiber straight to the streamer's own node, and it is held until the stream confirms the effect fired. If it doesn't fire, you aren't charged. A crowd goal that falls short releases every pledge.
        </p>
        {stage && (
          <div class="try-stage" data-stage>
            <h2>Try it now</h2>
            <p>
              The <a href={stage.url}>stage</a> is a stand-in streamer that is always live. Open it on one screen, then <a href={`/s/${encodeURIComponent(stage.slug)}`}>its pay page</a> on your phone, tap an effect, and watch it happen. The payment is real, with test CKB, and it is held until the effect has fired.
            </p>
          </div>
        )}
        <h2>Streamers on this hub</h2>
        {rows === null ? (
          <p class="fine">Loading…</p>
        ) : rows.length === 0 ? (
          <p class="fine">None yet. A streamer's own link opens their page.</p>
        ) : (
          <ul class="streamer-list" data-list="streamers">
            {rows.map((r) => (
              <li key={r.slug} data-slug={r.slug}>
                <a href={`/s/${encodeURIComponent(r.slug)}`}>{r.name ?? r.slug}</a>
                <span class={`status${rank(r) === 0 ? " status-live" : ""}`}>
                  <span class="dot" />
                  {stateOf(r)}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p class="fine">
          {chain === "testnet" || chain === null ? "Everything here runs on the CKB testnet, with test CKB that has no value." : `This hub runs on the CKB ${chain}.`} <a href="/status">Status and evidence</a>: the hub live, the load runs, the failure drills and the scripted runs.
        </p>
      </div>
    </Shell>
  );
}
