import { describe, expect, it } from "vitest";
import { type AudioLike, WebPlayer } from "../src/music.js";

type Ev = "playing" | "ended" | "error";

/** An audio element as Chromium behaves: play() resolves or rejects, then playing, then ended. */
class FakeAudio implements AudioLike {
  static made: FakeAudio[] = [];
  src = "";
  volume = 1;
  preload = "";
  error: { code: number; message?: string } | null = null;
  paused = true;
  mode: "normal" | "silent" | "not_allowed" | "load_error" = "normal";
  private fns = new Map<Ev, Set<() => void>>();
  constructor() {
    FakeAudio.made.push(this);
  }
  addEventListener(type: Ev, fn: () => void) {
    if (!this.fns.has(type)) this.fns.set(type, new Set());
    this.fns.get(type)!.add(fn);
  }
  removeEventListener(type: Ev, fn: () => void) {
    this.fns.get(type)?.delete(fn);
  }
  emit(type: Ev) {
    for (const fn of [...(this.fns.get(type) ?? [])]) fn();
  }
  listeners() {
    return [...this.fns.values()].reduce((a, s) => a + s.size, 0);
  }
  play(): Promise<void> {
    if (this.mode === "not_allowed") return Promise.reject(Object.assign(new Error("play() failed because the user didn't interact with the document first."), { name: "NotAllowedError" }));
    if (this.mode === "load_error") {
      setTimeout(() => {
        this.error = { code: 4, message: "MEDIA_ELEMENT_ERROR: Format error" };
        this.emit("error");
      }, 2);
      return new Promise(() => undefined);
    }
    this.paused = false;
    if (this.mode === "normal") setTimeout(() => this.emit("playing"), 2);
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
}

const setup = (mode: FakeAudio["mode"] = "normal") => {
  let changes = 0;
  const player = new WebPlayer({
    makeAudio: () => {
      const a = new FakeAudio();
      a.mode = mode;
      return a;
    },
    onStatus: () => changes++,
  });
  return { player, changes: () => changes, last: () => FakeAudio.made.at(-1)! };
};

describe("playing a requested song", () => {
  it("says it started only once the song is playing, at the volume asked, and when it is over", async () => {
    const { player, last } = setup();
    const r = await player.play("http://agent/overlay/music/song/rain?token=t", 0.6, 1000);
    expect(r.ok).toBe(true);
    expect([last().src, last().volume, last().preload]).toEqual(["http://agent/overlay/music/song/rain?token=t", 0.6, "auto"]);
    let over = false;
    if (r.ok) void r.done.then(() => (over = true));
    await new Promise((res) => setTimeout(res, 5));
    expect(over).toBe(false);
    last().emit("ended");
    await new Promise((res) => setTimeout(res, 0));
    expect(over).toBe(true);
    expect(last().listeners()).toBe(0);
  });

  it("fails when the file can't be loaded, or the song doesn't start in time, and stops it", async () => {
    const bad = setup("load_error");
    expect(await bad.player.play("u", 1, 1000)).toEqual({ ok: false, reason: "track_failed", detail: "the song couldn't be loaded: MEDIA_ELEMENT_ERROR: Format error" });
    const slow = setup("silent");
    expect(await slow.player.play("u", 1, 30)).toEqual({ ok: false, reason: "track_failed", detail: "the song didn't start in time" });
    expect([slow.last().paused, slow.last().src]).toEqual([true, ""]);
    expect(new WebPlayer({ makeAudio: undefined }).status()).toEqual({ available: false });
  });

  it("in a tab nobody has clicked, says so and counts as unavailable until a click", async () => {
    const { player, changes } = setup("not_allowed");
    expect(player.status()).toEqual({ available: true });
    expect(await player.play("u", 1, 1000)).toEqual({ ok: false, reason: "player_unavailable", detail: "the browser wants a click on the page before it plays sound" });
    expect(player.blocked).toBe(true);
    expect(player.status()).toEqual({ available: false });
    expect(changes()).toBe(1);
    player.allowed();
    expect([player.blocked, changes()]).toEqual([false, 2]);
    player.allowed();
    expect(changes()).toBe(2);
  });

  it("a new song, or stop, ends the one before: its sound stops and its end is told", async () => {
    const { player } = setup();
    const a = await player.play("a", 1, 1000);
    const first = FakeAudio.made.at(-1)!;
    let aOver = false;
    if (a.ok) void a.done.then(() => (aOver = true));
    const b = await player.play("b", 1, 1000);
    await new Promise((res) => setTimeout(res, 0));
    expect([aOver, first.paused, first.src]).toEqual([true, true, ""]);
    let bOver = false;
    if (b.ok) void b.done.then(() => (bOver = true));
    player.stop();
    await new Promise((res) => setTimeout(res, 0));
    expect(bOver).toBe(true);
  });

  it("a stop before the song started answers as not played", async () => {
    const { player } = setup("silent");
    const pending = player.play("u", 1, 1000);
    player.stop();
    expect(await pending).toEqual({ ok: false, reason: "track_failed", detail: "stopped" });
  });
});
