/** What every drill shares: checks and a report, and a viewer's pay page driven through its own state. */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { CKB, DEVNET, ROOT, type Stack, deployment, until } from "../../e2e/src/stack.ts";

export const OUT = join(ROOT, "docs/m4");
mkdirSync(OUT, { recursive: true });

export class Report {
  readonly checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
  readonly result: Record<string, unknown>;
  private readonly t0 = Date.now();
  constructor(readonly name: string) {
    this.result = { drill: name, startedAt: new Date(this.t0).toISOString(), chain: "devnet" };
  }
  step(title: string): void {
    console.log(`\n${title}`);
  }
  check(name: string, ok: boolean, detail?: unknown): boolean {
    const d = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    this.checks.push({ name, ok, ...(d !== undefined ? { detail: d } : {}) });
    console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && d !== undefined ? `\n         ${d}` : ""}`);
    return ok;
  }
  /** Writes docs/m4/drill-<name>.json and returns whether every check passed. */
  finish(error?: unknown): boolean {
    if (error) this.check("the drill ran to the end", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
    const pass = this.checks.length > 0 && this.checks.every((c) => c.ok);
    const passed = this.checks.filter((c) => c.ok).length;
    const out = { ...this.result, pass, durationMs: Date.now() - this.t0, checks: this.checks };
    writeFileSync(join(OUT, `drill-${this.name}.json`), `${JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
    console.log(`\n${pass ? "PASS" : "FAIL"}: ${passed}/${this.checks.length} checks in ${((Date.now() - this.t0) / 1000).toFixed(1)}s. Wrote docs/m4/drill-${this.name}.json`);
    return pass;
  }
}

/** The CKB chain's tip block number. */
export async function ckbTip(): Promise<number> {
  const res = await fetch(deployment().ckbRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_tip_block_number", params: [] }) });
  return Number(((await res.json()) as { result: string }).result);
}

export interface Seen {
  stage: string;
  live: boolean;
  balance: string | null;
  held: string | null;
  l1: string | null;
  taps: Array<{ phase: string; effectId: string }>;
  problem: { kind: string; message: string } | null;
  nodePubkey: string | null;
  protection: string;
}

/** The pay page's own state, as its session holds it. */
export const state = (page: Page): Promise<Seen | null> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue?.state;
    if (!st) return null;
    return {
      stage: st.stage as string,
      live: !!st.info && !st.info.paused,
      balance: st.channel ? String(st.channel.balance) : null,
      held: st.channel ? String(st.channel.held) : null,
      l1: st.wallet.l1 === null ? null : String(st.wallet.l1),
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId })),
      problem: st.problem,
      nodePubkey: st.nodePubkey as string | null,
      protection: st.protection as string,
    };
  });
export const stageIs = (page: Page, want: string, ms = 120_000) => until(`the pay page to reach "${want}"`, async () => (await state(page))?.stage === want, ms, 100);
export const card = (page: Page, id: string) => page.locator(`.card[data-effect="${id}"]`);

/**
 * A viewer arrives with a devnet key in the link, opens a channel from it, and waits until its node
 * has registered the channel with W through the watch proxy.
 */
export async function viewerWithChannel(s: Stack, ctx: BrowserContext, key: string): Promise<Page> {
  const pay = ctx.pages()[0] ?? (await ctx.newPage());
  await pay.goto(`${s.payUrl()}#ckbKey=${key}`);
  await until("the wallet to start", async () => ["setup", "opening", "ready", "blocked"].includes((await state(pay))?.stage ?? ""), 90_000);
  const st = (await state(pay))!;
  if (st.stage === "blocked") throw new Error(`the wallet didn't start: ${st.problem?.message}`);
  if (st.stage === "setup") {
    await until("the stream to be live and the L1 balance known", async () => {
      const x = (await state(pay))!;
      return x.live && x.l1 !== null;
    }, 180_000);
    await pay.locator('[data-action="open"]').click();
  }
  await stageIs(pay, "ready", 240_000);
  await until("the balance to show", async () => (await state(pay))!.balance !== null, 10_000);
  if (s.watch) {
    await until("the wallet's link to the watchtower", async () => (await state(pay))!.protection === "ok", 30_000);
    await until("W to have the channel", () => s.watch!.stats().channels > 0 && s.watch!.stats().queued === 0, 30_000);
  }
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000);
  return pay;
}

/** Taps an effect and waits until the tap has ended, fired or not charged. */
export async function tap(pay: Page, effect: string): Promise<string> {
  const n = (await state(pay))!.taps.length;
  await card(pay, effect).click();
  return until(`the ${effect} tap to end`, async () => {
    const t = (await state(pay))!.taps;
    const last = t.length > n ? t[0]! : null;
    return last && ["fired", "not_charged"].includes(last.phase) ? last.phase : null;
  }, 30_000, 20);
}

// ---- The devnet's fnn nodes ---------------------------------------------------------------------

