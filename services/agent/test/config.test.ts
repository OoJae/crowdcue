import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STARTER_EFFECTS, loadConfig } from "../src/config.js";

const HUB = "02" + "ab".repeat(32);
/** What the one-click node's environment holds: no config file at all. */
const ENV = {
  CROWDCUE_SLUG: "nova",
  CROWDCUE_NAME: "Nova",
  CROWDCUE_NETWORK: "testnet",
  CROWDCUE_SEED: "11".repeat(32),
  CROWDCUE_RELAY_URL: "wss://relay.example/agent",
  CROWDCUE_RELAY_TOKEN: "r".repeat(32),
  CROWDCUE_OVERLAY_TOKEN: "o".repeat(32),
  CROWDCUE_HUB_PUBKEY: HUB,
  CROWDCUE_DATA_DIR: "/data/agent",
  PORT: "8788",
};

describe("the agent's config", () => {
  it("comes from the environment alone, with on-screen alerts to start with", () => {
    const c = loadConfig(null, ENV);
    expect(c).toMatchObject({ slug: "nova", name: "Nova", network: "testnet", relay: { url: "wss://relay.example/agent" }, hub: { pubkey: HUB, accept: true }, dataDir: "/data/agent", overlay: { port: 8788 } });
    expect(c.hub.address).toBeUndefined();
    expect(c.effects.map((e) => e.id)).toEqual(STARTER_EFFECTS.map((e) => e.id));
    expect(c.effects.every((e) => e.target.kind === "overlay.alert" && BigInt(e.price) >= 100_000_000n)).toBe(true);
    expect(c.goals.controlToken).toBeUndefined();
  });

  it("takes a setup code of its own, so a leaked one can change without changing the overlay's URL", () => {
    const c = loadConfig(null, { ...ENV, CROWDCUE_CONTROL_TOKEN: "c".repeat(32) });
    expect(c.goals.controlToken).toBe("c".repeat(32));
    expect(c.overlay.token).toBe("o".repeat(32));
    expect(c.goals.countWaitMs).toBe(5000);
    expect(() => loadConfig(null, { ...ENV, CROWDCUE_CONTROL_TOKEN: "short" })).toThrow(/goals\.controlToken/);
  });

  it("offers a chat platform only when its app is set up, from the environment or the file", () => {
    expect(loadConfig(null, ENV).chat).toEqual({ urls: {} });
    const c = loadConfig(null, { ...ENV, CROWDCUE_TWITCH_CLIENT_ID: "twitch-app", CROWDCUE_YOUTUBE_CLIENT_ID: "g.apps", CROWDCUE_YOUTUBE_CLIENT_SECRET: "g-secret" });
    expect(c.chat).toEqual({ twitch: { clientId: "twitch-app" }, youtube: { clientId: "g.apps", clientSecret: "g-secret", dailyUnits: 4000, minPollMs: 10_000 }, urls: {} });
    // YouTube needs both halves: a client id alone is refused, by name.
    expect(() => loadConfig(null, { ...ENV, CROWDCUE_YOUTUBE_CLIENT_ID: "g.apps" })).toThrow(/chat\.youtube\.clientSecret/);
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-config-"));
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ chat: { youtube: { clientId: "file.apps", dailyUnits: 1500 } } }));
    const fromFile = loadConfig(join(dir, "agent.json"), { ...ENV, CROWDCUE_YOUTUBE_CLIENT_SECRET: "env-secret" });
    expect(fromFile.chat.youtube).toEqual({ clientId: "file.apps", clientSecret: "env-secret", dailyUnits: 1500, minPollMs: 10_000 });
  });

  it("names every setting that is missing, and refuses a hub address that isn't a TCP multiaddr", () => {
    expect(() => loadConfig(null, {})).toThrow(/from the environment[\s\S]*slug[\s\S]*seed[\s\S]*relay\.url/);
    expect(() => loadConfig(null, { ...ENV, CROWDCUE_HUB_P2P_ADDRESS: "hub.example:8228" })).toThrow(/hub\.address: a multiaddr/);
    expect(loadConfig(null, { ...ENV, CROWDCUE_HUB_P2P_ADDRESS: "/dns4/host.docker.internal/tcp/8545/p2p/QmHub" }).hub.address).toBe("/dns4/host.docker.internal/tcp/8545/p2p/QmHub");
  });

  it("lets the environment override a file, and keeps the file's own effects", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-config-"));
    const path = join(dir, "agent.config.json");
    const wave = { id: "wave", name: "Wave", price: "5000000", cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Wave" } };
    writeFileSync(path, JSON.stringify({ slug: "old", name: "Old", network: "dev", fnn: {}, seed: "22".repeat(32), relay: { url: "ws://127.0.0.1:1/agent", token: "t".repeat(16) }, overlay: { token: "x".repeat(16) }, effects: [wave] }));
    const c = loadConfig(path, { ...ENV, CROWDCUE_NETWORK: "" });
    expect(c).toMatchObject({ slug: "nova", name: "Nova", network: "dev", seed: "11".repeat(32) });
    expect(c.effects.map((e) => e.id)).toEqual(["wave"]);
  });

  it("starts a token config with no effects only if it names some: the starter prices are CKB", () => {
    const token = { kind: "udt", symbol: "tUSD", decimals: 6, script: { code_hash: "0x" + "cd".repeat(32), hash_type: "type", args: "0x" + "ef".repeat(32) } };
    const dir = mkdtempSync(join(tmpdir(), "agent-config-"));
    const path = join(dir, "agent.config.json");
    writeFileSync(path, JSON.stringify({ asset: token }));
    expect(() => loadConfig(path, ENV)).toThrow(/effects/);
  });
});
