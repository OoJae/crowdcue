import { type LiveEffect, MESSAGE_PROBLEM_COPY, PAUSE_COPY, cleanMessage, messageLength, messageProblem } from "@crowdcue/protocol";
import { type TapRecord, hubFee, messageText, whyText } from "@crowdcue/viewer";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { amount, approxUsd, figure, money, percent, priceText, signOf, wait } from "../format.js";
import type { PaySession, PayState } from "../session.js";
import { Check, Spinner } from "./bits.js";

const inFlight = (t: TapRecord) => t.phase === "requesting" || t.phase === "paying" || t.phase === "held";
/** How long a card keeps showing how its last tap ended. */
const FLASH_MS = 2600;

export function EffectGrid({ session, s, now }: { session: PaySession; s: PayState; now: number }) {
  const info = s.info;
  if (!info) return null;
  const { symbol, decimals } = info.asset;
  const unit = info.asset;
  const walletReady = s.stage === "ready" && !(s.closing && !s.closing.error);
  const sp = s.account?.sponsored;
  const anyTappable = info.effects.some((e) => !session.cannotTap(e.id));
  const [composing, setComposing] = useState<string | null>(null);
  const writing = composing ? info.effects.find((e) => e.id === composing && e.message) : undefined;
  const picking = composing ? info.effects.find((e) => e.id === composing && e.request) : undefined;
  return (
    <section class="effects" aria-label="Effects">
      {info.paused && (
        <div class="banner banner-paused" role="status">
          <span class="dot" />{" "}
          {info.paused === "starting"
            ? "The stream is getting ready. Effects turn on by themselves; nothing can be charged meanwhile."
            : `${PAUSE_COPY[info.paused]}. Effects are off until it is back; nothing can be charged meanwhile.`}
        </div>
      )}
      <div class={`grid${info.paused || !anyTappable ? " grid-off" : ""}`}>
        {info.effects.map((effect) => (
          <EffectCard key={effect.id} effect={effect} session={session} s={s} now={now} walletReady={walletReady} onCompose={() => setComposing(composing === effect.id ? null : effect.id)} composing={composing === effect.id} />
        ))}
      </div>
      {writing && <Composer effect={writing} session={session} s={s} onClose={() => setComposing(null)} />}
      {picking && <SongPicker key={picking.id} effect={picking} session={session} s={s} onClose={() => setComposing(null)} />}
      {sp && sp.left > 0 ? (
        <p class="terms terms-free">
          {sp.left} free {sp.left === 1 ? "tap" : "taps"} left, for effects up to {money(BigInt(sp.maxPrice), unit)}. A free tap that doesn't fire isn't used up.
        </p>
      ) : (
        !s.account &&
        info.sponsored && (
          <p class="terms terms-free">
            Your first {info.sponsored.perViewer} taps are free, for effects up to {money(BigInt(info.sponsored.maxPrice), unit)}.
          </p>
        )
      )}
      <p class="terms">
        Prices are in {signOf(unit) ? (s.chain === "mainnet" ? "dollars" : "test dollars") : symbol}. {info.name} gets the whole price; the hub adds {percent(info.hubFeeMillionths)} on top. You are charged only if the effect fires on stream; otherwise the money never leaves your wallet.
      </p>
      {info.hub.ckbPrice && decimals === 8 && symbol === "CKB" && s.chain === "mainnet" && (
        <p class="terms terms-quiet" data-ckb-price>
          The ≈ figures use the hub's price, {priceText(info.hub.ckbPrice)}. You are always charged the exact CKB.
        </p>
      )}
      {decimals === 8 && symbol === "CKB" && s.chain !== "mainnet" && (
        <p class="terms terms-quiet" data-ckb-price={info.hub.ckbPrice ? "" : undefined}>
          This is {s.chain === "dev" ? "a local test chain" : "the CKB testnet"}: the CKB here has no value.
          {info.hub.ckbPrice && <> The ≈ figures show what the same CKB would cost on mainnet, at {priceText(info.hub.ckbPrice)}.</>}
        </p>
      )}
      {signOf(unit) && s.chain !== "mainnet" && <p class="terms terms-quiet">These dollars are a token minted for testing on {s.chain === "dev" ? "a local test chain" : "the CKB testnet"}: they have no value.</p>}
    </section>
  );
}

