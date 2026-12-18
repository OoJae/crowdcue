/**
 * Test bots on the stage: a few of the operator's own viewer nodes pledge to each open stage goal,
 * part of the way, so a judge who arrives finds a goal with pledges in it that their own pledge can
 * finish. The stage page says they are bots, and they only ever pay the stage's demo streamer,
 * which the pilot report counts as the builder's (`pnpm pilot:report --builder demo`): never users.
 *
 * Each bot pledges at most once to a goal, one every `spacingMs`, until the goal holds `fillTo` of
 * its target. A refundable goal that isn't reached releases their pledges like anyone's.
 */
import type { GoalView } from "@crowdcue/protocol";

export interface BotPlan {
  /** Which bot pledges next. */
  bot: number;
  /** In the goal's smallest unit. */
  amount: bigint;
}

export interface CrowdRules {
  /** How many bots there are. */
  bots: number;
  /** Bots stop once the goal holds this share of its target (0..1), counting everyone's pledges. */
  fillTo: number;
  /** A goal with less time left than this gets no more bot pledges. */
  minLeftMs: number;
}

const total = (g: GoalView) => g.options.reduce((a, o) => a + BigInt(o.total), 0n);

/**
 * The next bot pledge for this goal, or null: not an open goal with a target, too little time left,
 * already filled to `fillTo`, or every bot has pledged. The amount is the goal's smallest suggested
 * amount (or its minimum), cut to what is left below `fillTo`, and never under the goal's minimum.
 */
export function nextBotPledge(goal: GoalView, pledged: ReadonlySet<number>, rules: CrowdRules, now: number): BotPlan | null {
  if (goal.kind !== "goal" || goal.phase !== "open" || !goal.target) return null;
  if (goal.endsAt - now < rules.minLeftMs) return null;
  const target = BigInt(goal.target);
  const cap = (target * BigInt(Math.round(Math.min(1, Math.max(0, rules.fillTo)) * 1000))) / 1000n;
  const room = cap - total(goal);
  const min = BigInt(goal.minPledge);
  if (room < min) return null;
  let bot = -1;
  for (let i = 0; i < rules.bots; i++)
    if (!pledged.has(i)) {
      bot = i;
      break;
    }
  if (bot < 0) return null;
  const suggested = goal.suggested.map((s) => BigInt(s)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let amount = suggested[0] ?? min;
  if (amount > room) amount = room;
  if (amount > BigInt(goal.maxPledge)) amount = BigInt(goal.maxPledge);
  if (amount < min) return null;
  return { bot, amount };
}

export interface CrowdLoop {
  stop(): void;
  status(): { running: boolean; slug: string; bots: number; fillTo: number; goals: number; pledges: number; lastError: string | null; lastPledgeAt: number | null };
}

/**
 * Looks at the streamer's goals every `everyMs` and makes at most one bot pledge each time, so the
 * bar moves while someone watches. `pledge` does the paying (a bot's Viewer.pledge); a failure is
 * logged and that bot sits this goal out.
 */
export function runStageCrowd(o: {
  slug: string;
  rules: CrowdRules;
  /** Between looks, and so between one bot pledge and the next. */
  everyMs: number;
  goals(): Promise<GoalView[]>;
  pledge(bot: number, goal: GoalView, amount: bigint): Promise<void>;
  log(msg: string, fields?: Record<string, unknown>): void;
  now?: () => number;
}): CrowdLoop {
  const now = o.now ?? Date.now;
  const byGoal = new Map<string, Set<number>>();
  let stopped = false;
  let pledges = 0;
  let lastError: string | null = null;
  let lastPledgeAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tick = async () => {
    try {
      const open = (await o.goals()).filter((g) => g.kind === "goal" && g.phase === "open");
      for (const g of open) {
        const pledged = byGoal.get(g.id) ?? new Set<number>();
        byGoal.set(g.id, pledged);
        const plan = nextBotPledge(g, pledged, o.rules, now());
        if (!plan) continue;
        pledged.add(plan.bot);
        try {
          await o.pledge(plan.bot, g, plan.amount);
          pledges++;
          lastPledgeAt = now();
          o.log("bot pledged", { goal: g.id, bot: plan.bot, amount: plan.amount.toString() });
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e);
          o.log("bot pledge failed", { goal: g.id, bot: plan.bot, error: lastError });
        }
        break; // one pledge a look
      }
      // Forget goals long gone.
      const live = new Set(open.map((g) => g.id));
      for (const id of byGoal.keys()) if (!live.has(id) && byGoal.size > 20) byGoal.delete(id);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), o.everyMs);
    }
  };
  timer = setTimeout(() => void tick(), Math.min(5000, o.everyMs));

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    status: () => ({ running: !stopped, slug: o.slug, bots: o.rules.bots, fillTo: o.rules.fillTo, goals: byGoal.size, pledges, lastError, lastPledgeAt }),
  };
}
