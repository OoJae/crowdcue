import { useState } from "preact/hooks";
import { amount, approxUsd, priceText, wait } from "../format.js";
import type { PaySession, PayState } from "../session.js";

/** Countries this hub isn't offered in (buildplan §10: Indonesia excluded; Nigeria only through a licensed partner; the Philippines test chains only). */
export const NOT_OFFERED_IN = "Indonesia, Nigeria or the Philippines";

const ckb = (shannons: string) => `${amount(shannons, 8, 2)} CKB`;
/** "14 h", "3 h 20 min", or a short wait as `wait` writes it. */
const hours = (ms: number) => {
  if (ms < 3_600_000) return wait(ms);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h >= 10 || m === 0 ? `${h} h` : `${h} h ${m} min`;
};

/**
 * A hub that carries real money (info.hub.realMoney) says so, with its caps, before any money moves:
 * the viewer ticks that they are an adult where they live and not where it isn't offered. Once they
 * have, a short line keeps the caps in view.
 */
export function RealMoney({ session, s, now }: { session: PaySession; s: PayState; now: number }) {
  const caps = session.realMoney();
  const [sure, setSure] = useState(false);
  if (!caps || !s.info) return null;
  const mainnet = s.chain === "mainnet";
  const today = s.info.realMoney;
  const price = s.info.hub.ckbPrice;
  const usd = (shannons: string) => (approxUsd(shannons, { symbol: "CKB", decimals: 8 }, price) ?? "").replace(/^≈ /, "≈\u00a0");
  const streamLine = `A stream takes at most ${ckb(caps.perStreamerPerDay)} a day${today ? `; this one has taken ${ckb(today.takenToday)} today (the day ends at midnight UTC, in ${hours(Math.max(0, today.resetsAt - now))})` : ""}.`;

  if (s.realMoneyAgreed) {
    return (
      <p class="realmoney-line" data-realmoney="agreed">
        <b>{mainnet ? "Real CKB" : "Real-money caps"}</b> · up to {ckb(caps.perViewerPerDay)} a day from your wallet, {ckb(caps.maxPrice)} a tap. {today ? `This stream: ${ckb(today.takenToday)} of ${ckb(caps.perStreamerPerDay)} today.` : ""}
      </p>
    );
  }

  return (
    <section class="panel realmoney" data-realmoney="ask" aria-labelledby="realmoney-title">
      <h2 id="realmoney-title">{mainnet ? "This is real money" : "Real-money caps, on a test chain"}</h2>
      <p class="lede">
        {mainnet
          ? "This hub takes real CKB on the CKB mainnet. Crowdcue is an early experiment: bring only what you'd be fine losing."
          : "This hub runs with the caps it would have on mainnet, with test CKB that has no value."}
      </p>
      <ul class="realmoney-caps">
        <li>One channel holds at most {ckb(caps.maxChannel)}, its 100 CKB deposit included.</li>
        <li>An effect or a pledge costs at most {ckb(caps.maxPrice)}.</li>
        <li>Your wallet can spend at most {ckb(caps.perViewerPerDay)} a day here, the hub's fee included.</li>
        <li>{streamLine}</li>
      </ul>
      {s.info.hub.ckbPrice && (
        <p class="realmoney-usd" data-realmoney-usd>
          {mainnet ? "In dollars" : "On mainnet these caps would be"}, at {priceText(s.info.hub.ckbPrice)}: a channel holds at most {usd(caps.maxChannel)}, a tap costs at most {usd(caps.maxPrice)}, and your wallet spends at most {usd(caps.perViewerPerDay)} a day.
        </p>
      )}
      <p class="fine">
        Nobody is given CKB here: no free taps, no funded channels. A payment is held until the effect fires and released if it doesn't. Your channel is yours; if it is ever closed by force, the operator's watchtower takes your share and sends it back to your wallet's address. Not offered in {NOT_OFFERED_IN}.
      </p>
      <label class="check">
        <input type="checkbox" checked={sure} onChange={(e) => setSure((e.target as HTMLInputElement).checked)} data-action="realmoney-sure" />
        <span>I'm 18 or over, an adult where I live, and not in {NOT_OFFERED_IN}.</span>
      </label>
      <button type="button" class="btn btn-primary" disabled={!sure} onClick={() => session.agreeRealMoney()} data-action="realmoney-agree">
        Continue
      </button>
    </section>
  );
}
