import { LinkCode, LinkStatus } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CODE_MS, ChatLinks, cleanChatName, normaliseCode } from "../src/chat-links.js";
import { type Relay, startRelay } from "../src/index.js";
import { memoryLogger } from "../src/log.js";
import { RelayStore } from "../src/store.js";
import { FakeHub, STREAMER_PUBKEY, TestAgent, config, person, signIn, until } from "./fakes.js";

describe("claim codes", () => {
  const setup = () => {
    const clock = { t: 1_000_000 };
    const store = new RelayStore(null);
    const links = new ChatLinks({ store, now: () => clock.t });
    return { clock, store, links };
  };

  it("are four characters a chat font can't confuse, typed in any case, and hold back names that aren't plain text", () => {
    expect(normaliseCode(" 7kq2 ")).toBe("7KQ2");
    expect(normaliseCode("70Q2")).toBeNull(); // 0 is never used
    expect(normaliseCode("7KQ")).toBeNull();
    expect(normaliseCode("7KQ2X")).toBeNull();
    expect(cleanChatName("  Ann‮  the\n\tgreat ")).toBe("Ann the great");
    expect(cleanChatName("​\u0007")).toBeNull();
    expect(cleanChatName("🎉".repeat(30))).toBe("🎉".repeat(25));
    const { links } = setup();
    for (let i = 0; i < 12; i++) expect(LinkCode.parse(links.code(`s${i}a`, `0x${i}`)).code).toMatch(/^[2-9A-HJKMNP-Z]{4}$/);
  });

  it("link the chatter who types one to the viewer it was made for, once, for that streamer only", () => {
    const { links, clock } = setup();
    const code = links.code("nova", "0xann")!;
    expect(code.command).toBe(`!cue ${code.code}`);
    expect(links.code("nova", "0xann")).toEqual(code); // asking again gives the same one
    expect(links.redeem("other", code.code, "twitch", "u1", "Ann")).toBe("unknown_code");
    clock.t += 60_000;
    expect(links.redeem("nova", code.code.toLowerCase(), "twitch", "u1", "Ann")).toBe("linked");
    expect(links.nameOf("nova", "0xann")).toBe("Ann");
    expect(links.nameOf("other", "0xann")).toBeNull();
    expect(LinkStatus.parse(links.status("nova", "0xann"))).toEqual({ linked: { name: "Ann", platform: "twitch", at: clock.t }, code: null });
    // Used up.
    expect(links.redeem("nova", code.code, "kick", "k9", "Bob")).toBe("unknown_code");
  });

  it("run out after ten minutes", () => {
    const { links, clock } = setup();
    const code = links.code("nova", "0xann")!;
    expect(code.expiresAt).toBe(clock.t + CODE_MS);
    clock.t += CODE_MS;
    expect(links.redeem("nova", code.code, "youtube", "UC1", "Ann")).toBe("unknown_code");
    expect(links.status("nova", "0xann").code).toBeNull();
    expect(links.code("nova", "0xann")!.code).not.toBe(undefined);
  });

  it("move a chat account that links again, and let a viewer unlink", () => {
    const { links } = setup();
    links.redeem("nova", links.code("nova", "0xann")!.code, "twitch", "u1", "Ann");
    // The same chat account, linked from another viewer's code: it is theirs now.
    links.redeem("nova", links.code("nova", "0xbob")!.code, "twitch", "u1", "Ann");
    expect(links.nameOf("nova", "0xann")).toBeNull();
    expect(links.nameOf("nova", "0xbob")).toBe("Ann");
    // The same name on another platform is another account.
    links.redeem("nova", links.code("nova", "0xcat")!.code, "kick", "u1", "Ann");
    expect(links.nameOf("nova", "0xbob")).toBe("Ann");
    expect(links.forget("nova", "0xbob")).toEqual({ linked: null, code: null });
    expect(links.nameOf("nova", "0xbob")).toBeNull();
  });

  it("stop a chatter guessing: five wrong codes in ten minutes, then refused", () => {
    const { links, clock } = setup();
    const code = links.code("nova", "0xann")!;
    const wrong = code.code === "2222" ? "3333" : "2222";
    for (let i = 0; i < 5; i++) expect(links.redeem("nova", wrong, "twitch", "guesser", "G")).toBe("unknown_code");
    expect(links.redeem("nova", code.code, "twitch", "guesser", "G")).toBe("too_many");
    expect(links.redeem("nova", code.code, "twitch", "someone-else", "S")).toBe("linked");
    clock.t += 10 * 60_000;
    expect(links.redeem("nova", wrong, "twitch", "guesser", "G")).toBe("unknown_code");
  });

  it("are rationed: twelve an hour per viewer", () => {
    const { links, clock } = setup();
    for (let i = 0; i < 12; i++) {
      expect(links.code("nova", "0xann")).not.toBeNull();
      links.forget("nova", "0xann");
    }
    expect(links.code("nova", "0xann")).toBeNull();
    clock.t += 3_600_000;
    expect(links.code("nova", "0xann")).not.toBeNull();
  });
});

