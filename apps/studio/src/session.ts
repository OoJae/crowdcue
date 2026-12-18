/**
 * The studio's state and actions: signing in, the live view (polled from the agent), approving
 * and skipping, goals, the effect editor and fire tests, devices and the OBS dock. The UI only
 * draws `state` and calls these.
 */
import { signStudioAuth } from "@crowdcue/keys";
import { type Effect, type GameStatus, type GoalSpec, type GoalView, type MusicStatus, type ObsStatus, type PauseReason, type ReleaseReason, type SpeechStatus, type StreamerbotStatus, type VtsStatus, checkEffectList } from "@crowdcue/protocol";
import { type PasskeyPort, PasskeyError, passkeyHost, studioKey } from "./passkey.js";

export interface Unit {
  symbol: string;
  decimals: number;
}

export interface CkbPrice {
  usd: number;
  at: number;
}

export interface Hello {
  slug: string;
  name: string;
  node: string;
  hasOwner: boolean;
  unit: Unit;
}

export interface ReviewItem {
  hash: string;
  effectId: string;
  effectName: string;
  line: "voice" | "music";
  message?: string;
  track?: { id: string; title: string; artist?: string };
  receivedAt: number;
  until: number;
  /** The chat name the viewer linked, if any. */
  viewerName?: string;
}

export interface LiveTap {
  hash: string;
  effectId: string;
  effect: string;
  state: "received" | "firing" | "acked" | "settled" | "released";
  at: number;
  reason?: ReleaseReason;
  viewer?: string;
  message?: string;
  track?: { title: string; artist?: string };
}

export interface LiveEffect {
  id: string;
  name: string;
  emoji?: string;
  price: string;
  kind: string;
  cooldownMs: number;
  available: boolean;
}

/** This stream: live, ending (a tap still finishing), or ended; and what it took since it went live. */
export interface StreamView {
  phase: "live" | "ending" | "ended";
  startedAt: number;
  endedAt?: number;
  fired: number;
  notCharged: number;
  earned: string;
  /** Viewers who paid for an effect that fired. */
  viewers: number;
}

/** The streamer's channels, where a cash-out can go, and the last one (the owner only). */
export interface CashoutView {
  network: "dev" | "testnet" | "mainnet";
  unit: Unit;
  /** The node's own address, or null if it didn't say. */
  ownAddress: string | null;
  open: { channels: number; amount: string; inFlight: number };
  last: {
    at: number;
    to: string;
    own: boolean;
    channels: Array<{ id: string; amount: string; state: "closing" | "closed" | "failed"; error?: string; tx: string | null; link: string | null }>;
  } | null;
}

export interface Live {
  at: number;
  streamer: { slug: string; name: string };
  unit: Unit;
  /** The hub's price of 1 CKB in dollars and when it was taken, for "≈" figures. Absent from older agents. */
  ckbPrice?: CkbPrice | null;
  overlay: { connected: boolean; onAir: boolean | null; hidden?: boolean; vts: VtsStatus | null; obs: ObsStatus | null; speech: SpeechStatus | null; music: MusicStatus | null; game: GameStatus | null; streamerbot?: StreamerbotStatus | null };
  relay: { connected: boolean };
  hub: { connected: boolean; ready: number; opening: number; accepted: number } | null;
  channels: Array<{ state: string; received: string; inFlight: number }>;
  status: { paused: PauseReason | null; unavailable: string[] };
  stats: { queued: number; firing: number; settling: number; draining: boolean; reviewing: number; toRead: number; speaking: boolean; toPlay: number; playing: boolean };
  stream: StreamView;
  /** The node's own wallet (always CKB): it pays what the node puts into the hub's channel. `spendable` null: unknown. */
  wallet: {
    address: string | null;
    spendable: string | null;
    needed: string;
    /** The operator's start-up grant to the wallet, if the relay gives one. */
    grant: { amount: string; txHash: string; state: "sent" | "done"; link: string | null } | null;
  };
  effects: LiveEffect[];
  day: { fired: number; notCharged: number; earned: string };
  taps: LiveTap[];
  review: ReviewItem[];
  goals: GoalView[];
}

export interface Owner {
  publicKey: string;
  label: string;
  addedAt: number;
}

/** The effects in full, as the editor edits them. */
export interface EffectsDoc {
  effects: Effect[];
  /** "studio": saved from here, and kept over the config file's; "config": the agent's config file. */
  source: "config" | "studio";
  /** Whether the agent has a music folder, which song requests need. */
  musicDir: boolean;
}

