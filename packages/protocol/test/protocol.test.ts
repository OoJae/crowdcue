import { describe, expect, it } from "vitest";
import { AgentToOverlay, AgentToRelay, Effect, EffectTarget, GameLinkToGame, GameLinkToOverlay, MESSAGE_PROBLEM_COPY, Track, lineHoldMs, lineOf, lineSettings, OverlayToAgent, playingCapMs, readingCapMs, PAUSE_COPY, PauseReason, RELEASE_COPY, ReleaseReason, TapRequest, TapStatus, cleanMessage, effectProblems, messageLength, messageProblem, parseMessage, publicEffect, GoalSpec, canonicalJson, obsKey, ChatName, cleanChatName, normaliseClaimCode } from "../src/index.js";

const hash = `0x${"ab".repeat(32)}`;

describe("effects", () => {
  it("applies defaults and hides the target from the public shape", () => {
    const e = Effect.parse({ id: "hat-rain", name: "Hat rain", price: "1000000", target: { kind: "vts.hotkey", hotkeyName: "Hats" } });
    expect(e.cooldownMs).toBe(0);
    expect(e.alert).toEqual({ durationMs: 4000 });
    expect(publicEffect(e)).toEqual({ id: "hat-rain", name: "Hat rain", price: "1000000", cooldownMs: 0 });
  });
  it("requires a hotkey id or name", () => {
    expect(EffectTarget.safeParse({ kind: "vts.hotkey" }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "vts.hotkey", hotkeyId: "abc" }).success).toBe(true);
    expect(EffectTarget.safeParse({ kind: "overlay.alert" }).success).toBe(true);
  });
  it("rejects non-decimal prices", () => {
    expect(Effect.safeParse({ id: "x", name: "X", price: "0x10", target: { kind: "overlay.alert" } }).success).toBe(false);
    expect(Effect.safeParse({ id: "x", name: "X", price: "01", target: { kind: "overlay.alert" } }).success).toBe(false);
  });
});

describe("VTube Studio effect kinds", () => {
  it("fill in sensible defaults and check their limits", () => {
    expect(EffectTarget.parse({ kind: "vts.expression", expressionFile: "Smile.exp3.json" })).toEqual({ kind: "vts.expression", expressionFile: "Smile.exp3.json", durationMs: 5000, fadeTime: 0.25 });
    expect(EffectTarget.parse({ kind: "vts.item", fileName: "tomato.png" })).toEqual({ kind: "vts.item", fileName: "tomato.png", size: 0.25, durationMs: 3000, order: 10, knock: 12 });
    expect(EffectTarget.parse({ kind: "vts.tint", color: "#FF0000" })).toMatchObject({ alpha: 255, mix: 1, durationMs: 5000 });
    expect(EffectTarget.parse({ kind: "vts.postprocessing", preset: "Boss" })).toMatchObject({ fadeTime: 0.5, durationMs: 8000 });
    expect(EffectTarget.safeParse({ kind: "vts.expression", expressionFile: "Smile.json" }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "vts.tint", color: "red" }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "vts.item", fileName: "tomato.png", size: 2 }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "vts.postprocessing", preset: "Boss", durationMs: 100 }).success).toBe(false);
  });

  it("combine up to four VTube Studio steps in a combo, each checked as on its own", () => {
    const boss = EffectTarget.parse({ kind: "combo", steps: [{ kind: "vts.tint", color: "#ff0000" }, { kind: "vts.postprocessing", preset: "Boss" }, { kind: "vts.hotkey", hotkeyName: "Angry" }] });
    expect(boss.kind === "combo" && boss.steps.map((x) => x.kind)).toEqual(["vts.tint", "vts.postprocessing", "vts.hotkey"]);
    expect(EffectTarget.safeParse({ kind: "combo", steps: [] }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "combo", steps: [{ kind: "overlay.alert" }] }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "combo", steps: [{ kind: "vts.hotkey" }] }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "combo", steps: Array.from({ length: 5 }, () => ({ kind: "vts.tint", color: "#ff0000" })) }).success).toBe(false);
  });
});

