import { type GameParams, type ReleaseReason, STREAMERBOT_URL, type StreamerbotStatus } from "@crowdcue/protocol";
import { OPEN, type SocketFactory, type SocketLike } from "./socket.js";

export type StreamerbotResult = { ok: true } | { ok: false; reason: Extract<ReleaseReason, "sb_offline" | "sb_unauthenticated" | "sb_not_found" | "sb_error">; detail?: string };

/** What the overlay core needs from Streamer.bot; `StreamerbotClient` is the real thing. */
export interface StreamerbotLike {
  status(): StreamerbotStatus;
  /** Asks Streamer.bot to run an action for a tap. Resolves when Streamer.bot accepts it, or why not. */
  run(action: string, args: GameParams | undefined, tap: { effect: string; viewer?: string }, timeoutMs: number): Promise<StreamerbotResult>;
  /** Whether an effect runs a Streamer.bot action: the reason to connect at all. */
  need(on: boolean): void;
}

/** Streamer.bot's actions are read again this often, so one the streamer adds or turns off is seen. */
const ACTIONS_EVERY_MS = 30_000;
/** A wrong or missing password won't fix itself: try again now and then. */
const RETRY_AUTH_MS = 30_000;
/** Older Streamer.bot versions may not say hello: go on without it after this long. */
const HELLO_WAIT_MS = 2000;

/**
 * Streamer.bot's authentication string (docs.streamer.bot, WebSocket guide, Authentication):
 * base64(sha256(base64(sha256(password + salt)) + challenge)).
 */
export async function streamerbotAuth(password: string, salt: string, challenge: string): Promise<string> {
  const b64sha = async (text: string) => {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    let bin = "";
    for (const b of d) bin += String.fromCharCode(b);
    return btoa(bin);
  };
  return b64sha((await b64sha(password + salt)) + challenge);
}

interface SbHello {
  request: "Hello";
  info?: { version?: string };
  authentication?: { salt: string; challenge: string };
}
interface SbResponse {
  id?: string;
  status?: "ok" | "error";
  error?: string;
  actions?: Array<{ id?: string; name?: string; enabled?: boolean }>;
}

/**
 * The overlay's side of Streamer.bot's WebSocket server (on the streaming PC, ws://127.0.0.1:8080/ by
 * default). It signs in when Streamer.bot asks for a password, keeps the list of actions, and runs one
 * by its id for each tap, with the tap's effect and viewer as arguments.
 */
export class StreamerbotClient implements StreamerbotLike {
  private ws: SocketLike | null = null;
  private state: StreamerbotStatus["state"] = "disconnected";
  private version: string | undefined;
  /** name -> { id, enabled }, from GetActions. */
  private actions: Map<string, { id: string; enabled: boolean }> | null = null;
  private wanted = false;
  private started = false;
  private attempt = 0;
  private seq = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, { resolve: (r: SbResponse | null) => void; timer: ReturnType<typeof setTimeout> }>();
  private lastStatus = "";
  /** Why the overlay isn't signed in, for the setup hint. */
  hint: "password_needed" | "wrong_password" | null = null;

  constructor(
    private readonly d: {
      url?: string;
      password?: string;
      socket: SocketFactory;
      onStatus: (s: StreamerbotStatus) => void;
    },
  ) {}

  get url(): string {
    return this.d.url ?? STREAMERBOT_URL;
  }

  status(): StreamerbotStatus {
    return {
      state: this.state,
      ...(this.version ? { version: this.version.slice(0, 40) } : {}),
      ...(this.actions ? { actions: [...this.actions].slice(0, 1000).map(([name, a]) => ({ name: name.slice(0, 200), enabled: a.enabled })) } : {}),
    };
  }

  private publish(): void {
    const s = this.status();
    const key = JSON.stringify(s) + this.hint;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.d.onStatus(s);
  }

  private set(state: StreamerbotStatus["state"]): void {
    this.state = state;
    if (state !== "ready") this.actions = null;
    else this.hint = null;
    if (state === "disconnected") this.version = undefined;
    this.publish();
  }

