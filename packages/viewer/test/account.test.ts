import { describe, expect, it } from "vitest";
import { type Identity, RelayClient, RelayError, RelaySession } from "../src/index.js";
import { HUB, ME, World } from "./fakes.js";

function setup(over: Partial<Identity> = {}, opts: { hubPubkey?: string } = {}) {
  const w = new World();
  w.account.sponsored = { left: 5, perViewer: 5, maxPrice: "100000000" };
  const signed: Array<{ hub: string; node: string; nonce: string }> = [];
  const who: Identity = {
    ckbPubkey: `0x02${"11".repeat(32)}`,
    nodePubkey: ME,
    credential: `0x${"cc".repeat(32)}`,
    sign: (c) => {
      signed.push(c);
      return `0x${"5a".repeat(64)}`;
    },
    ...over,
  };
  const accounts: unknown[] = [];
  const session = new RelaySession(new RelayClient("http://relay.test", { fetch: w.fetch }), who, { now: w.now, onAccount: (a) => void accounts.push(a), ...opts });
  const calls = (path: string) => w.relayCalls.filter((c) => c.path === path).length;
  return { w, session, signed, accounts, calls, who };
}

describe("the viewer's session at the relay", () => {
  it("signs the relay's challenge with the CKB key and names the node it pays from", async () => {
    const { w, session, signed, accounts } = setup();
    const s = await session.signIn();
    expect(signed).toEqual([{ hub: HUB, node: ME, nonce: expect.stringMatching(/^nonce-/) }]);
    expect(w.sessions).toEqual([{ nonce: signed[0]!.nonce, ckbPubkey: `0x02${"11".repeat(32)}`, nodePubkey: ME, credential: `0x${"cc".repeat(32)}`, signature: `0x${"5a".repeat(64)}` }]);
    expect(s.account.sponsored?.left).toBe(5);
    expect(session.account).toEqual(w.account);
    expect(session.hub).toEqual(w.streamerInfo.hub);
    expect(accounts).toHaveLength(1);
  });

  it("leaves the credential out for a wallet that has no passkey", async () => {
    const { w, session } = setup({ credential: undefined });
    await session.signIn();
    expect("credential" in w.sessions[0]).toBe(false);
  });

  it("signs in once, however many calls need it at the same moment", async () => {
    const { session, calls } = setup();
    await Promise.all([session.refresh(), session.refresh(), session.sponsoredTap("demo", "wave")]);
    expect(calls("/api/viewers/challenge")).toBe(1);
    expect(calls("/api/viewers/session")).toBe(1);
  });

  it("signs in again when the relay stops taking the token, and when the token is about to run out", async () => {
    const { w, session, calls } = setup();
    await session.refresh();
    // The relay restarted with another secret.
    w.token = "token-000000000000000002";
    w.account = { ...w.account, sponsored: { left: 3, perViewer: 5, maxPrice: "100000000" } };
    expect((await session.refresh()).sponsored?.left).toBe(3);
    expect(calls("/api/viewers/session")).toBe(2);
    // Nearly twelve hours on: replaced before it is used, without a failed call first.
    w.clock += w.tokenLifeMs - 30_000;
    await session.refresh();
    expect(calls("/api/viewers/session")).toBe(3);
    expect(calls("/api/viewers/me")).toBe(4);
  });

  it("stops when the passkey gives other keys than the relay saw first", async () => {
    const { w, session } = setup();
    w.sessionRefuse = { status: 409, error: { error: "keys_changed" } };
    const e = await session.refresh().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayError);
    expect((e as RelayError).api.error).toBe("keys_changed");
    expect(session.account).toBeNull();
  });

  it("doesn't sign a challenge that names another hub", async () => {
    const { w, session, signed } = setup({}, { hubPubkey: HUB });
    w.challengeHub = `02${"ee".repeat(32)}`;
    await expect(session.signIn()).rejects.toThrow(/another hub/);
    expect(signed).toHaveLength(0);
    w.challengeHub = HUB;
    await expect(session.signIn()).resolves.toMatchObject({ token: w.token });
  });

  it("lends a tap its token only if it already has a fresh one, and links the viewer's chat name", async () => {
    const { w, session, calls } = setup();
    expect(session.freshToken()).toBeNull();
    expect(calls("/api/viewers/session")).toBe(0); // asking never signs in
    expect((await session.linkStatus("demo")).linked).toBeNull();
    expect(session.freshToken()).toBe(w.token);
    expect(await session.linkCode("demo")).toEqual({ code: "7KQ2", command: "!cue 7KQ2", expiresAt: w.clock + 600_000 });
    w.link = { name: "Ann", platform: "twitch", at: w.clock };
    expect((await session.linkStatus("demo")).linked).toEqual(w.link);
    expect(await session.unlink("demo")).toEqual({ linked: null, code: null });
    expect(w.relayCalls.filter((c) => c.path.startsWith("/api/s/demo/link")).every((c) => c.auth === `Bearer ${w.token}`)).toBe(true);
    // With under a minute left, a tap goes without it rather than with one about to fail.
    w.clock += w.tokenLifeMs - 59_000;
    expect(session.freshToken()).toBeNull();
  });

  it("passes other refusals through as they are", async () => {
    const { w, session, calls } = setup();
    w.freeRefuse = { status: 403, error: { error: "no_free_taps" } };
    await expect(session.sponsoredTap("demo", "wave")).rejects.toMatchObject({ status: 403, api: { error: "no_free_taps" } });
    expect(calls("/api/viewers/session")).toBe(1);
  });
});