describe("OBS effect kinds", () => {
  it("fill in defaults, check limits, and give each step one key", () => {
    expect(EffectTarget.parse({ kind: "obs.filter", sourceName: "Webcam", filterName: "Shake" })).toEqual({ kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 5000 });
    expect(EffectTarget.parse({ kind: "obs.source", sourceName: "Confetti" })).toEqual({ kind: "obs.source", sourceName: "Confetti", durationMs: 5000 });
    expect(EffectTarget.parse({ kind: "obs.scene", sceneName: "Jumpscare" })).toMatchObject({ durationMs: 8000 });
    expect(EffectTarget.safeParse({ kind: "obs.scene", sceneName: "Jumpscare", durationMs: 120_000 }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "obs.filter", sourceName: "", filterName: "Shake" }).success).toBe(false);
    expect(EffectTarget.safeParse({ kind: "obs.media", inputName: "x".repeat(257) }).success).toBe(false);
    expect(obsKey({ kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 1000 })).toBe('["filter","Webcam","Shake"]');
    expect(obsKey({ kind: "obs.source", sourceName: "Confetti", durationMs: 1000 })).toBe('["source",null,"Confetti"]');
    expect(obsKey({ kind: "obs.source", sceneName: "Main", sourceName: "Confetti", durationMs: 1000 })).not.toBe(obsKey({ kind: "obs.source", sourceName: "Main\",\"Confetti", durationMs: 1000 }));
  });

  it("mix with VTube Studio steps in a combo, with one scene switch at most", () => {
    const boss = EffectTarget.parse({ kind: "combo", steps: [{ kind: "vts.tint", color: "#ff0000" }, { kind: "obs.filter", sourceName: "Webcam", filterName: "Red" }, { kind: "obs.media", inputName: "Horn" }] });
    expect(boss.kind === "combo" && boss.steps.map((x) => x.kind)).toEqual(["vts.tint", "obs.filter", "obs.media"]);
    expect(EffectTarget.safeParse({ kind: "combo", steps: [{ kind: "obs.scene", sceneName: "A" }, { kind: "obs.scene", sceneName: "B" }] }).success).toBe(false);
  });

  it("travel in the overlay's status, which older overlays may leave out", () => {
    const vts = { state: "ready" };
    expect(parseMessage(OverlayToAgent, { type: "status", vts, onAir: true })).toMatchObject({ type: "status" });
    expect(parseMessage(OverlayToAgent, { type: "status", vts, onAir: true, obs: { state: "ready", version: "31.0.2", scene: "Main", missing: ['["scene","Jumpscare"]'] } })).toMatchObject({ obs: { missing: ['["scene","Jumpscare"]'] } });
    expect(parseMessage(OverlayToAgent, { type: "status", vts, onAir: true, obs: { state: "maybe" } })).toBeNull();
  });
});

describe("messages", () => {
  it("parses ack and nack", () => {
    expect(parseMessage(OverlayToAgent, JSON.stringify({ type: "ack", id: hash, tookMs: 12 }))).toMatchObject({ type: "ack" });
    expect(parseMessage(OverlayToAgent, { type: "nack", id: hash, reason: "vts_queue_full" })).toMatchObject({ reason: "vts_queue_full" });
    expect(parseMessage(OverlayToAgent, { type: "nack", id: hash, reason: "because" })).toBeNull();
    expect(parseMessage(OverlayToAgent, "not json")).toBeNull();
  });
  it("parses a fire message with its target", () => {
    const m = parseMessage(AgentToOverlay, { type: "fire", id: hash, effectId: "wave", name: "Wave", target: { kind: "vts.hotkey", hotkeyId: "h1" }, alert: false, deadline: 1 });
    expect(m && m.type === "fire" && m.target.kind).toBe("vts.hotkey");
  });
  it("parses agent outcomes", () => {
    expect(parseMessage(AgentToRelay, { type: "fired", hash, effectId: "wave", at: 1 })).not.toBeNull();
    expect(parseMessage(AgentToRelay, { type: "status", paused: null })).toEqual({ type: "status", paused: null, unavailable: [] });
    expect(parseMessage(AgentToRelay, { type: "released", hash, effectId: "wave", reason: "ack_timeout" })).not.toBeNull();
    expect(parseMessage(AgentToRelay, { type: "released", hash, effectId: "wave" })).toBeNull();
  });
  it("types tap status by state", () => {
    expect(TapStatus.parse({ state: "released", reason: "cooldown" })).toEqual({ state: "released", reason: "cooldown" });
    expect(TapStatus.safeParse({ state: "released" }).success).toBe(false);
  });
});

