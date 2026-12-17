import type { GoalView } from "@crowdcue/protocol";
import { type TapRecord, hubFee, pledgeText, whyText } from "@crowdcue/viewer";
import { useState } from "preact/hooks";
import { figure, money as fmtMoney, percent, wait } from "../format.js";
import type { PaySession, PayState } from "../session.js";
import { Check, Spinner } from "./bits.js";

/**
 * Goals and votes the streamer has running. A pledge is held in the viewer's own channel until the
 * goal ends, then charged only if it hit (a vote: only if its option was picked); otherwise it is
 * released. Words: "charged", "released", "picked". Never bet, odds, win, payout or pot.
 */
export function Goals({ session, s, now }: { session: PaySession; s: PayState; now: number }) {
  const goals = [...(s.info?.goals ?? [])].sort(byUrgency);
  if (!goals.length) return null;
  return (
    <section class="goals" aria-label="Goals and votes">
      {goals.map((g) => (
        <GoalCard key={g.id} goal={g} session={session} s={s} now={now} />
      ))}
    </section>
  );
}

/** Goals still taking pledges (or being decided) first, the soonest to end at the top; then ended ones, the latest first. */
function byUrgency(a: GoalView, b: GoalView): number {
  const ended = (g: GoalView) => (g.phase === "ended" ? 1 : 0);
  if (ended(a) !== ended(b)) return ended(a) - ended(b);
  return ended(a) ? (b.closedAt ?? b.endsAt) - (a.closedAt ?? a.endsAt) : a.endsAt - b.endsAt;
}

/** Amounts to offer as one-tap buttons: the streamer's picks, or the least, the most and one between. */
function choicesFor(goal: GoalView): bigint[] {
  if (goal.suggested.length) return goal.suggested.map(BigInt);
  const min = BigInt(goal.minPledge);
  const max = BigInt(goal.maxPledge);
  return [...new Set([min, (min + max) / 2n, max])].filter((v) => v >= min && v <= max).sort((a, b) => (a < b ? -1 : 1));
}

const CANNOT_COPY: Record<string, string> = {
  wallet: "Set up your wallet to pledge",
  key: "This streamer's node changed; decide on it first",
  paused: "The streamer is offline",
  gone: "This goal is gone",
  closed: "Time's up",
  budget: "Set your limit first",
  terms: "Read the terms first",
  protection: "Paused for a moment",
  reconnecting: "Reconnecting…",
  amount: "That amount isn't allowed here",
  limit: "Over your limit",
  balance: "Not enough balance",
};