/** "2 each per 10 min": the streamer's limit for one viewer. */
function limitText(l: { count: number; windowMs: number }): string {
  const min = Math.round(l.windowMs / 60_000);
  const per = min % 60 === 0 ? (min === 60 ? "hour" : `${min / 60} h`) : `${min} min`;
  return `${l.count === 1 ? "Once" : `${l.count} times`} each per ${per}`;
}

function EffectCard({ effect, session, s, now, walletReady, onCompose, composing }: { effect: LiveEffect; session: PaySession; s: PayState; now: number; walletReady: boolean; onCompose: () => void; composing: boolean }) {
  const info = s.info!;
  const { symbol, decimals } = info.asset;
  const unit = info.asset;
  const price = BigInt(effect.price);
  const total = price + hubFee(price, info.hubFeeMillionths);
  const mine = s.taps.filter((t) => t.effectId === effect.id);
  const pending = mine.filter(inFlight).length;
  const last = mine.find((t) => t.endedAt !== undefined && now - t.endedAt < FLASH_MS);
  const coolingMs = effect.readyAt !== undefined && effect.readyAt > now ? effect.readyAt - now : 0;
  // Before sign-in the relay's published terms say which taps would be free; after, the viewer's own count.
  const free = session.canTapFree(effect.id) || session.freeAtStart(effect.id);
  const why = session.cannotTap(effect.id);
  const limitWait = effect.viewerLimit ? session.viewerLimitWait(effect.id, now) : 0;
  const short = !free && walletReady && s.channel !== null && s.channel.balance < total;
  const usd = approxUsd(price, unit, info.hub.ckbPrice);

  let hint: string | null = null;
  const overCap = !!info.hub.realMoney && BigInt(effect.price) > BigInt(info.hub.realMoney.maxPrice);
  if (overCap) hint = "Above this hub's limit";
  else if (!effect.available) hint = "Unavailable right now";
  else if (coolingMs > 0) hint = `Ready in ${wait(coolingMs)}`;
  else if (limitWait === null) hint = "Waiting on your last taps";
  else if (limitWait > 0) hint = `Yours again in ${wait(limitWait)}`;
  else if (short) hint = "Not enough balance";
  else if (why === "terms") hint = "Read the terms first";
  else if (why === "budget") hint = "Set your limit first";
  else if (why === "protection") hint = "Paused for a moment";
  else if (why === "reconnecting") hint = "Reconnecting…";
  else if (why === "limit") hint = "Over your limit";
  // A tap here also makes the wallet. Where free taps exist, a paid effect waits for the setup.
  else if (s.stage === "signin" && !info.paused) hint = free || !info.sponsored ? "Tap to start" : "Paid, after setup";
  const disabled = !!why || coolingMs > 0 || short;

  const flash = pending > 0 ? "firing" : last?.phase === "fired" ? "fired" : last?.phase === "not_charged" ? "missed" : null;
  const slow = mine.some((t) => inFlight(t) && t.slow);
  // A message or song can wait minutes for the streamer: say where the newest one stands.
  const opens = !!(effect.message || effect.request);
  const waitingMessage = opens ? mine.find(inFlight) : undefined;

  return (
    <button
      type="button"
      class={`card${flash ? ` card-${flash}` : ""}${hint ? " card-dim" : ""}${composing ? " card-composing" : ""}`}
      disabled={disabled}
      // Before sign-in, a message or song effect's click unlocks the wallet first, then asks what to send.
      onClick={() => (!opens ? void session.tap(effect.id) : s.stage === "signin" ? void session.tap(effect.id).then(() => session.state.stage !== "signin" && onCompose()) : onCompose())}
      aria-expanded={opens ? composing : undefined}
      data-effect={effect.id}
      data-state={flash ?? (disabled ? "off" : "idle")}
      data-free={free ? "yes" : "no"}
      aria-label={`${effect.name}, ${money(price, unit)}${hint ? `, ${hint}` : ""}`}
    >
      {coolingMs > 0 && effect.cooldownMs > 0 && <span class="card-cooldown" style={{ transform: `scaleX(${Math.min(1, coolingMs / effect.cooldownMs)})` }} />}
      <span class="card-emoji" aria-hidden="true">
        {effect.emoji ?? "✨"}
      </span>
      <span class="card-name">{effect.name}</span>
      {effect.description && <span class="card-desc">{effect.description}</span>}
      {effect.viewerLimit && <span class="card-limit">{limitText(effect.viewerLimit)}</span>}
      <span class="card-foot">
        <span class="card-price">
          {signOf(unit) ? figure(price, unit) : <>{amount(price, unit.decimals)} <small>{unit.symbol}</small></>}
          {free && <b class="card-free">Free</b>}
          {usd && <span class="card-usd">{usd}</span>}
        </span>
        {hint && <span class="card-hint">{hint}</span>}
      </span>
      <span class="card-status" aria-live="polite">
        {flash === "firing" && (
          <>
            <Spinner size={14} /> {waitingMessage ? messageText(waitingMessage, now, true) : slow ? "Checking…" : "Firing…"}
            {pending > 1 && <b class="count">×{pending}</b>}
          </>
        )}
        {flash === "fired" && (
          <>
            <Check /> {last?.sponsored ? "Fired, free" : last?.track ? "Playing on stream" : last?.message !== undefined ? "Read on stream" : "Fired"}
          </>
        )}
        {flash === "missed" && (
          <>
            <span>{last?.sponsored ? (last.why?.kind === "refused" ? "Didn't fire" : "Free tap kept") : "Not charged"}</span>
            {last?.why && <span class="card-status-why">{whyText(last.why)}</span>}
          </>
        )}
      </span>
    </button>
  );
}