describe("messages read aloud", () => {
  const tts = { id: "say", name: "Say it", price: "1000000", target: { kind: "overlay.tts" }, message: {} };

  it("defaults the voice settings and the review, and shows the message settings to viewers", () => {
    const e = Effect.parse(tts);
    expect(e.target).toEqual({ kind: "overlay.tts", rate: 1, pitch: 1, volume: 1, speak: true });
    expect(e.message).toEqual({ maxChars: 150, review: true, reviewMs: 120_000, turnMs: 600_000 });
    expect(publicEffect(e)).toEqual({ id: "say", name: "Say it", price: "1000000", cooldownMs: 0, message: { maxChars: 150, review: true, reviewMs: 120_000, turnMs: 600_000 } });
    expect(effectProblems(e)).toEqual([]);
  });

  it("pairs a message with overlay.tts and nothing else, and keeps TTS out of combos", () => {
    expect(effectProblems(Effect.parse({ ...tts, message: undefined }))).toHaveLength(1);
    expect(effectProblems(Effect.parse({ ...tts, target: { kind: "overlay.alert" } }))).toHaveLength(1);
    expect(EffectTarget.safeParse({ kind: "combo", steps: [{ kind: "overlay.tts" }] }).success).toBe(false);
    expect(Effect.safeParse({ ...tts, message: { maxChars: 301 } }).success).toBe(false);
    expect(Effect.safeParse({ ...tts, message: { reviewMs: 1000 } }).success).toBe(false);
    expect(Effect.safeParse({ ...tts, target: { kind: "overlay.tts", rate: 3 } }).success).toBe(false);
  });

  it("cleans what a viewer typed: no control or direction characters, no stacked marks, single spaces", () => {
    expect(cleanMessage("  hello\n\n  world\t! ")).toBe("hello world !");
    expect(cleanMessage("abc\u202edef\u200b")).toBe("abcdef"); // a direction override and a zero-width space
    expect(cleanMessage("👨\u200d👩\u200d👧")).toBe("👨\u200d👩\u200d👧"); // the emoji joiner stays
    expect([...cleanMessage("Z\u0351\u0352\u0353\u0354\u0355o")]).toHaveLength(4); // Z, two marks, o
    expect(cleanMessage("e\u0301")).toBe("é"); // NFC
    expect(messageLength("héllo 👋")).toBe(7);
  });

  it("says why a message can't be sent", () => {
    expect(messageProblem("hi chat!", 150)).toBeNull();
    expect(messageProblem("😂😂", 150)).toBeNull();
    expect(messageProblem("   ", 150)).toBe("empty");
    expect(messageProblem("...", 150)).toBe("empty");
    expect(messageProblem("x".repeat(11), 10)).toBe("too_long");
    for (const link of ["go to https://evil.example now", "www.spam.net", "join discord.gg/abc", "bit.ly/x", "see example.com", "t.co/abc"]) expect(messageProblem(link, 150), link).toBe("link");
    for (const ok of ["ok.so what", "this.is fine", "3.14 is pi", "wow...nice", "gg ez", "e.g. this"]) expect(messageProblem(ok, 150), ok).toBeNull();
    for (const p of ["empty", "too_long", "link"] as const) expect(MESSAGE_PROBLEM_COPY[p]).toBeTruthy();
  });

  it("carries the message from the tap request to the overlay, and the wait back to the viewer", () => {
    const pubkey = "02" + "11".repeat(32);
    expect(TapRequest.parse({ effectId: "say", viewer: pubkey, message: "hi" }).message).toBe("hi");
    expect(parseMessage(AgentToOverlay, { type: "fire", id: hash, effectId: "say", name: "Say", target: { kind: "overlay.tts" }, alert: false, deadline: 1, message: "hi" })).toMatchObject({ message: "hi" });
    expect(parseMessage(AgentToRelay, { type: "waiting", hash, effectId: "say", stage: "review", until: 5 })).not.toBeNull();
    expect(parseMessage(AgentToRelay, { type: "waiting", hash, effectId: "say", stage: "later" })).toBeNull();
    expect(TapStatus.parse({ state: "waiting", stage: "queue", ahead: 2 })).toEqual({ state: "waiting", stage: "queue", ahead: 2 });
    expect(parseMessage(OverlayToAgent, { type: "ended", id: hash })).not.toBeNull();
    expect(parseMessage(OverlayToAgent, { type: "status", vts: { state: "ready" }, onAir: null, speech: { available: true, voices: [{ name: "Samantha", lang: "en-US", default: true }] } })).not.toBeNull();
  });
});

describe("copy", () => {
  it("has text for every reason", () => {
    for (const r of ReleaseReason.options) expect(RELEASE_COPY[r]).toBeTruthy();
    for (const r of PauseReason.options) expect(PAUSE_COPY[r]).toBeTruthy();
  });
});