function GoalCard({ goal, session, s, now }: { goal: GoalView; session: PaySession; s: PayState; now: number }) {
  const { symbol, decimals } = s.info!.asset;
  const unit = { symbol, decimals };
  const money = (v: bigint | string) => fmtMoney(v, unit, 4);
  const choices = choicesFor(goal);
  const [pick, setPick] = useState<bigint>(choices[0] ?? BigInt(goal.minPledge));
  const [option, setOption] = useState<string | null>(goal.kind === "goal" ? (goal.options[0]?.id ?? null) : null);
  const mine = session.myPledges(goal.id);
  const pending = mine.filter((p) => p.phase === "requesting" || p.phase === "paying" || p.phase === "held");
  const sum = goal.options.reduce((a, o) => a + BigInt(o.total), 0n);
  const pledges = goal.options.reduce((a, o) => a + o.pledges, 0);
  const target = goal.target ? BigInt(goal.target) : null;
  const top = goal.options.reduce((a, o) => (BigInt(o.total) > a ? BigInt(o.total) : a), 0n);
  const fill = (part: bigint, whole: bigint) => (whole > 0n ? Math.min(1, Number((part * 10_000n) / whole) / 10_000) : 0);
  const open = goal.phase === "open";
  const why = session.cannotPledge(goal.id, pick);
  const fee = hubFee(pick, s.info!.hubFeeMillionths);
  const chosen = goal.options.find((o) => o.id === option);
  const check = s.goalChecks[goal.id];

  return (
    <article class={`goal goal-${goal.phase}${goal.result ? ` goal-${goal.result}` : ""}`} data-goal={goal.id} data-phase={goal.phase} data-result={goal.result ?? ""}>
      <header class="goal-head">
        <span class="goal-kind">{goal.kind === "vote" ? "Vote" : "Goal"}</span>
        <h2 class="goal-title">{goal.title}</h2>
        <span class="goal-time" data-left={open ? Math.max(0, goal.endsAt - now) : ""}>
          {open ? `${wait(goal.endsAt - now)} left` : goal.phase === "closing" ? "Counting…" : endedLabel(goal)}
        </span>
      </header>

      {goal.kind === "goal" ? (
        <div class="goal-progress">
          <div class="goal-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill(sum, target ?? 1n) * 100)}>
            <span style={{ width: `${fill(sum, target ?? 1n) * 100}%` }} />
          </div>
          <p class="goal-numbers">
            <b>{figure(sum, unit, 4)}</b> of {money(target ?? 0n)} · {pledges} pledge{pledges === 1 ? "" : "s"}
          </p>
        </div>
      ) : (
        <div class="goal-options" role={open ? "radiogroup" : undefined} aria-label="Options">
          {goal.options.map((o) => {
            const total = BigInt(o.total);
            const picked = goal.phase === "ended" && goal.winner === o.id;
            return (
              <button
                key={o.id}
                type="button"
                class={`goal-option${option === o.id ? " chosen" : ""}${picked ? " picked" : ""}`}
                role={open ? "radio" : undefined}
                aria-checked={open ? option === o.id : undefined}
                disabled={!open}
                onClick={() => setOption(o.id)}
                data-option={o.id}
              >
                <span class="goal-option-label">
                  {o.emoji && <span aria-hidden="true">{o.emoji} </span>}
                  {o.label}
                  {picked && (
                    <span class="goal-picked">
                      <Check /> picked
                    </span>
                  )}
                </span>
                <span class="goal-option-total">{figure(total, unit, 4)}</span>
                <span class="goal-bar">
                  <span style={{ width: `${fill(total, target && top < target ? target : top) * 100}%` }} />
                </span>
              </button>
            );
          })}
          <p class="goal-numbers">
            {money(sum)} pledged · {pledges} pledge{pledges === 1 ? "" : "s"}
            {target ? ` · an option needs ${money(target)} to be picked` : ""}
          </p>
        </div>
      )}

      {open && (
        <>
          <p class="goal-rule">{ruleText(goal, money)}</p>
          <div class="goal-amounts" role="group" aria-label="Pledge amount">
            {choices.map((v) => (
              <button key={v.toString()} type="button" class={`btn${pick === v ? " chosen" : ""}`} onClick={() => setPick(v)} data-amount={v.toString()} aria-pressed={pick === v}>
                {figure(v, unit, 4)}
              </button>
            ))}
          </div>
          <button
            type="button"
            class="btn btn-primary goal-pledge"
            disabled={!!why || !option}
            onClick={() => option && void session.pledge(goal.id, option, pick)}
            data-action="pledge"
          >
            {why ? CANNOT_COPY[why] ?? "Can't pledge right now" : !option ? "Choose an option" : `Pledge ${money(pick)}${goal.kind === "vote" && chosen ? ` to ${chosen.label}` : ""}`}
          </button>
          <p class="fine">
            Plus the hub's {percent(s.info!.hubFeeMillionths)} ({figure(fee, unit, 4)}), also only if it's charged. Until then it stays in your wallet, held.
          </p>
        </>
      )}

      {goal.phase !== "open" && <p class="goal-outcome">{outcomeText(goal, money)}</p>}

      {mine.length > 0 && (
        <ul class="goal-mine" aria-live="polite">
          {mine.map((p) => (
            <MyPledge key={p.id} p={p} goal={goal} money={money} />
          ))}
        </ul>
      )}
      {pending.length > 0 && open && <p class="fine">Your pledges stay held until time's up. You can close this page; they end the same way.</p>}

      {goal.phase === "ended" && (
        <div class="goal-record">
          {check?.state === "checked" ? (
            check.problems.length === 0 ? (
              <p class="goal-record-ok" data-check="ok">
                <Check /> Signed by the streamer's node{check.hubCount === "matches" ? ", counted by the hub" : ""}
                {check.mine.length ? `; your ${check.mine.length === 1 ? "pledge is" : `${check.mine.length} pledges are`} in it, as your wallet saw` : ""}.{" "}
                <a href={check.proofUrl} target="_blank" rel="noreferrer" data-link="proof">
                  The record
                </a>
              </p>
            ) : (
              <p class="goal-record-bad error" data-check="bad">
                The signed record doesn't hold up: {check.problems[0]}.{" "}
                <a href={check.proofUrl} target="_blank" rel="noreferrer" data-link="proof">
                  The record
                </a>
              </p>
            )
          ) : check?.state === "checking" ? (
            <p class="fine">
              <Spinner size={11} /> Checking the signed record…
            </p>
          ) : check?.state === "unavailable" ? (
            <p class="fine">{check.message}</p>
          ) : (
            <button type="button" class="link" onClick={() => void session.checkGoal(goal.id)} data-action="check-record">
              Check the signed record
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function MyPledge({ p, goal, money }: { p: TapRecord; goal: GoalView; money: (v: bigint | string) => string }) {
  const total = BigInt(p.amount ?? "0") + BigInt(p.fee ?? "0");
  const label = goal.kind === "vote" ? ` to ${p.optionLabel ?? p.optionId}` : "";
  return (
    <li class={`goal-pledge-row pledge-${p.phase}`} data-phase={p.phase}>
      <span>
        You: {money(p.amount ?? "0")}
        {label}
      </span>
      <span class="goal-pledge-state">
        {p.phase === "held" || p.phase === "paying" || p.phase === "requesting" ? <Spinner size={11} /> : p.phase === "fired" ? <Check /> : null} {pledgeText(p)}
        {p.phase === "fired" ? ` ${money(total)}` : ""}
        {p.phase === "not_charged" && p.why ? `: ${whyText(p.why)}` : ""}
      </span>
    </li>
  );
}

function ruleText(goal: GoalView, money: (v: bigint | string) => string): string {
  if (goal.kind === "vote") return "Pledge to the option you want. When time's up, only the picked option's pledges are charged, and its effect fires; every other pledge is released.";
  const reward = goal.reward ? `${goal.reward.name} fires and the pledges are charged` : "the pledges are charged";
  if (goal.mode === "all_pay") return `All-pay: when time's up, the pledges are charged whether or not it reaches ${money(goal.target ?? "0")}.`;
  return `If it reaches ${money(goal.target ?? "0")} in time, ${reward}. If not, every pledge is released and nobody pays.`;
}

function endedLabel(goal: GoalView): string {
  if (goal.result === "cancelled") return "Cancelled";
  if (goal.result === "hit") return goal.kind === "vote" ? "Picked" : "Reached";
  return goal.mode === "all_pay" ? "Time's up" : "Missed";
}

function outcomeText(goal: GoalView, money: (v: bigint | string) => string): string {
  if (goal.phase === "closing") return "Time's up. The streamer's node is counting the pledges and the hub is counting them too.";
  const charged = BigInt(goal.charged ?? "0");
  const pledges = goal.options.reduce((a, o) => a + o.pledges, 0);
  switch (goal.result) {
    case "cancelled":
      return "The streamer cancelled it. Every pledge was released; nobody paid.";
    case "hit":
      if (charged === 0n && pledges > 0) return "It got there, but the effect couldn't fire, so every pledge was released. Nobody paid.";
      if (goal.kind === "vote") {
        const picked = goal.options.find((o) => o.id === goal.winner);
        return `${picked?.label ?? "An option"} was picked. Its pledges were charged (${money(charged)}); the rest were released.`;
      }
      return `Reached!${goal.reward ? ` ${goal.reward.name} fired.` : ""} The pledges were charged (${money(charged)}).`;
    default:
      if (goal.kind === "vote") return "No option reached the minimum. Every pledge was released; nobody paid.";
      if (goal.mode === "all_pay" && charged > 0n) return `Time's up. All-pay, so the pledges were charged (${money(charged)}).`;
      return "It didn't get there. Every pledge was released; nobody paid.";
  }
}
