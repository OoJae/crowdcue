import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { MockStreamerbot } from "../src/index.js";

let sb: MockStreamerbot | null = null;
afterEach(async () => {
  await sb?.stop();
  sb = null;
});

async function client(url: string) {
  const ws = new WebSocket(url);
  const got: any[] = [];
  const waiters: Array<(m: any) => boolean> = [];
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    got.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]!(m)) waiters.splice(i, 1);
  });
  await new Promise((r) => ws.once("open", r));
  const next = (test: (m: any) => boolean) => new Promise<any>((resolve) => {
    const seen = got.find(test);
    if (seen) return resolve(seen);
    waiters.push((m) => (test(m) ? (resolve(m), true) : false));
  });
  const ask = (body: Record<string, unknown>) => {
    const id = Math.random().toString(36).slice(2);
    ws.send(JSON.stringify({ ...body, id }));
    return next((m) => m.id === id);
  };
  return { ws, next, ask };
}

describe("the stand-in Streamer.bot", () => {
  it("says hello, lists actions and runs one by id or name", async () => {
    sb = new MockStreamerbot({ actions: [{ name: "Confetti" }, { name: "Off", enabled: false }] });
    await sb.start();
    const c = await client(sb.url);
    const hello = await c.next((m) => m.request === "Hello");
    expect(hello.authentication).toBeUndefined();
    const list = await c.ask({ request: "GetActions" });
    expect(list).toMatchObject({ status: "ok", count: 2 });
    const id = list.actions.find((a: any) => a.name === "Confetti").id;
    expect(await c.ask({ request: "DoAction", action: { id }, args: { who: "a" } })).toMatchObject({ status: "ok" });
    expect(await c.ask({ request: "DoAction", action: { name: "Confetti" } })).toMatchObject({ status: "ok" });
    expect(await c.ask({ request: "DoAction", action: { name: "Off" } })).toMatchObject({ status: "error" });
    expect(await c.ask({ request: "DoAction", action: { name: "Nope" } })).toMatchObject({ status: "error" });
    expect(sb.runs.map((r) => [r.name, r.args])).toEqual([["Confetti", { who: "a" }], ["Confetti", {}]]);
    c.ws.close();
  });

  it("checks the documented password formula, and with enforce answers nothing before sign-in", async () => {
    sb = new MockStreamerbot({ password: "hunter2", enforce: true, actions: [{ name: "A" }] });
    await sb.start();
    const c = await client(sb.url);
    const hello = await c.next((m) => m.request === "Hello");
    expect(hello.authentication.salt).toBeTruthy();
    expect((await c.ask({ request: "GetActions" })).status).toBe("error");
    expect((await c.ask({ request: "Authenticate", authentication: "wrong" })).status).toBe("error");
    const secret = createHash("sha256").update(`hunter2${hello.authentication.salt}`).digest("base64");
    const auth = createHash("sha256").update(secret + hello.authentication.challenge).digest("base64");
    expect((await c.ask({ request: "Authenticate", authentication: auth })).status).toBe("ok");
    expect((await c.ask({ request: "GetActions" })).status).toBe("ok");
    c.ws.close();
  });
});