/**
 * Writing a message to be read out. Checked as it is typed, the way the relay checks it; sent with
 * the tap. The viewer is charged only once it has been read on stream.
 */
function Composer({ effect, session, s, onClose }: { effect: LiveEffect; session: PaySession; s: PayState; onClose: () => void }) {
  const [text, setText] = useState("");
  const form = useRef<HTMLFormElement>(null);
  // It opens under the grid: bring all of it, Send included, on screen.
  useEffect(() => form.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), []);
  const settings = effect.message!;
  const info = s.info!;
  const { symbol, decimals } = info.asset;
  const unit = info.asset;
  const price = BigInt(effect.price);
  const total = price + hubFee(price, info.hubFeeMillionths);
  const clean = cleanMessage(text);
  const used = messageLength(clean);
  const problem = messageProblem(clean, settings.maxChars);
  const why = session.cannotTap(effect.id);
  const send = () => {
    if (problem || why) return;
    void session.tap(effect.id, { message: clean });
    setText("");
    onClose();
  };
  return (
    <form
      ref={form}
      class="composer"
      data-composer={effect.id}
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <label class="composer-label" for={`msg-${effect.id}`}>
        {effect.emoji ?? "💬"} {effect.name}: your message
      </label>
      <textarea
        id={`msg-${effect.id}`}
        class="composer-text"
        rows={3}
        value={text}
        maxLength={settings.maxChars * 4}
        placeholder="Say something to the stream"
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            send();
          }
          if (e.key === "Escape") onClose();
        }}
        autoFocus
      />
      <div class="composer-meta">
        <span class={`composer-count${used > settings.maxChars ? " over" : ""}`}>
          {used}/{settings.maxChars}
        </span>
        {text && problem && problem !== "empty" && <span class="composer-problem">{MESSAGE_PROBLEM_COPY[problem]}</span>}
      </div>
      <p class="terms">
        {settings.review ? `The streamer approves each message first (within ${inWords(settings.reviewMs)}), and they are read out one at a time.` : "Messages are read out one at a time."} You're charged only if yours is read on stream. No links.
      </p>
      <div class="composer-actions">
        <button type="button" class="btn btn-quiet" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" class="btn btn-primary composer-send" disabled={!!problem || !!why} data-action="send-message">
          Send · {money(total, unit)}
        </button>
      </div>
    </form>
  );
}