  /** Ready to connect; it does once an effect runs a Streamer.bot action. */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.wanted) this.connect();
  }

  stop(): void {
    this.started = false;
    this.disconnect();
  }

  need(on: boolean): void {
    this.wanted = on;
    if (!this.started) return;
    if (!on) return this.disconnect();
    if (!this.ws && !this.reconnectTimer) this.connect();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.reconnectTimer = this.refreshTimer = this.helloTimer = null;
  }

  private disconnect(): void {
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    this.failPending();
    this.set("disconnected");
  }

  private failPending(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
  }

  /** Sends a request and waits for the answer with the same id; null if none comes in `timeoutMs` or the socket closes. */
  private request(body: Record<string, unknown>, timeoutMs: number): Promise<SbResponse | null> {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN) return Promise.resolve(null);
    const id = `crowdcue-${++this.seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      ws.send(JSON.stringify({ ...body, id }));
    });
  }

  private connect(): void {
    if (!this.started || !this.wanted) return;
    this.reconnectTimer = null;
    if (this.state !== "unauthenticated") this.set("connecting");
    let ws: SocketLike;
    try {
      ws = this.d.socket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let greeted = false;
    ws.onopen = () => {
      // Streamer.bot says hello first; one that doesn't is asked for its actions anyway.
      this.helloTimer = setTimeout(() => {
        if (this.ws === ws && !greeted) {
          greeted = true;
          void this.signIn(ws, null);
        }
      }, HELLO_WAIT_MS);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg: (SbHello & SbResponse) | null = null;
      try {
        msg = JSON.parse(String(ev.data)) as SbHello & SbResponse;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.request === "Hello") {
        if (greeted) return;
        greeted = true;
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.version = typeof msg.info?.version === "string" ? msg.info.version : undefined;
        void this.signIn(ws, msg.authentication ?? null);
        return;
      }
      const p = msg.id ? this.pending.get(msg.id) : undefined;
      if (!p) return; // an event, or an answer nobody waits for any more
      this.pending.delete(msg.id!);
      clearTimeout(p.timer);
      p.resolve(msg);
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.failPending();
      if (this.state === "unauthenticated") return this.scheduleReconnect(RETRY_AUTH_MS);
      this.set("disconnected");
      this.scheduleReconnect();
    };
  }

  /** Signs in if Streamer.bot asked for it and there is a password, then reads its actions. */
  private async signIn(ws: SocketLike, auth: { salt: string; challenge: string } | null): Promise<void> {
    if (auth && this.d.password) {
      const r = await this.request({ request: "Authenticate", authentication: await streamerbotAuth(this.d.password, auth.salt, auth.challenge) }, 5000);
      if (this.ws !== ws) return;
      if (r?.status !== "ok") {
        this.hint = "wrong_password";
        this.set("unauthenticated");
        ws.close();
        return;
      }
    }
    // Without a password, Streamer.bot answers everything but its privileged requests, unless it enforces sign-in.
    const listed = await this.refresh(ws);
    if (this.ws !== ws) return;
    if (!listed) {
      if (auth && !this.d.password) {
        this.hint = "password_needed";
        this.set("unauthenticated");
      }
      ws.close();
      return;
    }
    this.attempt = 0;
    this.refreshTimer = setInterval(() => void this.refresh(ws), ACTIONS_EVERY_MS);
  }

  /** Reads Streamer.bot's actions. False if it refused or didn't answer. */
  private async refresh(ws: SocketLike): Promise<boolean> {
    const r = await this.request({ request: "GetActions" }, 5000);
    if (this.ws !== ws) return false;
    if (r?.status !== "ok" || !Array.isArray(r.actions)) return false;
    const map = new Map<string, { id: string; enabled: boolean }>();
    for (const a of r.actions) if (typeof a.name === "string" && typeof a.id === "string") map.set(a.name, { id: a.id, enabled: a.enabled !== false });
    this.actions = map;
    if (this.state !== "ready") this.set("ready");
    else this.publish();
    return true;
  }

  async run(action: string, args: GameParams | undefined, tap: { effect: string; viewer?: string }, timeoutMs: number): Promise<StreamerbotResult> {
    const ws = this.ws;
    if (this.state === "unauthenticated") return { ok: false, reason: "sb_unauthenticated", detail: this.hint === "password_needed" ? "Streamer.bot wants a password" : "Streamer.bot refused the overlay's password" };
    if (this.state !== "ready" || !ws || ws.readyState !== OPEN || !this.actions) return { ok: false, reason: "sb_offline", detail: `no Streamer.bot at ${this.url}` };
    let found = this.actions.get(action);
    if (!found) {
      // Made a moment ago, perhaps: look once more before saying no.
      await this.refresh(ws);
      found = this.actions?.get(action);
    }
    if (!found) return { ok: false, reason: "sb_not_found", detail: `Streamer.bot has no action called "${action}"` };
    if (!found.enabled) return { ok: false, reason: "sb_not_found", detail: `the Streamer.bot action "${action}" is turned off` };
    const r = await this.request({ request: "DoAction", action: { id: found.id }, args: { ...args, crowdcueEffect: tap.effect.slice(0, 60), ...(tap.viewer ? { crowdcueViewer: tap.viewer.slice(0, 40) } : {}) } }, timeoutMs);
    if (!r) return { ok: false, reason: this.ws === ws ? "sb_error" : "sb_offline", detail: this.ws === ws ? `Streamer.bot didn't answer within ${Math.round(timeoutMs / 100) / 10} s` : "Streamer.bot disconnected" };
    if (r.status !== "ok") return { ok: false, reason: "sb_error", detail: (r.error ?? "Streamer.bot refused the request").slice(0, 300) };
    return { ok: true };
  }

  private scheduleReconnect(waitMs?: number): void {
    if (!this.started || !this.wanted) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const wait = waitMs ?? Math.min(5000, 1000 * 2 ** Math.min(this.attempt++, 3));
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }
}