/** What the overlay answered to a fire test. */
export type TestResult = { ok: true; ms: number } | { ok: false; reason: ReleaseReason; detail?: string };

/** One effect's last fire test. */
export type TestView = { state: "running" } | { state: "done"; at: number; result: TestResult } | { state: "failed"; at: number; error: string };

export type Stage = "loading" | "setup" | "signin" | "ready" | "dock_denied" | "unreachable";

export type ChatPlatform = "twitch" | "youtube" | "kick";
/** One platform's chat bot, as the agent reports it. Never a token: the account's name at most. */
export interface ChatPlatformView {
  platform: ChatPlatform;
  state: "unavailable" | "off" | "authorizing" | "connecting" | "listening" | "waiting" | "quota" | "error";
  account: string | null;
  /** While signing in: the code to type on the platform's page, and where. */
  device: { userCode: string; verificationUri: string; expiresAt: number } | null;
  /** While signing in on a platform that signs in by link (Kick, by way of the relay): the page to open. */
  authorize?: { url: string; expiresAt: number } | null;
  problem: string | null;
}
export interface ChatPanel {
  /** Whether chat is read anywhere: the pay page offers claim codes only then. */
  listening: boolean;
  /** The streamer streams to Twitch and other platforms at once: only Twitch names show on stream. */
  simulcast?: boolean;
  platforms: ChatPlatformView[];
}

export interface StudioState {
  stage: Stage;
  hello: Hello | null;
  /** The dock (OBS) can see and act, but not manage devices. */
  role: "owner" | "dock" | null;
  live: Live | null;
  /** Set while the agent doesn't answer; the live view keeps its last picture. */
  liveError: string | null;
  /** Which action is running, to grey out its button. */
  busy: string | null;
  notice: { kind: "ok" | "bad"; text: string } | null;
  owners: Owner[] | null;
  dockUrl: string | null;
  /** The overlay's link for OBS (the owner only), or null until loaded or when this agent doesn't serve the overlay. */
  overlayUrl: string | null;
  /** Hides viewers' names and messages, for a studio that shows on stream. */
  streamSafe: boolean;
  /** Whether passkeys work here: a browser with WebAuthn, on a domain name (not an IP address). */
  passkeys: boolean;
  /** The effects in full, once the editor has asked (the owner only). */
  effects: EffectsDoc | null;
  /** What was wrong with the list the editor last tried to save. */
  effectIssues: string[] | null;
  /** Each effect's last fire test, by effect id. */
  tests: Record<string, TestView>;
  /** The channels and the last cash-out, once the stream panel has asked (the owner only). */
  cashout: CashoutView | null;
  /** The chat bots, once the chat panel has asked (the owner only); kept fresh with the live view after that. */
  chat: ChatPanel | null;
}

/** fetch, as the session uses it. Tests pass a fake. */
export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const TOKEN = "crowdcue.studio.token.v1";
const SAFE = "crowdcue.studio.streamSafe.v1";

const REFUSED: Record<string, string> = {
  bad_code: "That isn't this agent's setup code.",
  bad_signature: "The passkey's signature didn't check out. Try again.",
  expired: "That took too long. Try again.",
  unknown_key: "This passkey isn't registered with this studio yet. Set it up with the setup code first.",
  too_many: "Too many tries in the last minute. Wait a minute, then try again.",
  bad_request: "The studio sent something the agent didn't understand. Reload the page.",
};

