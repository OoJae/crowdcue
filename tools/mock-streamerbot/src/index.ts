import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

/**
 * A stand-in for Streamer.bot's WebSocket server, as docs.streamer.bot describes it (WebSocket guide:
 * configuration, authentication, requests):
 *   - on connect it sends Hello, with `authentication: { salt, challenge }` when a password is set;
 *   - Authenticate checks base64(sha256(base64(sha256(password + salt)) + challenge));
 *   - GetActions lists the actions (id, name, enabled, group, subaction_count, trigger_count);
 *   - DoAction runs one by `action.id` or `action.name`, with `args`, and answers { status: "ok", id }.
 * With `enforce`, nothing but Authenticate is answered before sign-in. What Streamer.bot answers to an
 * error isn't documented: this answers { status: "error", error, id }. Runs are recorded for tests.
 */
export interface MockAction {
  name: string;
  enabled?: boolean;
  group?: string;
}
export interface MockStreamerbotOptions {
  port?: number;
  password?: string | null;
  /** Every request needs sign-in first (Streamer.bot's "Enforce" setting). */
  enforce?: boolean;
  actions?: MockAction[];
  version?: string;
  /** Answer DoAction this long after it arrives; `null` never answers (a hung Streamer.bot). */
  answerAfterMs?: number | null;
}
export interface MockRun {
  at: number;
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export class MockStreamerbot {
  private wss: WebSocketServer | null = null;
  private readonly actions: Array<{ id: string; name: string; enabled: boolean; group: string }>;
  readonly runs: MockRun[] = [];
  readonly counters = { connections: 0, authOk: 0, authFailed: 0, getActions: 0, doAction: 0, refused: 0 };
  answerAfterMs: number | null;
  /** Started again after a stop, it listens on the same port, as a restarted Streamer.bot would. */
  private port = 0;

  constructor(private readonly o: MockStreamerbotOptions = {}) {
    this.actions = (o.actions ?? []).map((a) => ({ id: randomUUID(), name: a.name, enabled: a.enabled !== false, group: a.group ?? "None" }));
    this.answerAfterMs = o.answerAfterMs ?? 0;
  }

  get url(): string {
    const port = (this.wss?.address() as AddressInfo | null)?.port ?? 0;
    return `ws://127.0.0.1:${port}/`;
  }

  async start(): Promise<void> {
    this.wss = new WebSocketServer({ host: "127.0.0.1", port: this.port || (this.o.port ?? 0) });
    await new Promise<void>((r) => this.wss!.once("listening", () => r()));
    this.port = (this.wss.address() as AddressInfo).port;
    this.wss.on("connection", (ws) => this.accept(ws));
  }

  async stop(): Promise<void> {
    if (!this.wss) return;
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.wss!.close(() => r()));
    this.wss = null;
  }

  /** Turns an action on or off, as the streamer would in Streamer.bot. */
  setEnabled(name: string, enabled: boolean): void {
    const a = this.actions.find((x) => x.name === name);
    if (a) a.enabled = enabled;
  }

  addAction(a: MockAction): void {
    this.actions.push({ id: randomUUID(), name: a.name, enabled: a.enabled !== false, group: a.group ?? "None" });
  }

  private accept(ws: WebSocket): void {
    this.counters.connections++;
    const password = this.o.password ?? null;
    const salt = randomBytes(16).toString("base64");
    const challenge = randomBytes(16).toString("base64");
    let signedIn = password === null;
    const send = (m: unknown) => ws.send(JSON.stringify(m));
    send({
      timestamp: new Date().toISOString(),
      session: randomUUID(),
      request: "Hello",
      info: { instanceId: randomUUID(), name: "Streamer.bot", version: this.o.version ?? "0.2.6", os: "windows", osVersion: "10.0", mode: "ui", darkMode: true, source: "websocketServer" },
      ...(password !== null ? { authentication: { salt, challenge } } : {}),
    });
    ws.on("message", (data) => {
      let m: { request?: string; id?: string; authentication?: string; action?: { id?: string; name?: string }; args?: Record<string, unknown> };
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      const id = m.id;
      if (m.request === "Authenticate") {
        const secret = createHash("sha256").update(`${password ?? ""}${salt}`).digest("base64");
        const want = createHash("sha256").update(`${secret}${challenge}`).digest("base64");
        if (password !== null && m.authentication === want) {
          signedIn = true;
          this.counters.authOk++;
          return send({ status: "ok", id });
        }
        this.counters.authFailed++;
        return send({ status: "error", error: "authentication failed", id });
      }
      if (this.o.enforce && !signedIn) {
        this.counters.refused++;
        return send({ status: "error", error: "authentication required", id });
      }
      if (m.request === "GetActions") {
        this.counters.getActions++;
        return send({ count: this.actions.length, actions: this.actions.map((a) => ({ enabled: a.enabled, group: a.group, id: a.id, name: a.name, subaction_count: 1, trigger_count: 0 })), status: "ok", id });
      }
      if (m.request === "DoAction") {
        this.counters.doAction++;
        const a = this.actions.find((x) => (m.action?.id ? x.id === m.action.id : x.name === m.action?.name));
        if (!a) return send({ status: "error", error: "action not found", id });
        if (!a.enabled) return send({ status: "error", error: "action disabled", id });
        const answer = () => {
          this.runs.push({ at: Date.now(), id: a.id, name: a.name, args: m.args ?? {} });
          if (ws.readyState === ws.OPEN) send({ status: "ok", id });
        };
        if (this.answerAfterMs === null) return;
        if (this.answerAfterMs > 0) setTimeout(answer, this.answerAfterMs);
        else answer();
        return;
      }
      send({ status: "error", error: `unknown request ${String(m.request)}`, id });
    });
  }
}