describe("chat names through the relay", () => {
  let relay: Relay | null = null;
  const agents: TestAgent[] = [];
  afterEach(async () => {
    for (const a of agents.splice(0)) await a.close();
    await relay?.close();
    relay = null;
  });

  async function boot() {
    const hub = new FakeHub();
    hub.route(STREAMER_PUBKEY);
    relay = await startRelay(config(), { hub, log: memoryLogger() });
    const url = relay.url;
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(url + path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const a = await TestAgent.connect(url);
    agents.push(a);
    await until(() => relay!.sessions.get("demo")!.routeReady);
    a.goLive(10);
    await until(() => relay!.sessions.get("demo")!.paused === null);
    return { relay, url, a, call, hub };
  }
  let claims = 0;
  const claim = async (a: TestAgent, code: string, chatter = "tw-1", name = "Ann") => {
    const id = `c${++claims}`;
    a.send({ type: "claim", id, code, platform: "twitch", chatter, name });
    await until(() => a.of("claim_result").some((m) => m.id === id));
    return a.of("claim_result").find((m) => m.id === id)!.result;
  };

  it("gives a signed-in viewer a code only while the streamer's chat bot listens, and tells the pay page it does", async () => {
    const { a, call, url } = await boot();
    const ann = person(1);
    const s = await signIn(url, ann);
    expect((await call("POST", "/api/s/demo/link", {})).status).toBe(401);
    const off = await call("POST", "/api/s/demo/link", {}, s.auth);
    expect(off.status).toBe(409);
    expect(((await (await call("GET", "/api/s/demo")).json()) as { chatNames?: boolean }).chatNames).toBeUndefined();
    a.send({ type: "chat", listening: true });
    await until(() => relay!.sessions.get("demo")!.chatListening);
    expect(((await (await call("GET", "/api/s/demo")).json()) as { chatNames?: boolean }).chatNames).toBe(true);
    const code = LinkCode.parse(await (await call("POST", "/api/s/demo/link", {}, s.auth)).json());
    expect(LinkStatus.parse(await (await call("GET", "/api/s/demo/link", undefined, s.auth)).json())).toEqual({ linked: null, code });
    // The agent going away stops it listening.
    await a.close();
    await until(() => !relay!.sessions.get("demo")!.chatListening);
  });

  it("links the chatter, then names that viewer's taps on stream, but only taps that prove they are the viewer's", async () => {
    const { a, call, url, hub } = await boot();
    a.send({ type: "chat", listening: true });
    await until(() => relay!.sessions.get("demo")!.chatListening);
    const ann = person(1);
    hub.ready(ann.node);
    hub.ready(person(2).node);
    const s = await signIn(url, ann);
    const code = LinkCode.parse(await (await call("POST", "/api/s/demo/link", {}, s.auth)).json());
    expect(await claim(a, "ZZZZ")).toBe("unknown_code");
    expect(await claim(a, ` ${code.code.toLowerCase()} `)).toBe("linked");
    expect(LinkStatus.parse(await (await call("GET", "/api/s/demo/link", undefined, s.auth)).json()).linked).toMatchObject({ name: "Ann", platform: "twitch" });

    const tap = async (viewer: string, headers: Record<string, string> = {}, viewerName?: string) => {
      const before = a.of("handed").length;
      const res = await call("POST", "/api/s/demo/taps", { effectId: "wave", viewer, ...(viewerName ? { viewerName } : {}) }, headers);
      expect(res.status).toBe(200);
      await until(() => a.of("handed").length > before);
      return a.of("handed").at(-1)!;
    };
    // The name goes with where it was linked: a streamer who simulcasts to Twitch shows only Twitch names.
    expect(await tap(ann.node, s.auth)).toMatchObject({ viewerName: "Ann", namePlatform: "twitch" });
    // Without the session, or with it for another node, or naming itself: no name.
    expect(await tap(ann.node)).not.toHaveProperty("namePlatform");
    const bob = person(2);
    expect((await tap(bob.node, s.auth)).viewerName).toBeUndefined();
    expect((await tap(bob.node, {}, "Ann")).viewerName).toBeUndefined();

    // Unlinked: taps go nameless again.
    expect(LinkStatus.parse(await (await call("POST", "/api/s/demo/link/forget", {}, s.auth)).json()).linked).toBeNull();
    await new Promise((r) => setTimeout(r, 600)); // the per-viewer tap limit
    expect((await tap(ann.node, s.auth)).viewerName).toBeUndefined();
  });
});
