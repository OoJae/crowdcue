import { type TapRecord, tapText, verifyReceipt, whyText } from "@crowdcue/viewer";
import { useEffect, useState } from "preact/hooks";
import { ago, money, shortHash } from "../format.js";
import type { PayState } from "../session.js";
import { Check, Copyable, Row, Spinner } from "./bits.js";

export function Activity({ s, now }: { s: PayState; now: number }) {
  const [open, setOpen] = useState<string | null>(null);
  const emoji = (t: TapRecord) => (t.goalId ? (s.info?.goals.find((g) => g.id === t.goalId)?.options.find((o) => o.id === t.optionId)?.emoji ?? "🎯") : (s.info?.effects.find((e) => e.id === t.effectId)?.emoji ?? "✨"));
  return (
    <section class="panel activity" aria-label="Your taps">
      <h2>Your taps</h2>
      {s.taps.length === 0 ? (
        <p class="empty">Tap an effect and it shows up here: fired and charged, or not fired and not charged. Pledges too: charged only if their goal hits.</p>
      ) : (
        <ul aria-live="polite">
          {s.taps.map((t) => (
            <TapRow key={t.id} t={t} emoji={emoji(t)} now={now} open={open === t.id} onToggle={() => setOpen(open === t.id ? null : t.id)} />
          ))}
        </ul>
      )}
    </section>
  );
}

function TapRow({ t, emoji, now, open, onToggle }: { t: TapRecord; emoji: string; now: number; open: boolean; onToggle: () => void }) {
  const fired = t.phase === "fired";
  const ended = fired || t.phase === "not_charged";
  const total = BigInt(t.amount ?? "0") + BigInt(t.fee ?? "0");
  return (
    <li class={`tap tap-${t.phase}`} data-phase={t.phase}>
      <span class="tap-emoji" aria-hidden="true">
        {emoji}
      </span>
      <div class="tap-main">
        <div class="tap-top">
          <span class="tap-name">
            {t.effectName}
            {t.goalId && t.optionLabel && t.optionLabel !== t.effectName ? ` · ${t.optionLabel}` : ""}
          </span>
          <span class="tap-money">{t.sponsored ? (fired ? "free" : "") : fired ? `−${money(total, t)}` : t.phase === "not_charged" ? "not charged" : ""}</span>
        </div>
        {t.message !== undefined && <q class="tap-message">{t.message}</q>}
        {t.track && (
          <span class="tap-song">
            ♪ {t.track.title}
            {t.track.artist ? ` — ${t.track.artist}` : ""}
          </span>
        )}
        <div class={`tap-sub${t.message !== undefined || t.track ? " tap-sub-long" : ""}`}>
          {!ended && <Spinner size={11} />}
          {fired && (
            <span class="ok">
              <Check />
            </span>
          )}
          <span>
            {tapText(t, now)}
            {t.phase === "not_charged" && t.why ? `: ${whyText(t.why)}` : ""}
          </span>
          <span class="tap-when">{ago(t.endedAt ?? t.startedAt, now)}</span>
          {fired && t.hash && !t.sponsored && (
            <button type="button" class="link" onClick={onToggle} aria-expanded={open}>
              {open ? "Hide receipt" : "Receipt"}
            </button>
          )}
        </div>
        {open && fired && <Receipt t={t} />}
      </div>
    </li>
  );
}

/** A fired tap's proof: the preimage only exists for the payer once the streamer's node took the payment. */
export function Receipt({ t }: { t: TapRecord }) {
  const [valid, setValid] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    if (t.hash && t.preimage) void verifyReceipt(t.hash, t.preimage).then((ok) => live && setValid(ok));
    else setValid(false);
    return () => {
      live = false;
    };
  }, [t.hash, t.preimage]);
  return (
    <div class="receipt">
      <Row label="To the streamer">
        {money(t.amount ?? "0", t)}
      </Row>
      <Row label="Hub fee">
        {money(t.fee ?? "0", t)}
      </Row>
      <Row label="Payment">{t.hash ? <Copyable value={t.hash} label="payment hash">{shortHash(t.hash, 10, 8)}</Copyable> : "—"}</Row>
      <Row label="Receipt">{t.preimage ? <Copyable value={t.preimage} label="receipt">{shortHash(t.preimage, 10, 8)}</Copyable> : "—"}</Row>
      <p class={`receipt-check${valid ? " ok" : ""}`}>
        {valid === null ? "Checking the receipt…" : valid ? "Checked in this browser: the receipt hashes to the payment (SHA-256). Only a payment the streamer's node accepted reveals it." : "This receipt doesn't match its payment."}
      </p>
    </div>
  );
}
