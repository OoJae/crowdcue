/**
 * Drill: a viewer's tab is hidden, then frozen, while their pledge is held and the goal closes.
 *
 *   pnpm drill:hide              (devnet B running, `pnpm -r build` done)
 *   pnpm drill:hide --control    also runs C: no page leaving, no relay drop, to show fnn #1791 itself
 *
 * fnn force-closes a channel when an update to it goes unanswered for 30 s, and the clock keeps
 * running while the peer is away (fnn #1791). A phone freezes a hidden page, node and all. If the
 * hub settles a pledge to a frozen node, nothing answers, and the viewer's channel is force-closed.
 *   A. The tab is hidden, then frozen. The page leaves the hub first (once nothing is in flight) and
 *      tells the relay. The goal hits while the page is frozen. 40 s later, past fnn's deadline, the
 *      page is thawed and shown: it dials the hub, the hub settles the pledge, the channel is open.
 *   B. The tab is frozen without warning, still connected. The relay hears nothing from the page for
 *      30 s and has the hub drop its node. Then the goal hits; thawed, the node dials back by itself.
 *   C. (--control) As B with the relay's drop switched off: what #1791 does without either line.
 * Writes docs/m4/drill-hide-tab.json (C: drill-hide-tab-control.json).
 */
import { join } from "node:path";
import { type Page, chromium } from "playwright";
import { CKB, DEVNET, devKeys, startStack, until } from "../../e2e/src/stack.ts";
import { Report, card, viewerWithChannel } from "./lib.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const control = process.argv.includes("--control");
const r = new Report(control ? "hide-tab-control" : "hide-tab");
const viewer = devKeys().browser3;
if (!viewer) {
  console.error(`${DEVNET}/keys.json has no browser3 key: this drill runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
/** fnn's deadline for an answer to a channel update (PEER_CHANNEL_RESPONSE_TIMEOUT), plus a margin. */
const PAST_DEADLINE_MS = 40_000;
const PLEDGE = CKB / 2n;

// C runs the relay with its drop switched off (a page is "here" for a day after its last word).
const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "drill-agent"), ...(control ? { relayPresence: { staleMs: 86_400_000 } } : {}) });
// Kept between runs, so the viewer's channel is too.
const profile = join(DEVNET, "drill-hide-profile");
const t0 = Date.now();
let error: unknown;

interface PageView {
  stage: string;
  hubLink: string;
  pledge: { phase: string; hash: string | null } | null;
  held: string | null;
}
const view = (pay: Page, goalId: string): Promise<PageView> =>
  pay.evaluate((id) => {
    const st = (window as any).crowdcue.state;
    const p = st.taps.find((t: any) => t.goalId === id);
    return { stage: st.stage, hubLink: st.hubLink, pledge: p ? { phase: p.phase, hash: p.hash ?? null } : null, held: st.channel ? String(st.channel.held) : null };
  }, goalId);

/** What document.visibilityState says, and the event a browser sends when it changes. */
const setHidden = (pay: Page, hidden: boolean) =>
  // A string: tsx would wrap functions defined in here with a helper the page doesn't have.
  pay.evaluate(`(() => {
    const h = ${hidden};
    Object.defineProperty(document, "visibilityState", { configurable: true, get() { return h ? "hidden" : "visible"; } });
    Object.defineProperty(document, "hidden", { configurable: true, get() { return h; } });
    document.dispatchEvent(new Event("visibilitychange"));
  })()`);
/**
 * Freezes the page and its workers (the wallet's node runs in one) until `until` (ms since the
 * epoch): every thread spins, so no task runs on any of them, as when a phone freezes a background
 * tab. The sockets stay open in the browser's network process: the hub's messages arrive and nothing
 * answers. (CDP's Page.setWebLifecycleState "frozen" does nothing to a headless page: its timers
 * and workers keep running.) Resolves when every thread is back.
 */
function freeze(pay: Page, until: number): { threads: number; thawed: Promise<unknown> } {
  const spin = `(() => { while (Date.now() < ${until}) {} return Date.now(); })()`;
  const workers = pay.workers();
  return { threads: 1 + workers.length, thawed: Promise.all([pay.evaluate(spin), ...workers.map((w) => w.evaluate(spin))]) };
}
const left = (until: number) => until - Date.now();

const agentPost = async (path: string, body?: unknown) =>
  (await fetch(`${s.agent.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${s.overlayToken}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).status;
const pledgeState = async (hash: string) => ((await (await fetch(`${s.relay.url}/api/pledges/${hash}`)).json()) as { state: string }).state;
const hubPeers = async () => new Set((await s.H.rpc.listPeers()).map((p) => p.pubkey as string));
const hubChannel = async (node: string, id: string) => (await s.H.rpc.listChannels({ pubkey: node as never, include_closed: true })).find((c) => c.channel_id === id);

/** Opens a goal the one pledge reaches, and pledges to it from the page. Resolves to the pledge's hash. */
async function pledgeToNewGoal(pay: Page, goalId: string): Promise<string> {
  const status = await agentPost("/goals", {
    id: goalId,
    kind: "goal",
    title: "Hat rain",
    options: [{ id: "go", label: "Hat rain" }],
    mode: "refundable",
    target: PLEDGE.toString(),
    durationMs: 600_000,
    minPledge: (CKB / 20n).toString(),
    maxPledge: CKB.toString(),
    suggested: [PLEDGE.toString()],
    rewardEffectId: "wave",
  });
  if (status !== 201) throw new Error(`the agent wouldn't open the goal: ${status}`);
  const goal = pay.locator(`.goal[data-goal="${goalId}"]`);
  await goal.waitFor({ timeout: 15_000 });
  await goal.locator(`[data-amount="${PLEDGE}"]`).click();
  await goal.locator('[data-action="pledge"]').click();
  const p = await until("the pledge to be held", async () => {
    const v = await view(pay, goalId);
    return v.pledge?.phase === "held" && v.pledge.hash ? v.pledge.hash : null;
  }, 30_000, 50);
  await until("the streamer's node to hold it", async () => ((await pledgeState(p)) === "held" ? true : null), 15_000, 100);
  return p;
}

/**
 * Closes the goal while the page can't answer, then waits past fnn's deadline. Returns what the hub
 * did with the viewer's channel meanwhile.
 */
async function closeWhileFrozen(goalId: string, hash: string, node: string, channelId: string) {
  const closedAt = Date.now();
  if ((await agentPost(`/goals/${goalId}/close`)) !== 202) throw new Error("the agent wouldn't close the goal");
  await until("the streamer's node to settle the pledge", async () => ((await pledgeState(hash)) === "settled" ? true : null), 30_000, 100);
  const settledMs = Date.now() - closedAt;
  const states = new Set<string>();
  let connected = false;
  /** When the hub's side of the channel stopped being ready, counted from the pledge's settlement. */
  let closingAfterSettleMs: number | null = null;
  for (const end = closedAt + PAST_DEADLINE_MS; Date.now() < end; ) {
    const c = await hubChannel(node, channelId);
    const name = c?.state.state_name ?? "missing";
    states.add(name);
    if (name !== "ChannelReady" && closingAfterSettleMs === null) closingAfterSettleMs = Date.now() - closedAt - settledMs;
    if ((await hubPeers()).has(node)) connected = true;
    await new Promise((res) => setTimeout(res, 500));
  }
  const c = await hubChannel(node, channelId);
  return { settledMs, waitedMs: Date.now() - closedAt, states: [...states], closingAfterSettleMs, connected, after: c?.state.state_name ?? "missing", hubTlcs: c?.pending_tlcs.length ?? null };
}

/** Once the threads are back (and the page shown, if it was hidden): waits for the pledge to end charged. */
async function thaw(pay: Page, thawed: Promise<unknown>, goalId: string, wasHidden: boolean) {
  await thawed;
  const at = Date.now();
  if (wasHidden) await setHidden(pay, false);
  await until("the page to be with the hub again", async () => (await view(pay, goalId)).hubLink === "connected" && (await hubPeers()).has(await nodeOf(pay)), 30_000, 50);
  const backMs = Date.now() - at;
  const end = await until("the pledge to end", async () => {
    const v = await view(pay, goalId);
    return v.pledge && ["fired", "not_charged"].includes(v.pledge.phase) ? v.pledge.phase : null;
  }, 60_000, 50);
  const chargedMs = Date.now() - at;
  await until("nothing held on the channel", async () => (await view(pay, goalId)).held === "0", 30_000, 100);
  return { end, backMs, chargedMs };
}
const nodeOf = (pay: Page) => pay.evaluate(() => (window as any).crowdcue.state.nodePubkey as string);

/** How long each scenario keeps the page frozen: the relay's 30 s, its 5 s check, the close and fnn's deadline fit. */
const FROZEN_MS = { hide: 50_000, freeze: 110_000, control: 55_000 };

async function scenario(label: string, pay: Page, node: string, channelId: string, how: "hide" | "freeze") {
  const goalId = `hide${label.toLowerCase()}-${t0.toString(36)}`;
  const hash = await pledgeToNewGoal(pay, goalId);
  r.check(`${label}: the pledge is held`, true, { hash });
  const out: Record<string, unknown> = {};
  let frozen: ReturnType<typeof freeze>;
  let thawAt: number;
  if (how === "hide") {
    const at = Date.now();
    await setHidden(pay, true);
    await until("the page to leave the hub", async () => (await view(pay, goalId)).hubLink === "away", 15_000, 20);
    out.leftMs = Date.now() - at;
    r.check(`${label}: hidden with only a pledge held, the page leaves the hub at once (${out.leftMs} ms)`, (out.leftMs as number) < 2000);
    r.check(`${label}: the hub no longer has the viewer's node as a peer`, !(await hubPeers()).has(node));
    thawAt = Date.now() + FROZEN_MS.hide;
    frozen = freeze(pay, thawAt);
  } else {
    r.check(`${label}: before the freeze the page is visible and its node is the hub's peer`, (await view(pay, goalId)).hubLink === "connected" && (await hubPeers()).has(node));
    thawAt = Date.now() + (control ? FROZEN_MS.control : FROZEN_MS.freeze);
    frozen = freeze(pay, thawAt);
    if (!control) {
      const at = Date.now();
      await until("the relay to have the hub drop the quiet node", async () => ((await hubPeers()).has(node) ? null : true), 60_000, 250);
      out.droppedAfterMs = Date.now() - at;
      r.check(`${label}: frozen without a word, the page's node is dropped by the hub ${((out.droppedAfterMs as number) / 1000).toFixed(1)} s later (30 s of silence, checked every 5 s)`, (out.droppedAfterMs as number) >= 25_000);
      if (left(thawAt) < PAST_DEADLINE_MS + 5000) throw new Error(`the drop took so long that the page would thaw before fnn's deadline passed (${left(thawAt)} ms left)`);
    } else {
      r.check(`${label}: frozen, the node is still the hub's peer`, (await hubPeers()).has(node));
    }
  }
  out.frozenThreads = frozen.threads;
  const closed = await closeWhileFrozen(goalId, hash, node, channelId);
  Object.assign(out, closed);
  r.check(`${label}: the page stayed frozen until after the deadline`, left(thawAt) > 0, { leftMs: left(thawAt) });
  if (control) {
    r.check(`${label} (control): the hub force-closed the frozen viewer's channel ${((closed.closingAfterSettleMs ?? 0) / 1000).toFixed(1)} s after it settled the pledge to it (fnn #1791)`, closed.after !== "ChannelReady", closed);
    await frozen.thawed;
    return out;
  }
  r.check(`${label}: the goal hit and the streamer's node settled the pledge (${closed.settledMs} ms after the close)`, true);
  r.check(`${label}: ${(closed.waitedMs / 1000).toFixed(0)} s on, past fnn's 30 s deadline, the hub hasn't closed the channel`, closed.states.length === 1 && closed.states[0] === "ChannelReady", closed);
  r.check(`${label}: the hub keeps the settlement for the viewer (its payment still pending on the channel), and never had the node back while frozen`, (closed.hubTlcs ?? 0) >= 1 && !closed.connected, closed);
  const back = await thaw(pay, frozen.thawed, goalId, how === "hide");
  Object.assign(out, back);
  r.check(`${label}: thawed${how === "hide" ? " and shown" : ""}, the node is with the hub again in ${back.backMs} ms and the pledge is charged ${back.chargedMs} ms in`, back.end === "fired", back);
  const c = await hubChannel(node, channelId);
  r.check(`${label}: the channel is still open on the hub, with nothing pending`, c?.state.state_name === "ChannelReady" && c.pending_tlcs.length === 0, { state: c?.state.state_name, tlcs: c?.pending_tlcs.length });
  return out;
}

try {
  // A run that stopped half way leaves its goal open, and the agent keeps its journal between runs.
  const openGoals = async () => ((await (await fetch(`${s.agent.url}/goals`)).json()) as Array<{ id: string; phase: string }>).filter((g) => g.phase === "open");
  for (const g of await openGoals()) await agentPost(`/goals/${g.id}/cancel`);
  await until("goals left open by an earlier run to end", async () => ((await openGoals()).length ? null : true), 30_000, 200);
  r.step("1. A viewer has a channel (kept from an earlier run, or opened now)");
  const ctx = await chromium.launchPersistentContext(profile, { headless: !headed });
  const pay = await viewerWithChannel(s, ctx, viewer.privateKey);
  const node = await pay.evaluate(() => (window as any).crowdcue.state.nodePubkey as string);
  await until("the page to be with the hub", async () => (await pay.evaluate(() => (window as any).crowdcue.state.hubLink)) === "connected", 15_000);
  const channel = (await s.H.rpc.listChannels({ pubkey: node as never })).find((c) => c.state.state_name === "ChannelReady");
  if (!channel) throw new Error("the hub has no ready channel with the viewer");
  r.result.channel = channel.channel_id;
  // The cards are live: the page is a normal, visible, connected page.
  r.check("the page is ready, visible and with the hub", await card(pay, "wave").isEnabled());

  if (control) {
    r.step("C. Control: frozen while connected, with the relay's drop off; the goal hits");
    r.result.C = await scenario("C", pay, node, channel.channel_id, "freeze");
  } else {
    r.step("A. The tab is hidden, then frozen; the goal hits while it is");
    r.result.A = await scenario("A", pay, node, channel.channel_id, "hide");
    r.step("B. The tab is frozen without warning; the relay has the hub drop it; the goal hits");
    r.result.B = await scenario("B", pay, node, channel.channel_id, "freeze");
  }
  await ctx.close();
} catch (e) {
  error = e;
}
await s.stop();
process.exit(r.finish(error) ? 0 : 1);