/** Above this many songs, the list gets a search box. */
const SEARCH_FROM = 8;

/**
 * Picking a song to request from the streamer's list. Sent with the tap; the viewer is charged
 * only once the song starts playing on stream.
 */
function SongPicker({ effect, session, s, onClose }: { effect: LiveEffect; session: PaySession; s: PayState; onClose: () => void }) {
  const settings = effect.request!;
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const form = useRef<HTMLFormElement>(null);
  // Before the first paint and at once, not smoothly: the viewer sees the whole list, Request included,
  // without scrolling (a quick pick would cut a smooth scroll short).
  useLayoutEffect(() => form.current?.scrollIntoView({ block: "nearest" }), []);
  const info = s.info!;
  const { symbol, decimals } = info.asset;
  const unit = info.asset;
  const price = BigInt(effect.price);
  const total = price + hubFee(price, info.hubFeeMillionths);
  const why = session.cannotTap(effect.id);
  const q = query.trim().toLowerCase();
  const shown = q ? settings.tracks.filter((t) => `${t.title} ${t.artist ?? ""}`.toLowerCase().includes(q)) : settings.tracks;
  const song = settings.tracks.find((t) => t.id === picked);
  const send = () => {
    if (!song || why) return;
    void session.tap(effect.id, { trackId: song.id });
    onClose();
  };
  return (
    <form
      ref={form}
      class="composer picker"
      data-picker={effect.id}
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <p class="composer-label" id={`songs-${effect.id}`}>
        {effect.emoji ?? "🎵"} {effect.name}: pick a song
      </p>
      {settings.tracks.length > SEARCH_FROM && (
        <input class="picker-search" type="search" value={query} placeholder="Search the list" aria-label="Search the songs" onInput={(e) => setQuery((e.target as HTMLInputElement).value)} autoFocus />
      )}
      <div class="picker-list" role="radiogroup" aria-labelledby={`songs-${effect.id}`}>
        {shown.map((t) => (
          <label key={t.id} class={`picker-song${picked === t.id ? " picked" : ""}`} data-song={t.id}>
            <input type="radio" name={`song-${effect.id}`} value={t.id} checked={picked === t.id} onChange={() => setPicked(t.id)} />
            <span class="picker-title">{t.title}</span>
            {t.artist && <span class="picker-artist">{t.artist}</span>}
            {t.durationMs !== undefined && <span class="picker-length">{clock(t.durationMs)}</span>}
          </label>
        ))}
        {shown.length === 0 && <p class="picker-none">No song on the list matches “{query.trim()}”.</p>}
      </div>
      <p class="terms">
        {settings.review ? `The streamer approves each request first (within ${inWords(settings.reviewMs)}), and songs play one at a time.` : "Songs play one at a time, in the order they were requested."} You're charged only if yours starts playing on stream.
      </p>
      <div class="composer-actions">
        <button type="button" class="btn btn-quiet" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" class="btn btn-primary composer-send" disabled={!song || !!why} data-action="request-song">
          Request · {money(total, unit)}
        </button>
      </div>
    </form>
  );
}

/** "3:05": a song's length. */
function clock(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "2 minutes", "90 seconds": how long the streamer has to approve, for a sentence. */
function inWords(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s % 60 === 0) return `${s / 60} minute${s === 60 ? "" : "s"}`;
  return s < 120 ? `${s} seconds` : wait(ms);
}
