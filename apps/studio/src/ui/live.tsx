/** The studio's live panels. Each draws part of `state.live` and calls the session for actions. */
import type { GoalSpec, GoalView } from "@crowdcue/protocol";
import { useEffect, useState } from "preact/hooks";
import { PAUSED_FOR_STREAMER, RELEASE_FOR_STREAMER, type Unit, ago, amount, approxUsd, figure, money, parseAmount, priceText, shortHash, signOf, wait } from "../format.js";
import { useCopied, useNow } from "../hooks.js";
import type { Live, LiveTap, StudioSession, StudioState, TestView } from "../session.js";

type P = { s: StudioState; session: StudioSession };

/** A big figure with its unit: "$4.20", or "4.2" with a small "CKB" after it. */
const Big = ({ v, unit }: { v: bigint | string; unit: Unit }) =>
  signOf(unit) ? (
    <>{figure(v, unit)}</>
  ) : (
    <>
      {amount(v, unit.decimals)} <small>{unit.symbol}</small>
    </>
  );

/** An amount in approximate dollars at the hub's price, with the price and its date on hover; nothing without a price. */
const Usd = ({ v, live, tag }: { v: bigint | string; live: Live | null | undefined; tag: string }) => {
  const text = live ? approxUsd(v, live.unit, live.ckbPrice) : null;
  if (!text || !live?.ckbPrice) return null;
  return (
    <span class="usd" data-usd={tag} title={`At ${priceText(live.ckbPrice)}, set by the hub. Display only: what you take is exact CKB.`}>
      {text}
    </span>
  );
};

/** A viewer's name, or nothing while stream-safe hides it. */
const who = (s: StudioState, viewer?: string) => (s.streamSafe ? "a viewer" : (viewer ?? "a viewer"));

export function StatusPill({ live }: { live: Live }) {
  const paused = live.status.paused;
  // Off air because the overlay's page is hidden in a browser, not because of OBS.
  const why = paused === "off_air" && live.overlay.hidden ? "The overlay's page is hidden: show it, or put it in OBS" : paused ? PAUSED_FOR_STREAMER[paused] : undefined;
  return (
    <span class={`pill ${paused ? "paused" : "live"}`} data-status={paused ?? "taking"} title={why}>
      <span class="pill-dot" aria-hidden="true" />
      {paused === "ended" ? "Stream ended" : paused ? `Paused · ${why}` : "Taking effects"}
    </span>
  );
}

export function Tiles({ live }: { live: Live }) {
  const inFlight = live.stats.firing + live.stats.queued;
  return (
    <section class="tiles" aria-label="The last 24 hours">
      <div class="tile" data-tile="fired">
        <span class="tile-value">{live.day.fired}</span>
        <span class="tile-label">fired and charged · 24 h</span>
      </div>
      <div class="tile" data-tile="earned">
        <span class="tile-value">
          <Big v={live.day.earned} unit={live.unit} />
        </span>
        <Usd v={live.day.earned} live={live} tag="day" />
        <span class="tile-label">to your node · 24 h</span>
      </div>
      <div class="tile" data-tile="released">
        <span class="tile-value">{live.day.notCharged}</span>
        <span class="tile-label">didn't fire, not charged · 24 h</span>
      </div>
      <div class="tile" data-tile="inflight">
        <span class="tile-value">{inFlight}</span>
        <span class="tile-label">firing right now</span>
      </div>
    </section>
  );
}