/** One of the devnet's fnn processes (infra/devnet), to stop, start, freeze and thaw in a drill. */
export function devnetNode(role: "hub" | "streamer" | "watchtower") {
  const pidFile = join(DEVNET, `${role}.pid`);
  const pid = () => Number(readFileSync(pidFile, "utf8").trim());
  const alive = () => {
    try {
      process.kill(pid(), 0);
      return true;
    } catch {
      return false;
    }
  };
  return {
    role,
    alive,
    /** SIGSTOP: the process stops dead, its sockets stay open, nothing answers (a frozen machine, or a cut link). */
    freeze: () => process.kill(pid(), "SIGSTOP"),
    thaw: () => process.kill(pid(), "SIGCONT"),
    /** SIGTERM, then waits for the process to be gone. */
    async stop(): Promise<void> {
      if (!alive()) return;
      process.kill(pid(), "SIGTERM");
      await until(`${role} to exit`, () => !alive(), 30_000, 100);
    },
    /** Starts it again as infra/devnet does, on the same data. */
    async start(): Promise<void> {
      const r = spawnSync(join(ROOT, "infra/devnet/start.sh"), { cwd: ROOT, env: { ...process.env, CROWDCUE_ROLES: role }, encoding: "utf8" });
      if (r.status !== 0 || !alive()) throw new Error(`${role} didn't start: ${r.stdout}${r.stderr}`);
    },
  };
}

// ---- Goals, from the streamer's side and the viewer's page --------------------------------------

export function goals(s: Stack) {
  const agentPost = async (path: string, body?: unknown) =>
    (await fetch(`${s.agent.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${s.overlayToken}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).status;
  const pledgeState = async (hash: string) => ((await (await fetch(`${s.relay.url}/api/pledges/${hash}`)).json()) as { state: string }).state;
  const open = async () => ((await (await fetch(`${s.agent.url}/goals`)).json()) as Array<{ id: string; phase: string }>).filter((g) => g.phase === "open");
  return {
    agentPost,
    pledgeState,
    /** A run that stopped half way leaves its goal open, and the agent keeps its journal between runs. */
    async cancelLeftovers(): Promise<void> {
      for (const g of await open()) await agentPost(`/goals/${g.id}/cancel`);
      await until("goals left open by an earlier run to end", async () => ((await open()).length ? null : true), 30_000, 200);
    },
    /** Opens a goal that `amount` reaches on its own (suggested on the page as that amount). */
    async start(id: string, amount: bigint): Promise<void> {
      const status = await agentPost("/goals", {
        id,
        kind: "goal",
        title: "Hat rain",
        options: [{ id: "go", label: "Hat rain" }],
        mode: "refundable",
        target: amount.toString(),
        durationMs: 600_000,
        minPledge: (CKB / 20n).toString(),
        maxPledge: CKB.toString(),
        suggested: [amount.toString()],
        rewardEffectId: "wave",
      });
      if (status !== 201) throw new Error(`the agent wouldn't open goal ${id}: ${status}`);
    },
    /** Presses the page's buttons to pledge `amount`; resolves to the pledge's hash once S holds it. */
    async pledge(pay: Page, id: string, amount: bigint): Promise<string> {
      const goal = pay.locator(`.goal[data-goal="${id}"]`);
      await goal.waitFor({ timeout: 15_000 });
      await goal.locator(`[data-amount="${amount}"]`).click();
      await goal.locator('[data-action="pledge"]').click();
      const hash = await until("the pledge to be held", async () => {
        const p = (await view(pay)).taps.find((t) => t.goalId === id);
        return p?.phase === "held" && p.hash ? p.hash : null;
      }, 30_000, 50);
      await until("the streamer's node to hold it", async () => ((await pledgeState(hash)) === "held" ? true : null), 15_000, 100);
      return hash;
    },
    close: (id: string) => agentPost(`/goals/${id}/close`),
  };
}

export interface View {
  stage: string;
  hubLink: string;
  protection: string;
  paused: string | null;
  nodePubkey: string | null;
  balance: string | null;
  held: string | null;
  taps: Array<{ phase: string; effectId: string; goalId: string | null; hash: string | null; why: string | null; slow: boolean }>;
}
/** The pay page's state, as its session holds it, with what the drills look at. */
export const view = (pay: Page): Promise<View> =>
  pay.evaluate(() => {
    const st = (window as any).crowdcue.state;
    return {
      stage: st.stage,
      hubLink: st.hubLink,
      protection: st.protection,
      paused: st.info?.paused ?? null,
      nodePubkey: st.nodePubkey,
      balance: st.channel ? String(st.channel.balance) : null,
      held: st.channel ? String(st.channel.held) : null,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, goalId: t.goalId ?? null, hash: t.hash ?? null, why: t.why?.kind ?? null, slow: !!t.slow })),
    };
  });

/** Waits for the pledge to `id` to end; resolves to "fired" (charged) or "not_charged". */
export const pledgeEnd = (pay: Page, id: string, ms = 60_000) =>
  until(`the pledge to ${id} to end`, async () => {
    const p = (await view(pay)).taps.find((t) => t.goalId === id);
    return p && ["fired", "not_charged"].includes(p.phase) ? p.phase : null;
  }, ms, 50);

/** H's side of its channel with `node`, by id, closed ones included. */
export const hubChannelOf = async (s: Stack, node: string, id: string) => (await s.H.rpc.listChannels({ pubkey: node as never, include_closed: true })).find((c) => c.channel_id === id);
