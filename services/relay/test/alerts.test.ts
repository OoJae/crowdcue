import { describe, expect, it } from "vitest";
import { alertingLogger } from "../src/alerts.js";
import { loadConfig } from "../src/config.js";
import { memoryLogger } from "../src/log.js";

function setup(over: Partial<{ minIntervalMs: number; maxPerHour: number }> = {}, answer: () => Response | Promise<Response> = () => new Response("ok")) {
  const clock = { t: 1_000_000 };
  const posted: Array<{ url: string; body: { text: string; content: string } }> = [];
  const inner = memoryLogger();
  const fetchFn = (async (url: string, init: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return answer();
  }) as unknown as typeof fetch;
  const log = alertingLogger(inner, { webhookUrl: "https://hooks.example/abc", minIntervalMs: 600_000, maxPerHour: 20, name: "testnet hub", ...over }, { fetch: fetchFn, now: () => clock.t });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { log, inner, posted, clock, settle };
}

describe("alerts to the operator's webhook", () => {
  it("posts errors and anomalies, and still writes everything to the log", async () => {
    const { log, inner, posted, settle } = setup();
    log.info("accepted a viewer channel");
    log.warn("accept_channel failed", { attempt: 1 });
    log.error("treasury: couldn't pay out; channels can't be funded (nor streamers' grants sent) until it can", { error: "Insufficient CKB" });
    log.anomaly("goal_outcome_rejected", { slug: "demo" });
    await settle();
    expect(inner.lines.map((l) => l.level)).toEqual(["info", "warn", "error", "anomaly"]);
    expect(posted.map((p) => p.url)).toEqual(["https://hooks.example/abc", "https://hooks.example/abc"]);
    expect(posted[0]!.body.text).toBe(`[testnet hub] Error: treasury: couldn't pay out; channels can't be funded (nor streamers' grants sent) until it can\n{"error":"Insufficient CKB"}`);
    // Discord reads `content`, Slack `text`.
    expect(posted[0]!.body.content).toBe(posted[0]!.body.text);
    expect(posted[1]!.body.text).toMatch(/^\[testnet hub\] ANOMALY: goal_outcome_rejected/);
    expect(log.alertStats()).toMatchObject({ sent: 2, suppressed: 0, failed: 0 });
  });

  it("posts the warnings that hold viewers or streamers up, and no others", async () => {
    const { log, posted, settle } = setup();
    log.warn("the hub still can't route to a streamer over its own ready channel: dropping the streamer's node, which dials back, so the channel comes back up and fnn forgets its history", { nodePubkey: "03cd" });
    log.warn("the hub's wallet has fewer free cells than opens it may accept at once; split it", { cells: 1 });
    log.warn("treasury: the treasury can't spare 300 CKB for another of the hub's cells; it keeps enough to refill every slot once");
    log.warn("viewer asked for a public channel; ignoring it");
    log.warn("couldn't check the hub's channel to a streamer");
    await settle();
    expect(posted.map((p) => p.body.text.split(":")[0])).toEqual(["[testnet hub] Warning", "[testnet hub] Warning", "[testnet hub] Warning"]);
  });

  it("says the same thing at most once in the interval, and counts the repeats into the next one", async () => {
    const { log, posted, clock, settle } = setup();
    log.error("couldn't reach the chain");
    log.error("couldn't reach the chain");
    log.error("couldn't reach the chain");
    log.error("something else");
    clock.t += 600_000;
    log.error("couldn't reach the chain");
    await settle();
    expect(posted.map((p) => p.body.text.split("\n")[0])).toEqual(["[testnet hub] Error: couldn't reach the chain", "[testnet hub] Error: something else", "[testnet hub] Error: couldn't reach the chain"]);
    expect(posted[2]!.body.text).toContain("(2 more like it since the last alert)");
    expect(log.alertStats().suppressed).toBe(2);
  });

  it("stops at the hourly cap, and starts again after the hour", async () => {
    const { log, posted, clock, settle } = setup({ maxPerHour: 3 });
    for (let i = 0; i < 5; i++) log.error(`problem ${i}`);
    clock.t += 3_600_001;
    log.error("problem 9");
    await settle();
    expect(posted.map((p) => p.body.text.split(": ")[1])).toEqual(["problem 0", "problem 1", "problem 2", "problem 9"]);
  });

  it("cuts a long alert short", async () => {
    const { log, posted, settle } = setup();
    log.error("big", { blob: "x".repeat(5000) });
    await settle();
    expect(posted[0]!.body.text.length).toBe(1800);
    expect(posted[0]!.body.text.endsWith("…")).toBe(true);
  });

  it("notes a webhook that fails once, in the log as info, never as another alert", async () => {
    const { log, inner, posted, settle } = setup({}, () => new Response("gone", { status: 404 }));
    log.error("one");
    log.error("two");
    await settle();
    await settle();
    expect(posted).toHaveLength(2);
    expect(inner.lines.filter((l) => l.msg.includes("couldn't post an alert"))).toEqual([{ level: "info", msg: "couldn't post an alert to the operator's webhook", fields: { error: "HTTP 404" } }]);
    expect(log.alertStats()).toMatchObject({ sent: 0, failed: 2, lastError: "HTTP 404" });
  });

  it("is set from the environment, where the webhook's secret URL belongs, and is off without it", () => {
    expect(loadConfig(null, {}).alerts).toBeUndefined();
    expect(loadConfig(null, { CROWDCUE_ALERT_WEBHOOK: "https://hooks.example/abc", CROWDCUE_ALERT_NAME: "testnet hub" }).alerts).toEqual({ webhookUrl: "https://hooks.example/abc", minIntervalMs: 600_000, maxPerHour: 20, name: "testnet hub" });
    expect(() => loadConfig(null, { CROWDCUE_ALERT_WEBHOOK: "not a url" })).toThrow(/alerts.webhookUrl/);
  });
});