describe("goals", () => {
  const goal = { kind: "goal", title: "Hat rain", target: "300000000", options: [{ id: "main", label: "Hat rain" }], durationMs: 120_000, minPledge: "10000000", maxPledge: "100000000", suggested: ["10000000", "50000000"] };
  const vote = { kind: "vote", title: "Next game", options: [{ id: "a", label: "Chess" }, { id: "b", label: "Golf", effectId: "golf" }], durationMs: 60_000, minPledge: "1000", maxPledge: "100000000" };

  it("accepts a goal and a vote, defaulting to refundable", () => {
    expect(GoalSpec.parse(goal).mode).toBe("refundable");
    expect(GoalSpec.parse(vote).options[1]?.effectId).toBe("golf");
  });

  it("refuses shapes that can't be decided fairly", () => {
    const fails = (g: unknown) => expect(GoalSpec.safeParse(g).success).toBe(false);
    fails({ ...goal, target: undefined }); // a goal needs a target
    fails({ ...goal, options: [...goal.options, { id: "x", label: "x" }] }); // one option only
    fails({ ...vote, options: [vote.options[0]] }); // a vote needs two
    fails({ ...vote, mode: "all_pay" }); // votes charge only the winner
    fails({ ...vote, options: [vote.options[0], { ...vote.options[1], id: "a" }] }); // duplicate ids
    fails({ ...goal, minPledge: "200000000" }); // min above max
    fails({ ...goal, suggested: ["1"] }); // suggestion below the minimum
    fails({ ...goal, durationMs: 31 * 60_000 }); // windows are at most 30 minutes
  });

  it("writes canonical JSON: sorted keys, no spaces, undefined left out", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"x":2,"y":1}]},"b":1}');
    expect(canonicalJson("é")).toBe('"é"');
  });
});

describe("song requests", () => {
  const songs = { id: "song", name: "Song request", price: "2000000", target: { kind: "overlay.track" }, request: { tracks: [{ id: "rain", title: "Rain", artist: "Me", durationMs: 90_000, file: "chill/rain.ogg" }, { id: "intro", title: "Intro", file: "intro.mp3" }] } };

  it("keeps each song's file with the agent and shows viewers the titles", () => {
    const e = Effect.parse(songs);
    expect(e.target).toEqual({ kind: "overlay.track", volume: 0.8 });
    expect(e.request).toMatchObject({ review: false, reviewMs: 120_000, turnMs: 1_800_000 });
    const pub = publicEffect(e);
    expect(pub.request?.tracks).toEqual([{ id: "rain", title: "Rain", artist: "Me", durationMs: 90_000 }, { id: "intro", title: "Intro" }]);
    expect(JSON.stringify(pub)).not.toContain(".ogg");
    expect(effectProblems(e)).toEqual([]);
    expect(lineOf(e)).toBe("music");
    expect(lineSettings(pub)).toMatchObject({ review: false, turnMs: 1_800_000 });
    expect(lineOf(Effect.parse({ ...songs, target: { kind: "overlay.alert" }, request: undefined }))).toBeNull();
  });

  it("takes only paths inside the music folder", () => {
    for (const file of ["a.mp3", "sub/dir/b.ogg", "c d.wav"]) expect(Track.safeParse({ id: "x", title: "X", file }).success).toBe(true);
    for (const file of ["/etc/passwd", "../up.mp3", "a/../../b.mp3", "./a.mp3", "a//b.mp3", "dir/", "a\\b.mp3"]) expect(Track.safeParse({ id: "x", title: "X", file }).success, file).toBe(false);
  });

  it("pairs songs with overlay.track and nothing else, with ids that differ", () => {
    expect(effectProblems(Effect.parse({ ...songs, request: undefined }))).toHaveLength(1);
    expect(effectProblems(Effect.parse({ ...songs, target: { kind: "overlay.alert" } }))).toHaveLength(1);
    const twice = Effect.parse({ ...songs, request: { tracks: [songs.request.tracks[0], { ...songs.request.tracks[1], id: "rain" }] } });
    expect(effectProblems(twice)).toEqual(["effect song: song ids must differ (rain)"]);
    expect(TapRequest.safeParse({ effectId: "song", viewer: `02${"11".repeat(32)}`, trackId: "rain" }).success).toBe(true);
    expect(TapRequest.safeParse({ effectId: "song", viewer: `02${"11".repeat(32)}`, trackId: "Rain!" }).success).toBe(false);
  });

  it("says how long a line tap's money may stay held", () => {
    const pub = publicEffect(Effect.parse({ ...songs, request: { ...songs.request, review: true, reviewMs: 60_000, turnMs: 600_000 } }));
    expect(playingCapMs({ durationMs: 90_000 })).toBe(105_000);
    expect(playingCapMs(undefined)).toBe(615_000);
    expect(playingCapMs({ durationMs: 1_800_000 })).toBe(1_800_000);
    expect(lineHoldMs(pub, { durationMs: 90_000 })).toBe(60_000 + 600_000 + 105_000);
    expect(lineHoldMs({ ...pub, request: { ...pub.request!, review: false } }, undefined)).toBe(600_000 + 615_000);
    const say = publicEffect(Effect.parse({ id: "say", name: "Say", price: "1", target: { kind: "overlay.tts" }, message: {} }));
    expect(lineHoldMs(say)).toBe(120_000 + 600_000 + 60_000);
    expect(readingCapMs("x".repeat(500))).toBe(60_000);
    expect(readingCapMs("hello")).toBe(5600);
    expect(lineHoldMs({})).toBeNull();
  });
});

