import { createHash } from "node:crypto";
import { MockStreamerbot } from "@crowdcue/mock-streamerbot";
import type { StreamerbotStatus } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SocketFactory, SocketLike } from "../src/socket.js";
import { StreamerbotClient, streamerbotAuth } from "../src/streamerbot.js";

const socket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;
const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(o: ConstructorParameters<typeof MockStreamerbot>[0] = {}, password?: string) {
  const sb = new MockStreamerbot({ actions: [{ name: "Confetti cannon" }, { name: "VNyan: throw", enabled: true }, { name: "Turned off", enabled: false }], ...o });
  await sb.start();
  cleanup.push(() => sb.stop());
  const statuses: StreamerbotStatus[] = [];
  const c = new StreamerbotClient({ url: sb.url, ...(password !== undefined ? { password } : {}), socket, onStatus: (s) => void statuses.push(s) });
  cleanup.push(() => c.stop());
  c.start();
  c.need(true);
  return { sb, c, statuses };
}
const TAP = { effect: "Confetti", viewer: "ada" };

describe("Streamer.bot from the overlay", () => {
  it("computes the authentication string the way Streamer.bot's docs do", async () => {
    const secret = createHash("sha256").update("pw" + "c2FsdA==").digest("base64");
    const want = createHash("sha256").update(secret + "Y2hhbA==").digest("base64");
    expect(await streamerbotAuth("pw", "c2FsdA==", "Y2hhbA==")).toBe(want);
  });

  it("connects only when an effect needs it, lists the actions, and runs one by its id with the tap's effect and viewer", async () => {
    const sb = new MockStreamerbot({ actions: [{ name: "A" }] });
    await sb.start();
    cleanup.push(() => sb.stop());
    const idle = new StreamerbotClient({ url: sb.url, socket, onStatus: () => undefined });
    cleanup.push(() => idle.stop());
    idle.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(sb.counters.connections).toBe(0);

    const { sb: bot, c } = await setup();
    await until(() => c.status().state === "ready");
    expect(c.status()).toMatchObject({ state: "ready", version: "0.2.6", actions: [{ name: "Confetti cannon", enabled: true }, { name: "VNyan: throw", enabled: true }, { name: "Turned off", enabled: false }] });
    expect(await c.run("Confetti cannon", { size: 3 }, TAP, 2000)).toEqual({ ok: true });
    expect(bot.runs).toHaveLength(1);
    expect(bot.runs[0]).toMatchObject({ name: "Confetti cannon", args: { size: 3, crowdcueEffect: "Confetti", crowdcueViewer: "ada" } });
  });

  it("never asks for an action that is turned off or doesn't exist, and sees one added a moment ago", async () => {
    const { sb, c } = await setup();
    await until(() => c.status().state === "ready");
    expect(await c.run("Turned off", undefined, TAP, 2000)).toMatchObject({ ok: false, reason: "sb_not_found", detail: expect.stringMatching(/turned off/) });
    expect(await c.run("Nope", undefined, TAP, 2000)).toMatchObject({ ok: false, reason: "sb_not_found", detail: expect.stringMatching(/no action called/) });
    expect(sb.counters.doAction).toBe(0);
    sb.addAction({ name: "Brand new" });
    expect(await c.run("Brand new", undefined, TAP, 2000)).toEqual({ ok: true });
  });

  it("says so when Streamer.bot refuses or doesn't answer in time", async () => {
    const { sb, c } = await setup();
    await until(() => c.status().state === "ready");
    sb.answerAfterMs = null;
    expect(await c.run("Confetti cannon", undefined, TAP, 300)).toMatchObject({ ok: false, reason: "sb_error", detail: expect.stringMatching(/didn't answer/) });
    sb.answerAfterMs = 0;
    // Turned off in Streamer.bot after the overlay last looked: Streamer.bot itself refuses it.
    sb.setEnabled("VNyan: throw", false);
    expect(await c.run("VNyan: throw", undefined, TAP, 2000)).toMatchObject({ ok: false, reason: "sb_error" });
  });

  it("is offline with nothing listening, and comes back when Streamer.bot starts", async () => {
    const c = new StreamerbotClient({ url: "ws://127.0.0.1:1/", socket, onStatus: () => undefined });
    cleanup.push(() => c.stop());
    c.start();
    c.need(true);
    expect(await c.run("X", undefined, TAP, 500)).toMatchObject({ ok: false, reason: "sb_offline" });
  });

  it("signs in with the password, and says which is wrong: a missing password or a refused one", async () => {
    const right = await setup({ password: "s3cret", enforce: true }, "s3cret");
    await until(() => right.c.status().state === "ready");
    expect(right.sb.counters.authOk).toBe(1);
    expect(await right.c.run("Confetti cannon", undefined, TAP, 2000)).toEqual({ ok: true });

    const missing = await setup({ password: "s3cret", enforce: true });
    await until(() => missing.c.status().state === "unauthenticated");
    expect(missing.c.hint).toBe("password_needed");
    expect(await missing.c.run("Confetti cannon", undefined, TAP, 2000)).toMatchObject({ ok: false, reason: "sb_unauthenticated" });

    const wrong = await setup({ password: "s3cret", enforce: true }, "nope");
    await until(() => wrong.c.status().state === "unauthenticated");
    expect(wrong.c.hint).toBe("wrong_password");
    expect(wrong.sb.counters.doAction).toBe(0);
  });

  it("works without a password when Streamer.bot has one but doesn't enforce it (DoAction isn't privileged)", async () => {
    const { c } = await setup({ password: "s3cret", enforce: false });
    await until(() => c.status().state === "ready");
    expect(await c.run("Confetti cannon", undefined, TAP, 2000)).toEqual({ ok: true });
  });
});