export class StudioSession {
  state: StudioState;
  private readonly listeners = new Set<(s: StudioState) => void>();
  private token: string | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly d: {
      fetch: Fetch;
      store: Store;
      passkeys: PasskeyPort | null;
      /** The agent's origin, e.g. https://mira.up.railway.app: the studio's own. */
      origin: string;
      rpId: string;
      /** The OBS dock's key, from the page's #dock=… */
      dockKey?: string | null;
      pollMs?: number;
    },
  ) {
    this.token = d.dockKey ?? d.store.getItem(TOKEN);
    this.state = { stage: "loading", hello: null, role: d.dockKey ? "dock" : null, live: null, liveError: null, busy: null, notice: null, owners: null, dockUrl: null, overlayUrl: null, streamSafe: d.store.getItem(SAFE) === "1", passkeys: !!d.passkeys && passkeyHost(d.rpId), effects: null, effectIssues: null, tests: {}, cashout: null, chat: null };
  }

  subscribe(fn: (s: StudioState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private set(patch: Partial<StudioState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn(this.state);
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await this.d.fetch(`${this.d.origin}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: r.status, data };
  }

  async start(): Promise<void> {
    let hello: Hello;
    try {
      const r = await this.call("GET", "/studio/api/hello");
      if (r.status !== 200) throw new Error(`the agent answered ${r.status}`);
      hello = r.data as Hello;
    } catch (e) {
      this.set({ stage: "unreachable", liveError: e instanceof Error ? e.message : String(e) });
      return;
    }
    this.set({ hello });
    if (this.token) {
      const ok = await this.refresh();
      if (ok) return this.ready();
      if (this.d.dockKey) return this.set({ stage: "dock_denied" });
    }
    this.set({ stage: hello.hasOwner ? "signin" : "setup" });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private ready(): void {
    this.set({ stage: "ready", role: this.d.dockKey ? "dock" : "owner" });
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(
      () =>
        void this.refresh()
          .then(() => (this.state.chat && this.state.role === "owner" ? this.loadChat() : undefined))
          .finally(() => this.schedule()),
      this.d.pollMs ?? 1500,
    );
  }

  /** Asks for the live view. False when the token is no good (signed out). */
  async refresh(): Promise<boolean> {
    try {
      const r = await this.call("GET", "/studio/api/live");
      if (r.status === 401) {
        if (this.state.stage === "ready") this.signedOut(this.d.dockKey ? null : "You were signed out. Sign in again.");
        else if (!this.d.dockKey) {
          // A token from an earlier visit that the agent no longer takes: forget it.
          this.token = null;
          this.d.store.removeItem(TOKEN);
        }
        return false;
      }
      if (r.status !== 200) throw new Error(`the agent answered ${r.status}`);
      this.set({ live: r.data as Live, liveError: null });
      return true;
    } catch (e) {
      this.set({ liveError: e instanceof Error ? e.message : String(e) });
      return this.state.stage === "ready";
    }
  }

  private signedOut(why: string | null): void {
    this.token = null;
    if (!this.d.dockKey) this.d.store.removeItem(TOKEN);
    if (this.timer) clearTimeout(this.timer);
    this.set({ stage: this.d.dockKey ? "dock_denied" : this.state.hello?.hasOwner === false ? "setup" : "signin", role: null, live: null, owners: null, dockUrl: null, overlayUrl: null, effects: null, effectIssues: null, tests: {}, cashout: null, chat: null, ...(why ? { notice: { kind: "bad", text: why } } : {}) });
    if (this.d.dockKey) return;
    // The last passkey may have just been removed: then this studio needs setting up again.
    void this.call("GET", "/studio/api/hello").then(
      (r) => {
        if (r.status !== 200 || this.state.stage === "ready") return;
        const hello = r.data as Hello;
        this.set({ hello, stage: hello.hasOwner ? "signin" : "setup" });
      },
      () => undefined,
    );
  }

  private signedIn(token: string): void {
    this.token = token;
    this.d.store.setItem(TOKEN, token);
    this.set({ notice: null, ...(this.state.hello ? { hello: { ...this.state.hello, hasOwner: true } } : {}) });
    this.ready();
    void this.refresh();
  }

  /** Runs one action at a time. True if it went through; a failure becomes the notice. */
  private async guarded(name: string, fn: () => Promise<void>): Promise<boolean> {
    if (this.state.busy) return false;
    this.set({ busy: name, notice: null });
    try {
      await fn();
      return true;
    } catch (e) {
      const text = e instanceof PasskeyError ? (e.problem === "cancelled" ? "The passkey prompt was closed." : e.message) : e instanceof Error ? e.message : String(e);
      this.set({ notice: { kind: "bad", text } });
      return false;
    } finally {
      this.set({ busy: null });
    }
  }

  /** Signs a fresh challenge with the passkey's studio key. */
  private async signed(mode: "create" | "existing"): Promise<{ publicKey: string; nonce: string; signature: string }> {
    const hello = this.state.hello!;
    const key = await studioKey(this.d.passkeys, this.d.store, this.d.rpId, hello.slug, mode);
    const c = await this.call("GET", "/studio/api/challenge");
    const nonce = (c.data as { nonce: string }).nonce;
    return { publicKey: key.publicKey, nonce, signature: signStudioAuth(key.secretKey, { slug: hello.slug, node: hello.node, origin: this.d.origin, nonce }) };
  }

  private refusal(status: number, data: unknown): never {
    const code = (data as { error?: string } | null)?.error ?? "";
    throw new Error(REFUSED[code] ?? `The agent refused (${status}${code ? `: ${code}` : ""}).`);
  }

  /** First setup on this device: makes a passkey and registers its key, with the setup code. */
  setUp(setupCode: string, label: string): Promise<boolean> {
    return this.guarded("setup", async () => {
      const signed = await this.signed("create");
      const r = await this.call("POST", "/studio/api/owners", { setupCode: setupCode.trim(), label, ...signed });
      if (r.status !== 201) this.refusal(r.status, r.data);
      this.signedIn((r.data as { token: string }).token);
    });
  }

  /** Signs in with a passkey registered before (on this device or synced to it). */
  signIn(): Promise<boolean> {
    return this.guarded("signin", async () => {
      const signed = await this.signed("existing");
      const r = await this.call("POST", "/studio/api/session", signed);
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.signedIn((r.data as { token: string }).token);
    });
  }

  /** Signs in with the setup code alone, for a browser without passkeys. */
  signInWithCode(setupCode: string): Promise<boolean> {
    return this.guarded("code", async () => {
      const r = await this.call("POST", "/studio/api/session", { setupCode: setupCode.trim() });
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.signedIn((r.data as { token: string }).token);
    });
  }

  signOut(): void {
    this.signedOut(null);
  }

  /** While signed in: registers a passkey on this device too, without the code. */
  addPasskey(label: string): Promise<boolean> {
    return this.guarded("add-passkey", async () => {
      const signed = await this.signed("create");
      const r = await this.call("POST", "/studio/api/owners", { label, ...signed });
      if (r.status !== 201) this.refusal(r.status, r.data);
      this.set({ notice: { kind: "ok", text: "Passkey added. Use it to sign in on this device." } });
      await this.loadOwners();
    });
  }

  async loadOwners(): Promise<void> {
    const r = await this.call("GET", "/studio/api/owners");
    if (r.status === 200) this.set({ owners: r.data as Owner[] });
  }

  removeOwner(publicKey: string): Promise<boolean> {
    return this.guarded(`remove:${publicKey}`, async () => {
      const r = await this.call("DELETE", `/studio/api/owners/${encodeURIComponent(publicKey)}`);
      if (r.status !== 200) this.refusal(r.status, r.data);
      // If it was the passkey this browser signed in with, its session ended with it.
      if (await this.refresh()) await this.loadOwners();
    });
  }

  private dockLink(key: string): string {
    return `${this.d.origin}/studio/#dock=${encodeURIComponent(key)}`;
  }

  /** The link to paste into OBS as a Browser source: this agent's overlay page with its token. */
  async loadOverlay(): Promise<void> {
    const r = await this.call("GET", "/studio/api/overlay");
    if (r.status !== 200) return;
    const { token, served } = r.data as { token: string; served: boolean };
    this.set({ overlayUrl: served ? `${this.d.origin}/overlay/?token=${encodeURIComponent(token)}` : null });
  }

  async loadDock(): Promise<void> {
    const r = await this.call("GET", "/studio/api/dock");
    if (r.status === 200) this.set({ dockUrl: this.dockLink((r.data as { key: string }).key) });
  }

  /** A new dock link; the old one stops working. */
  newDock(): Promise<boolean> {
    return this.guarded("dock", async () => {
      const r = await this.call("POST", "/studio/api/dock");
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.set({ dockUrl: this.dockLink((r.data as { key: string }).key), notice: { kind: "ok", text: "New dock link made. The old one no longer works: paste this one into OBS." } });
    });
  }

  /** Approves (it is read or played in turn, and charged then) or skips (released, not charged) one waiting item. */
  decide(hash: string, how: "approve" | "skip"): Promise<boolean> {
    return this.guarded(`${how}:${hash}`, async () => {
      const r = await this.call("POST", `/review/${hash}/${how}`);
      if (r.status === 404) this.set({ notice: { kind: "bad", text: "That one was already decided, or its time ran out." } });
      else if (r.status !== 200) this.refusal(r.status, r.data);
      await this.refresh();
    });
  }

  startGoal(spec: GoalSpec): Promise<boolean> {
    return this.guarded("goal", async () => {
      const r = await this.call("POST", "/goals", spec);
      if (r.status !== 201) {
        const issues = (r.data as { issues?: string[]; message?: string } | null) ?? {};
        throw new Error(issues.message ?? issues.issues?.join("; ") ?? `The agent refused (${r.status}).`);
      }
      this.set({ notice: { kind: "ok", text: `“${spec.title}” is open on the overlay and every viewer's page.` } });
      await this.refresh();
    });
  }

  endGoal(id: string, how: "close" | "cancel"): Promise<boolean> {
    return this.guarded(`${how}:${id}`, async () => {
      const r = await this.call("POST", `/goals/${encodeURIComponent(id)}/${how}`);
      if (r.status !== 202) this.refusal(r.status, r.data);
      await this.refresh();
    });
  }

  // ---- Effects ----------------------------------------------------------------------------------

  /** The effects in full, for the editor (the owner only). False if the agent didn't give them. */
  async loadEffects(): Promise<boolean> {
    const r = await this.call("GET", "/studio/api/effects").catch(() => null);
    if (r?.status !== 200) return false;
    this.set({ effects: r.data as EffectsDoc });
    return true;
  }

  /**
   * Replaces the effects, live: the overlay and every viewer's page get the new list at once, and
   * the agent keeps it over its config file's. Checked here first with the agent's own rules; what
   * is wrong lands in `effectIssues`.
   */
  saveEffects(effects: Effect[]): Promise<boolean> {
    const checked = checkEffectList(effects);
    if (!checked.ok) {
      this.set({ effectIssues: checked.issues, notice: { kind: "bad", text: "Not saved: fix what's listed below." } });
      return Promise.resolve(false);
    }
    return this.writeEffects("PUT", checked.effects);
  }

  clearEffectIssues(): void {
    if (this.state.effectIssues) this.set({ effectIssues: null });
  }

  /** Goes back to the effects in the agent's config file; what the studio saved is deleted. */
  resetEffects(): Promise<boolean> {
    return this.writeEffects("DELETE");
  }

  private writeEffects(method: "PUT" | "DELETE", effects?: Effect[]): Promise<boolean> {
    return this.guarded("effects", async () => {
      this.set({ effectIssues: null });
      const r = await this.call(method, "/studio/api/effects", method === "PUT" ? { effects } : undefined);
      const body = (r.data ?? {}) as { issues?: string[]; message?: string };
      if (r.status === 400 && body.issues?.length) {
        this.set({ effectIssues: body.issues });
        throw new Error("Not saved: fix what's listed below.");
      }
      if (r.status === 409 && body.message) throw new Error(body.message);
      if (r.status !== 200) this.refusal(r.status, r.data);
      const doc = r.data as EffectsDoc;
      // Tests of effects that changed or went no longer say anything about them.
      const tests = Object.fromEntries(Object.entries(this.state.tests).filter(([id]) => doc.effects.some((e) => e.id === id)));
      this.set({ effects: doc, tests, notice: { kind: "ok", text: method === "PUT" ? "Saved. The overlay and viewers' pages have the new effects now." : "Back to your config file's effects." } });
      await this.refresh();
    });
  }

  /**
   * Fires one effect on the overlay with no payment, as a paid tap would, and keeps what the overlay
   * answered in `tests`. One test at a time; null while another is running.
   */
  async testEffect(id: string): Promise<TestResult | null> {
    if (Object.values(this.state.tests).some((t) => t.state === "running")) return null;
    const put = (v: TestView) => this.set({ tests: { ...this.state.tests, [id]: v } });
    put({ state: "running" });
    try {
      const r = await this.call("POST", `/studio/api/effects/${encodeURIComponent(id)}/test`);
      if (r.status !== 200) throw new Error(r.status === 401 ? "you were signed out" : `the agent answered ${r.status}`);
      const result = r.data as TestResult;
      put({ state: "done", at: Date.now(), result });
      return result;
    } catch (e) {
      put({ state: "failed", at: Date.now(), error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  }

  // ---- The stream: end, go live, cash out --------------------------------------------------------

  /**
   * "End stream": viewers' pages stop taking taps at once; taps already firing finish (and are
   * charged), ones still waiting are released. Refused while a goal or vote is open.
   */
  endStream(): Promise<boolean> {
    return this.guarded("stream", async () => {
      const r = await this.call("POST", "/studio/api/stream/end");
      const body = (r.data ?? {}) as { message?: string };
      if (r.status === 409 && body.message) throw new Error(body.message);
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.set({ notice: { kind: "ok", text: "Stream ended. Viewers' pages say so, and take no taps until you go live again." } });
      await this.refresh();
    });
  }

  /** Takes taps again. After a cash-out the hub opens a fresh channel to the node first. */
  goLive(): Promise<boolean> {
    return this.guarded("stream", async () => {
      const r = await this.call("POST", "/studio/api/stream/live");
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.set({ notice: { kind: "ok", text: "You're live. Viewers can tap as soon as the hub's channel to your node is ready." } });
      await this.refresh();
    });
  }

  /** The channels and the last cash-out (the owner only). False if the agent didn't give them. */
  async loadCashout(): Promise<boolean> {
    const r = await this.call("GET", "/studio/api/cashout").catch(() => null);
    if (r?.status !== 200) return false;
    this.set({ cashout: r.data as CashoutView });
    return true;
  }

  /**
   * Closes the streamer's channels with the hub's agreement: what they took, and the CKB their node
   * put in to accept each one, goes on chain to `to`, or to the node's own address when it is empty.
   */
  cashOut(to?: string): Promise<boolean> {
    return this.guarded("cashout", async () => {
      const r = await this.call("POST", "/studio/api/cashout", to?.trim() ? { to: to.trim() } : {});
      const body = (r.data ?? {}) as { message?: string };
      if ((r.status === 400 || r.status === 409 || r.status === 502) && body.message) throw new Error(body.message);
      if (r.status !== 202) this.refusal(r.status, r.data);
      const view = r.data as CashoutView;
      const failed = view.last?.channels.filter((c) => c.state === "failed").length ?? 0;
      this.set({
        cashout: view,
        notice: failed
          ? { kind: "bad", text: `${failed} of your channels didn't close: see below. Try again in a minute.` }
          : { kind: "ok", text: "Cashing out: the channels are closing. It's on chain once the transactions confirm, in a minute or two." },
      });
      await this.refresh();
    });
  }

  /** Every charged tap with its time, as a CSV file's text; or one stream's, from `since` to `until`. */
  async firedLog(since?: number, until?: number): Promise<string> {
    const q = since === undefined ? "" : `?since=${since}${until === undefined ? "" : `&until=${until}`}`;
    const r = await this.call("GET", `/studio/api/fired.csv${q}`);
    if (r.status !== 200) this.refusal(r.status, r.data);
    return typeof r.data === "string" ? r.data : String(r.data);
  }

  // ---- Chat bots ---------------------------------------------------------------------------------

  /** The chat bots' state (the owner only). False if the agent didn't give it. */
  async loadChat(): Promise<boolean> {
    const r = await this.call("GET", "/studio/api/chat").catch(() => null);
    if (r?.status !== 200) return false;
    this.set({ chat: r.data as ChatPanel });
    return true;
  }

  /** Starts signing the bot in to a platform: the panel then shows a code to type on the platform's page. */
  connectChat(platform: ChatPlatform): Promise<boolean> {
    return this.guarded(`chat:${platform}`, async () => {
      const r = await this.call("POST", `/studio/api/chat/${platform}/connect`);
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.set({ chat: r.data as ChatPanel });
    });
  }

  /** Signs the bot out of a platform: it stops reading that chat, and the agent forgets the account. */
  disconnectChat(platform: ChatPlatform): Promise<boolean> {
    return this.guarded(`chat:${platform}`, async () => {
      const r = await this.call("POST", `/studio/api/chat/${platform}/disconnect`);
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.set({ chat: r.data as ChatPanel });
    });
  }

  /**
   * Tells the agent whether this stream goes to Twitch and other platforms at once. Then only names
   * linked from Twitch show on stream, as Twitch's rules for simulcasts ask.
   */
  setSimulcast(on: boolean): Promise<boolean> {
    return this.guarded("chat:simulcast", async () => {
      const r = await this.call("PUT", "/studio/api/chat/simulcast", { on });
      if (r.status !== 200) this.refusal(r.status, r.data);
      this.set({ chat: r.data as ChatPanel });
    });
  }

  setStreamSafe(on: boolean): void {
    this.d.store.setItem(SAFE, on ? "1" : "0");
    this.set({ streamSafe: on });
  }

  dismiss(): void {
    this.set({ notice: null });
  }
}