describe("game actions and Game Link", () => {
  it("takes an action id and small params, and keeps the target from viewers", () => {
    const e = Effect.parse({ id: "slime", name: "Slime", price: "1000000", target: { kind: "game.action", action: "spawn-slime", params: { count: 3, color: "green", big: true } } });
    expect(e.target).toEqual({ kind: "game.action", action: "spawn-slime", params: { count: 3, color: "green", big: true } });
    expect(JSON.stringify(publicEffect(e))).not.toContain("spawn-slime");
    expect(effectProblems(e)).toEqual([]);
    for (const target of [
      { kind: "game.action", action: "Spawn Slime" },
      { kind: "game.action", action: "x".repeat(41) },
      { kind: "game.action", action: "a", params: { "bad key": 1 } },
      { kind: "game.action", action: "a", params: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p${i}`, i])) },
      { kind: "game.action", action: "a", params: { nested: { no: 1 } } },
    ])
      expect(EffectTarget.safeParse(target).success, JSON.stringify(target)).toBe(false);
    expect(RELEASE_COPY.game_busy).toBe("The streamer's game is busy right now");
  });

  it("speaks the Game Link messages both ways", () => {
    expect(GameLinkToGame.safeParse({ type: "hello", v: 1, key: "k", client: "Crowdcue overlay" }).success).toBe(true);
    expect(GameLinkToGame.safeParse({ type: "hello", v: 2, client: "x" }).success).toBe(false);
    expect(GameLinkToGame.safeParse({ type: "run", id: hash, action: "rain", effect: "Rain", timeoutMs: 4000 }).success).toBe(true);
    expect(GameLinkToGame.safeParse({ type: "run", id: hash, action: "rain", effect: "Rain", timeoutMs: 0 }).success).toBe(false);
    expect(GameLinkToOverlay.safeParse({ type: "welcome", v: 1, game: "Garden", actions: [{ id: "rain", name: "Make it rain" }] }).success).toBe(true);
    expect(GameLinkToOverlay.safeParse({ type: "result", id: hash, ok: false, reason: "busy", detail: "already raining" }).success).toBe(true);
    expect(GameLinkToOverlay.safeParse({ type: "result", id: hash, ok: false, reason: "on_fire" }).success).toBe(false);
    expect(GameLinkToOverlay.safeParse({ type: "denied", reason: "bad_key" }).success).toBe(true);
  });
});

describe("chat names", () => {
  it("cleans a chat name the way the relay and the agent both check it", () => {
    expect(cleanChatName("  the\n\tgreat\u200b one ")).toBe("the great one");
    expect(cleanChatName("\u200b\u0007")).toBeNull();
    // 25 characters, counted as code points: 25 emoji pass, and the 26th is cut without splitting one.
    const emoji = "🎉".repeat(26);
    const cut = cleanChatName(emoji)!;
    expect([...cut]).toHaveLength(25);
    expect(ChatName.safeParse(cut).success).toBe(true);
    expect(ChatName.safeParse(emoji).success).toBe(false);
    expect(ChatName.safeParse("a\u0007b").success).toBe(false);
  });

  it("reads a claim code whatever its case, and nothing that can't be one", () => {
    expect(normaliseClaimCode(" 7kq2 ")).toBe("7KQ2");
    for (const bad of ["7KQ", "7KQ22", "0KQ2", "IKQ2", "7KQ!"]) expect(normaliseClaimCode(bad)).toBeNull();
  });
});