export function Review({ s, session }: P) {
  const now = useNow(500);
  const items = s.live?.review ?? [];
  return (
    <section class="panel" aria-labelledby="review-h" data-panel="review">
      <h2 id="review-h">
        To approve {items.length > 0 && <span class="count">{items.length}</span>}
      </h2>
      {items.length === 0 ? (
        <p class="empty">Nothing waiting. Messages, and song requests set to be reviewed, show up here; the viewer is charged only once one is read or playing.</p>
      ) : (
        <ul class="review">
          {items.map((m) => (
            <li key={m.hash} class="review-item" data-review={m.hash}>
              <div class="review-head">
                <strong>{m.effectName}</strong> <span class="muted">from {who(s, m.viewerName)}</span>
                <span class="review-left" title="Released, not charged, if you don't decide by then">
                  {wait(m.until - now)}
                </span>
              </div>
              <p class={`review-body ${s.streamSafe ? "masked" : ""}`} data-review-body>
                {m.track ? `♪ ${m.track.title}${m.track.artist ? ` — ${m.track.artist}` : ""}` : `“${m.message ?? ""}”`}
              </p>
              <div class="row">
                <button type="button" class="btn primary small" disabled={!!s.busy} onClick={() => void session.decide(m.hash, "approve")} data-action="approve">
                  {m.line === "music" ? "Play it" : "Read it"}
                </button>
                <button type="button" class="btn small" disabled={!!s.busy} onClick={() => void session.decide(m.hash, "skip")} data-action="skip">
                  Skip · not charged
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function goalLine(g: GoalView, unit: Unit): string {
  const sum = g.options.reduce((a, o) => a + BigInt(o.total), 0n);
  const n = g.options.reduce((a, o) => a + o.pledges, 0);
  if (g.phase === "open") return g.kind === "goal" ? `${signOf(unit) ? figure(sum, unit) : amount(sum, unit.decimals)} of ${money(g.target ?? "0", unit)} · ${n} pledge${n === 1 ? "" : "s"}` : `${n} pledge${n === 1 ? "" : "s"}`;
  if (g.phase === "closing") return "Time's up: deciding…";
  if (g.result === "cancelled") return "Cancelled: every pledge released";
  if (n === 0) return "Ended with no pledges";
  if (g.kind === "vote") {
    const picked = g.options.find((o) => o.id === g.winner);
    return g.result === "hit" && picked ? `${picked.label} picked · ${money(g.charged ?? "0", unit)} charged, the rest released` : "No option reached its minimum: every pledge released";
  }
  if (g.result === "hit") return `Reached · ${g.reward?.name ?? "the reward"} fired · ${money(g.charged ?? "0", unit)} charged`;
  return g.mode === "all_pay" ? `Missed · ${money(g.charged ?? "0", unit)} charged anyway (all-pay)` : "Missed: every pledge released";
}

export function Goals({ s, session, canStart }: P & { canStart: boolean }) {
  const now = useNow(1000);
  const live = s.live!;
  const d = live.unit.decimals;
  const goals = [...live.goals].sort((a, b) => (a.phase === "ended" ? 1 : 0) - (b.phase === "ended" ? 1 : 0) || b.startedAt - a.startedAt);
  const [open, setOpen] = useState(false);
  return (
    <section class="panel" aria-labelledby="goals-h" data-panel="goals">
      <h2 id="goals-h">Goals and votes</h2>
      {goals.length === 0 && <p class="empty">No goal or vote right now.</p>}
      <ul class="goals">
        {goals.map((g) => {
          const sum = g.options.reduce((a, o) => a + BigInt(o.total), 0n);
          const pct = g.kind === "goal" && g.target ? Math.min(100, Number((sum * 100n) / BigInt(g.target))) : 0;
          return (
            <li key={g.id} class={`goal ${g.phase}`} data-goal={g.id} data-phase={g.phase}>
              <div class="goal-head">
                <strong>{g.title}</strong>
                <span class="muted">{g.kind === "vote" ? "vote" : g.mode === "all_pay" ? "all-pay goal" : "goal"}</span>
                {g.phase === "open" && <span class="goal-left">{wait(g.endsAt - now)} left</span>}
              </div>
              {g.kind === "goal" ? (
                <div class="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ width: `${pct}%` }} />
                </div>
              ) : (
                <ul class="vote">
                  {g.options.map((o) => (
                    <li key={o.id} class={g.winner === o.id ? "picked" : ""}>
                      {o.emoji ? `${o.emoji} ` : ""}
                      {o.label} <span class="muted">{figure(o.total, live.unit)} · {o.pledges}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p class="goal-line" data-goal-line>
                {goalLine(g, live.unit)}
              </p>
              {g.phase === "open" && (
                <div class="row">
                  <button type="button" class="btn small" disabled={!!s.busy} onClick={() => void session.endGoal(g.id, "close")} data-action="close-goal">
                    Decide now
                  </button>
                  <button type="button" class="btn small quiet" disabled={!!s.busy} onClick={() => void session.endGoal(g.id, "cancel")} data-action="cancel-goal">
                    Call it off · release every pledge
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {canStart &&
        (open ? (
          <GoalForm s={s} session={session} onDone={() => setOpen(false)} />
        ) : (
          <button type="button" class="btn" onClick={() => setOpen(true)} data-action="new-goal">
            Start a goal or vote
          </button>
        ))}
    </section>
  );
}

function GoalForm({ s, session, onDone }: P & { onDone: () => void }) {
  const live = s.live!;
  const { decimals: d, symbol } = live.unit;
  const one = 10n ** BigInt(d);
  const effects = live.effects;
  const [kind, setKind] = useState<"goal" | "all_pay" | "vote">("goal");
  const [title, setTitle] = useState("");
  const [target, setTarget] = useState(amount(one * 3n, d));
  const [minutes, setMinutes] = useState("2");
  const [reward, setReward] = useState(effects.find((e) => e.kind !== "overlay.alert")?.id ?? effects[0]?.id ?? "");
  const [picked, setPicked] = useState<string[]>(effects.filter((e) => e.kind !== "overlay.alert" && !e.kind.startsWith("overlay.t")).slice(0, 3).map((e) => e.id));
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => setProblem(null), [kind, title, target, minutes, reward, picked]);

  const submit = async () => {
    const durationMs = Math.round(Number(minutes) * 60_000);
    if (!(durationMs >= 10_000 && durationMs <= 30 * 60_000)) return setProblem("A goal runs from 10 seconds to 30 minutes.");
    const pledges = { minPledge: (one / 20n).toString(), maxPledge: (one * 2n).toString(), suggested: [one / 10n, one / 4n, one / 2n, one].map(String) };
    let spec: GoalSpec;
    if (kind === "vote") {
      if (picked.length < 2) return setProblem("Pick 2 to 6 effects for viewers to choose between.");
      const chosen = picked.map((id) => effects.find((e) => e.id === id)!).filter(Boolean);
      spec = { kind: "vote", mode: "refundable", title: title.trim() || "Which one next?", options: chosen.map((e) => ({ id: e.id, label: e.name.slice(0, 40), ...(e.emoji ? { emoji: e.emoji } : {}), effectId: e.id })), durationMs, ...pledges };
    } else {
      const t = parseAmount(target, d);
      if (!t) return setProblem(`The target is an amount of ${symbol}, like 3 or 2.5.`);
      const name = effects.find((e) => e.id === reward)?.name ?? "the reward";
      const label = (title.trim() || name).slice(0, 40);
      spec = { kind: "goal", mode: kind === "all_pay" ? "all_pay" : "refundable", title: title.trim() || name, target: t.toString(), options: [{ id: "go", label }], rewardEffectId: reward, durationMs, ...pledges };
    }
    if (await session.startGoal(spec)) onDone();
  };

  return (
    <form
      class="goal-form stack"
      data-form="goal"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div class="seg" role="radiogroup" aria-label="Kind">
        {(
          [
            ["goal", "Goal"],
            ["all_pay", "All-pay goal"],
            ["vote", "Vote"],
          ] as const
        ).map(([k, label]) => (
          <label key={k} class={kind === k ? "on" : ""}>
            <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} data-kind={k} />
            {label}
          </label>
        ))}
      </div>
      <p class="fine">
        {kind === "goal" && "Pledges are held. If the target is reached in time, the reward fires and they are charged; if not, every pledge is released."}
        {kind === "all_pay" && "Pledges are charged when time is up, reached or not. The reward fires if it is reached."}
        {kind === "vote" && "Viewers pledge to an option. When time is up the option with the most is picked and fires; only its pledges are charged."}
      </p>
      <label class="field">
        <span>Title</span>
        <input value={title} maxLength={80} placeholder={kind === "vote" ? "Which one next?" : "Hat rain"} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} data-input="goal-title" />
      </label>
      {kind !== "vote" ? (
        <div class="row">
          <label class="field">
            <span>Target ({symbol})</span>
            <input inputMode="decimal" value={target} onInput={(e) => setTarget((e.target as HTMLInputElement).value)} data-input="goal-target" />
          </label>
          <label class="field">
            <span>Reward</span>
            <select value={reward} onChange={(e) => setReward((e.target as HTMLSelectElement).value)} data-input="goal-reward">
              {effects.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.emoji ? `${e.emoji} ` : ""}
                  {e.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <fieldset class="field picks">
          <legend>Options (2 to 6)</legend>
          {effects.map((e) => (
            <label key={e.id} class="pick">
              <input
                type="checkbox"
                checked={picked.includes(e.id)}
                disabled={!picked.includes(e.id) && picked.length >= 6}
                onChange={() => setPicked(picked.includes(e.id) ? picked.filter((x) => x !== e.id) : [...picked, e.id])}
                data-pick={e.id}
              />
              {e.emoji ? `${e.emoji} ` : ""}
              {e.name}
            </label>
          ))}
        </fieldset>
      )}
      <label class="field narrow">
        <span>Minutes</span>
        <input inputMode="decimal" value={minutes} onInput={(e) => setMinutes((e.target as HTMLInputElement).value)} data-input="goal-minutes" />
      </label>
      {problem && (
        <p class="notice bad" role="alert">
          {problem}
        </p>
      )}
      <div class="row">
        <button type="submit" class="btn primary" disabled={!!s.busy} data-action="start-goal">
          {s.busy === "goal" ? "Starting…" : kind === "vote" ? "Start the vote" : "Start the goal"}
        </button>
        <button type="button" class="btn quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function tapLine(t: LiveTap, toApprove: boolean): string {
  if (t.state === "settled") return "Fired · charged";
  if (t.state === "released") return `Not charged · ${t.reason ? RELEASE_FOR_STREAMER[t.reason] : "released"}`;
  if (t.state === "acked") return "Fired · settling";
  if (t.state === "firing") return "Firing…";
  if (toApprove) return "Waiting for you to approve";
  return t.message !== undefined || t.track ? "Waiting its turn" : "Held";
}

export function Taps({ s }: { s: StudioState }) {
  const now = useNow(5000);
  const taps = s.live?.taps ?? [];
  const toApprove = new Set((s.live?.review ?? []).map((m) => m.hash));
  return (
    <section class="panel" aria-labelledby="taps-h" data-panel="taps">
      <h2 id="taps-h">Taps</h2>
      {taps.length === 0 ? (
        <p class="empty">No taps in the last 24 hours.</p>
      ) : (
        <ul class="taps">
          {taps.map((t) => (
            <li key={t.hash} class={`tap ${t.state}`} data-tap={t.hash} data-state={t.state}>
              <span class="tap-effect">{t.effect}</span>
              <span class="muted">{who(s, t.viewer)}</span>
              {t.track && <span class="tap-extra">♪ {t.track.title}</span>}
              {t.message !== undefined && <span class={`tap-extra ${s.streamSafe ? "masked" : ""}`}>“{t.message}”</span>}
              <span class="tap-state">{tapLine(t, toApprove.has(t.hash))}</span>
              <span class="tap-when muted" title={t.hash}>
                {ago(t.at, now)} · <span class="mono">{shortHash(t.hash)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

type Check = { name: string; ok: boolean | null; text: string; address?: string };
const ckb = (v: bigint) => `${amount(v, 8)} CKB`;

/** What is connected, part by part, in the order a streamer sets things up. */
export function checks(live: Live): Check[] {
  const o = live.overlay;
  const out: Check[] = [];
  out.push({ name: "Relay", ok: live.relay.connected, text: live.relay.connected ? "connected: viewers can reach you" : "not connected: viewers can't tap" });
  const ready = live.channels.filter((c) => c.state === "ChannelReady");
  const received = ready.reduce((a, c) => a + BigInt(c.received), 0n);
  const closing = live.channels.filter((c) => c.state === "ShuttingDown").length;
  const ended = live.stream.phase !== "live";
  // The node's wallet pays what it puts into the hub's channel (back at cash-out): too little, and no channel.
  const w = live.wallet;
  const spendable = w.spendable === null ? null : BigInt(w.spendable);
  const short = spendable !== null && spendable < BigInt(w.needed) && !ready.length;
  const grant = w.grant;
  const sending = short && grant?.state === "sent";
  if (w.address)
    out.push({
      name: "Node wallet",
      ok: spendable === null || sending ? null : !short,
      text: sending
        ? `the hub is sending your node ${ckb(BigInt(grant.amount))} to start you off: it's on chain in a minute`
        : spendable === null
          ? "balance unknown · your node's address:"
          : short
            ? `${ckb(spendable)}: send at least ${ckb(BigInt(w.needed) - spendable)} more to your node's address, so it can accept the hub's channel. What it puts in comes back when you cash out.`
            : `${ckb(spendable)} spendable${grant?.state === "done" ? ` · the hub sent ${ckb(BigInt(grant.amount))} to start you off` : ""} · your node's address:`,
      address: w.address,
    });
  out.push({
    name: "Hub channel",
    // While the stream is ended there needn't be one (a cash-out closes them): not a problem to fix.
    ok: ready.length > 0 || (ended ? null : false),
    text: ready.length ? `ready · ${money(received, live.unit)} received on it${ready.length > 1 ? ` (${ready.length} channels)` : ""} · ${ready.reduce((a, c) => a + c.inFlight, 0)} in flight` : closing ? "closing: your cash-out is going on chain" : ended ? "none: the hub opens a fresh one when you go live" : live.hub?.opening ? "opening…" : sending ? "none yet: your node accepts it once the hub's grant is on chain" : short ? "none yet: your node needs CKB to accept it (see Node wallet)" : "none yet: the hub opens one once your node is connected",
  });
  out.push({ name: "Overlay", ok: o.connected && !o.hidden, text: !o.connected ? "not connected: add its URL to OBS as a Browser source" : o.hidden ? "connected, but its page is hidden (a background tab or a minimized window). Browsers stop playing hidden pages, so taps are paused until you show it: put it in OBS, or keep its window in view" : o.onAir === true ? "connected · on air" : o.onAir === false ? "connected · off air" : "connected · not in OBS (counts as on air)" });
  if (o.connected) {
    const v = o.vts;
    out.push({ name: "VTube Studio", ok: v ? v.state === "ready" && v.modelLoaded !== false : null, text: !v ? "unknown" : v.state === "ready" ? `ready${v.modelName ? ` · ${v.modelName}` : ""}${v.modelLoaded === false ? " · no model loaded" : ""}` : v.state === "unauthenticated" ? "waiting: click Allow in VTube Studio" : v.state });
    if (o.obs) out.push({ name: "OBS", ok: o.obs.state === "ready" && !o.obs.missing?.length, text: o.obs.state === "ready" ? `ready${o.obs.scene ? ` · live scene “${o.obs.scene}”` : ""}${o.obs.missing?.length ? ` · ${o.obs.missing.length} effect step(s) name things OBS doesn't have` : ""}` : o.obs.state === "unauthenticated" ? "the password in the overlay's URL is wrong or missing" : o.obs.state });
    if (o.speech) out.push({ name: "Voice", ok: o.speech.available, text: o.speech.available ? `ready · ${o.speech.voices?.length ?? 0} voice${o.speech.voices?.length === 1 ? "" : "s"}` : "the overlay has no voice: messages can't be read" });
    if (o.music) out.push({ name: "Music", ok: o.music.available, text: o.music.available ? (live.stats.playing ? "playing a request" : "ready") : "the overlay can't play sound: click its page once, or tick “Control audio via OBS”" });
    if (o.streamerbot) out.push({ name: "Streamer.bot", ok: o.streamerbot.state === "ready", text: o.streamerbot.state === "ready" ? `ready${o.streamerbot.version ? ` · ${o.streamerbot.version}` : ""} · ${o.streamerbot.actions?.filter((a) => a.enabled).length ?? 0} actions on` : o.streamerbot.state === "unauthenticated" ? "the password in the overlay's URL is wrong or missing" : "not found: is its WebSocket server started?" });
    if (o.game) out.push({ name: "Game", ok: o.game.state === "ready", text: o.game.state === "ready" ? `${o.game.game ?? "ready"} · ${o.game.actions?.length ?? 0} actions on offer` : o.game.state === "unauthenticated" ? "refused the overlay's key" : "not found: is it running?" });
  }
  return out;
}

export function Setup({ live }: { live: Live }) {
  const [copied, copy] = useCopied();
  return (
    <section class="panel" aria-labelledby="setup-h" data-panel="setup">
      <h2 id="setup-h">Setup</h2>
      <ul class="checks">
        {checks(live).map((c) => (
          <li key={c.name} class={c.ok === true ? "ok" : c.ok === false ? "bad" : "unknown"} data-check={c.name}>
            <span class="check-name">{c.name}</span>
            <span class="check-text">{c.text}</span>
            {c.address && (
              <span class="check-address">
                <code class="mono" data-wallet-address>
                  {c.address}
                </code>
                <button type="button" class="btn small" onClick={() => copy(c.address!)} data-action="copy-wallet-address">
                  {copied ? "Copied" : "Copy"}
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What an effect's last fire test said, in a line; null if it hasn't been tested. */
export function testText(t: TestView | undefined, now: number): string | null {
  if (!t) return null;
  if (t.state === "running") return "Testing…";
  if (t.state === "failed") return `Couldn't test: ${t.error}`;
  const r = t.result;
  return r.ok ? `Fired on the overlay in ${r.ms} ms · ${ago(t.at, now)}` : `Didn't fire: ${RELEASE_FOR_STREAMER[r.reason]}${r.detail ? ` (${r.detail})` : ""}`;
}

/** "ok", "bad" or "" for a test's line. */
export const testClass = (t: TestView | undefined) => (t?.state === "done" ? (t.result.ok ? "ok" : "bad") : t?.state === "failed" ? "bad" : "");

/** Fires one effect on the overlay with no payment. One test at a time. */
export function TestButton({ s, session, id, label = "Test" }: P & { id: string; label?: string }) {
  const running = Object.values(s.tests).some((t) => t.state === "running");
  return (
    <button type="button" class="btn small" disabled={running} title="Fires it on the overlay as a paid tap would, with no payment" onClick={() => void session.testEffect(id)} data-action="test-effect">
      {s.tests[id]?.state === "running" ? "Testing…" : label}
    </button>
  );
}

export function Effects({ s, session, onEdit }: P & { onEdit?: () => void }) {
  const live = s.live!;
  const now = useNow(5000);
  return (
    <section class="panel" aria-labelledby="effects-h" data-panel="effects">
      <h2 id="effects-h">
        Effects
        {onEdit && (
          <button type="button" class="link h2-action" onClick={onEdit} data-action="edit-effects">
            Edit
          </button>
        )}
      </h2>
      <ul class="effects">
        {live.effects.map((e) => {
          const text = testText(s.tests[e.id], now);
          return (
            <li key={e.id} class={e.available ? "" : "off"} data-effect={e.id}>
              <div class="effect-row">
                <span class="effect-name">
                  {e.emoji ? `${e.emoji} ` : ""}
                  {e.name}
                </span>
                <span class="muted">
                  {money(e.price, live.unit)}
                  {!e.available && " · greyed out for viewers"}
                </span>
                <TestButton s={s} session={session} id={e.id} />
              </div>
              {text && (
                <p class={`test-line ${testClass(s.tests[e.id])}`} role="status" data-test-line>
                  {text}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <p class="fine">Test fires an effect on the overlay as a paid tap would, with no payment and nothing charged. A message effect reads a test line; a song effect plays your first song.</p>
    </section>
  );
}

export function Devices({ s, session }: P) {
  const [label, setLabel] = useState("");
  const [copied, copy] = useCopied();
  useEffect(() => {
    void session.loadOwners();
    void session.loadDock();
    void session.loadOverlay();
  }, [session]);
  const [overlayCopied, copyOverlay] = useCopied();
  const download = async () => {
    const text = await session.firedLog().catch(() => null);
    if (text === null) return;
    const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `crowdcue-${s.hello?.slug ?? "studio"}-fired.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <section class="panel" aria-labelledby="devices-h" data-panel="devices">
      <h2 id="devices-h">Devices and links</h2>
      <h3>Passkeys that can sign in</h3>
      <ul class="owners">
        {(s.owners ?? []).map((o) => (
          <li key={o.publicKey} data-owner={o.label}>
            <span>{o.label}</span>
            <span class="muted">added {new Date(o.addedAt).toLocaleDateString()}</span>
            <button type="button" class="link" disabled={!!s.busy} onClick={() => void session.removeOwner(o.publicKey)} data-action="remove-owner">
              Remove
            </button>
          </li>
        ))}
        {s.owners?.length === 0 && <li class="muted">None: you signed in with the setup code.</li>}
      </ul>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          void session.addPasskey(label.trim() || "Passkey");
        }}
      >
        <input placeholder="Name for this device" value={label} maxLength={40} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} />
        <button type="submit" class="btn small" disabled={!!s.busy} data-action="add-passkey">
          Add a passkey here
        </button>
      </form>

      <h3>Your overlay in OBS</h3>
      <p class="fine">Effects, alerts and the goal bar show on stream through this link. Taps wait until it is open. Keep it private, like a password: whoever has it could tell your node that effects fired.</p>
      <div class="row">
        <input readOnly class="mono" value={s.overlayUrl ? (s.streamSafe ? "•••••• (hidden while stream-safe is on)" : s.overlayUrl) : ""} data-input="overlay-url" />
        <button type="button" class="btn small" disabled={!s.overlayUrl} onClick={() => s.overlayUrl && copyOverlay(s.overlayUrl)} data-action="copy-overlay">
          {overlayCopied ? "Copied" : "Copy"}
        </button>
      </div>
      <ol class="fine steps" data-list="obs-steps">
        <li>In OBS: Sources › + › Browser, paste the link, and set it to 1920 × 1080.</li>
        <li>Leave “Shutdown source when not visible” off. With it on, taps pause whenever you switch to a scene without the overlay.</li>
        <li>Tick “Control audio via OBS” to hear messages read aloud and song requests.</li>
        <li>With VTube Studio: turn on Settings › Start API (allow plugins), then click Allow when it asks about the plugin “Crowdcue”.</li>
        {s.live?.effects.some((e) => e.kind === "streamerbot.action") && (
          <li data-step="streamerbot">
            With Streamer.bot: in Servers/Clients › WebSocket Server, start the server, set a password and turn on Enforce, then add #sbPassword= and the password to the end of the link (&amp;sbPassword= if the link already has a #). If it doesn't listen on 127.0.0.1:8080, add &amp;sb=ws://host:port/ too.
          </li>
        )}
      </ol>

      <h3>OBS dock</h3>
      <p class="fine">Approve messages and run goals without leaving OBS: Docks › Custom Browser Docks, then paste this link. It can't manage passkeys. Keep it private, like a password.</p>
      <div class="row">
        <input readOnly class="mono" value={s.dockUrl ? (s.streamSafe ? "•••••• (hidden while stream-safe is on)" : s.dockUrl) : ""} data-input="dock-url" />
        <button type="button" class="btn small" disabled={!s.dockUrl} onClick={() => s.dockUrl && copy(s.dockUrl)} data-action="copy-dock">
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" class="btn small quiet" disabled={!!s.busy} onClick={() => void session.newDock()} data-action="new-dock">
          New link
        </button>
      </div>

      <h3>Fired log</h3>
      <p class="fine">Every charged tap with its time and payment hash, kept on your agent for good. Next to a VOD's start time it shows which moment each paid effect was.</p>
      <button type="button" class="btn small" onClick={() => void download()} data-action="fired-log">
        Download CSV
      </button>
    </section>
  );
}

/** "2h 05m", "12m", "40s" */
function lasted(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * This stream: what it took, and the end of it. "End stream" stops the taps; once nothing is in
 * flight the streamer downloads this stream's log and cashes out (the owner; the dock can only end
 * and go live).
 */
export function Stream({ s, session }: P) {
  const live = s.live!;
  const st = live.stream;
  const now = useNow(1000);
  const [confirming, setConfirming] = useState(false);
  const openGoal = live.goals.find((g) => g.phase !== "ended");
  const owner = s.role === "owner";
  const download = async () => {
    const text = await session.firedLog(st.startedAt, st.endedAt).catch(() => null);
    if (text === null) return;
    const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `crowdcue-${s.hello?.slug ?? "studio"}-${new Date(st.startedAt).toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const title = st.phase === "live" ? "This stream" : st.phase === "ending" ? "Ending the stream" : "Stream ended";
  const when =
    st.phase === "live"
      ? `Live since ${clock(st.startedAt)} · ${lasted(now - st.startedAt)}`
      : `${clock(st.startedAt)} to ${clock(st.endedAt ?? now)} · ${lasted((st.endedAt ?? now) - st.startedAt)}`;
  const inFlight = live.stats.firing + live.stats.queued + live.stats.settling + live.stats.reviewing + live.stats.toRead + live.stats.toPlay;
  return (
    <section class={`panel stream-panel ${st.phase}`} aria-labelledby="stream-h" data-panel="stream" data-phase={st.phase}>
      <h2 id="stream-h">{title}</h2>
      <p class="muted" data-stream-when>
        {when}
      </p>
      <dl class="stream-stats">
        <div>
          <dt>fired and charged</dt>
          <dd data-stream-stat="fired">{st.fired}</dd>
        </div>
        <div>
          <dt>to your node</dt>
          <dd data-stream-stat="earned">
            <Big v={st.earned} unit={live.unit} /> <Usd v={st.earned} live={live} tag="stream" />
          </dd>
        </div>
        <div>
          <dt>didn't fire, not charged</dt>
          <dd data-stream-stat="released">{st.notCharged}</dd>
        </div>
        <div>
          <dt>viewers who paid</dt>
          <dd data-stream-stat="viewers">{st.viewers}</dd>
        </div>
      </dl>

      {st.phase === "live" &&
        (confirming ? (
          <div class="confirm" data-confirm="end-stream">
            <p>Viewers' pages stop taking taps now. Taps already firing finish and are charged; the ones still waiting are released, not charged.</p>
            <div class="row">
              <button
                type="button"
                class="btn danger"
                disabled={!!s.busy}
                onClick={() => {
                  setConfirming(false);
                  void session.endStream();
                }}
                data-action="confirm-end-stream"
              >
                End stream
              </button>
              <button type="button" class="btn quiet" onClick={() => setConfirming(false)} data-action="keep-streaming">
                Keep streaming
              </button>
            </div>
          </div>
        ) : (
          <>
            <button type="button" class="btn" disabled={!!s.busy || !!openGoal} onClick={() => setConfirming(true)} data-action="end-stream">
              End stream
            </button>
            {openGoal && <p class="fine">Close or call off “{openGoal.title}” first, so its pledges are charged or released.</p>}
          </>
        ))}
      {st.phase === "ending" && (
        <p data-stream-ending>
          <span class="spinner" aria-hidden="true" /> Finishing {inFlight === 1 ? "the last tap" : `${inFlight} taps`} in flight…
        </p>
      )}
      {st.phase === "ended" && (
        <div class="row">
          <button type="button" class="btn primary" disabled={!!s.busy} onClick={() => void session.goLive()} data-action="go-live">
            Go live
          </button>
          {owner && (
            <button type="button" class="btn" onClick={() => void download()} data-action="stream-log">
              Download this stream's log
            </button>
          )}
        </div>
      )}
      {owner && st.phase !== "live" && <CashOut s={s} session={session} />}
    </section>
  );
}

const CASHOUT_STATE: Record<"closing" | "closed" | "failed", string> = {
  closing: "Closing: waiting for the transaction to confirm",
  closed: "On chain",
  failed: "Didn't close",
};

function CashOut({ s, session }: P) {
  const c = s.cashout;
  const [where, setWhere] = useState<"own" | "other">("own");
  const [to, setTo] = useState("");
  const now = useNow(5000);
  useEffect(() => {
    void session.loadCashout();
    const t = setInterval(() => void session.loadCashout(), 4000);
    return () => clearInterval(t);
  }, [session]);
  if (!c) return <p class="muted">Looking at your channels…</p>;
  const sum = money(c.open.amount, c.unit);
  const hide = (text: string) => (s.streamSafe ? "•••• (hidden while stream-safe is on)" : text);
  return (
    <div class="cashout" data-cashout>
      <h3>Cash out</h3>
      {c.open.channels > 0 ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void session.cashOut(where === "other" ? to : undefined);
          }}
        >
          <p>
            Your channels from the hub hold <b data-cashout-amount>{sum}</b>
            {s.live && approxUsd(c.open.amount, c.unit, s.live.ckbPrice) ? <> (<Usd v={c.open.amount} live={s.live} tag="cashout" />)</> : null}: what you've taken since you last cashed out. Cashing out closes {c.open.channels === 1 ? "it" : `all ${c.open.channels}`} with the hub's agreement and puts it on chain, with the CKB your node put in to accept {c.open.channels === 1 ? "it" : "each one"}.
          </p>
          <label class="choice">
            <input type="radio" name="cashout-where" checked={where === "own"} onChange={() => setWhere("own")} data-input="cashout-own" />
            <span>
              To your node's own address <span class="mono">{c.ownAddress ? hide(shortHash(c.ownAddress, 10, 6)) : "(your node didn't say)"}</span>
              <span class="fine">It stays ready for your next stream: when you go live, the hub opens a fresh channel to it.</span>
            </span>
          </label>
          <label class="choice">
            <input type="radio" name="cashout-where" checked={where === "other"} onChange={() => setWhere("other")} data-input="cashout-other" />
            <span>
              To another address
              <span class="fine">All of it goes there, including the CKB your node needs to accept the next channel: send some back to your node's address before you go live again.</span>
            </span>
          </label>
          {where === "other" && (
            <input
              class="mono"
              placeholder={c.network === "mainnet" ? "ckb1…" : "ckt1…"}
              value={to}
              spellcheck={false}
              autoComplete="off"
              aria-label="CKB address to cash out to"
              onInput={(e) => setTo((e.target as HTMLInputElement).value)}
              data-input="cashout-to"
            />
          )}
          <button type="submit" class="btn primary" disabled={!!s.busy || c.open.inFlight > 0 || (where === "other" && !to.trim())} data-action="cash-out">
            {s.busy === "cashout" ? "Closing…" : `Cash out ${sum}`}
          </button>
          {c.network !== "mainnet" && <p class="fine">This is {c.network === "dev" ? "a local test chain" : "the CKB testnet"}: {signOf(c.unit) ? "the test dollars and the CKB here have" : "the CKB here has"} no value.</p>}
        </form>
      ) : (
        !c.last && <p class="muted">No open channel holds anything to cash out.</p>
      )}
      {c.last && (
        <div class="cashout-last" data-cashout-last>
          <p>
            Cashed out {ago(c.last.at, now)} to {c.last.own ? "your node's own address" : <span class="mono">{hide(shortHash(c.last.to, 10, 6))}</span>}:
          </p>
          <ul>
            {c.last.channels.map((ch) => (
              <li key={ch.id} data-cashout-channel={ch.state}>
                <span>
                  {money(ch.amount, c.unit)}
                </span>
                <span class={ch.state === "failed" ? "bad" : ch.state === "closed" ? "ok" : "muted"}>{CASHOUT_STATE[ch.state]}</span>
                {ch.error && <span class="fine">{ch.error}</span>}
                {ch.tx &&
                  (ch.link ? (
                    <a href={ch.link} target="_blank" rel="noopener noreferrer" class="mono" data-cashout-tx>
                      {shortHash(ch.tx)}
                    </a>
                  ) : (
                    <span class="mono" data-cashout-tx>
                      {shortHash(ch.tx)}
                    </span>
                  ))}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
