import { describe, expect, it } from "vitest";
import { type SynthLike, type UtteranceLike, type VoiceLike, WebSpeech, captionMs } from "../src/speech.js";

const voice = (name: string, lang: string, extra: Partial<VoiceLike> = {}): VoiceLike => ({ name, lang, default: false, localService: true, ...extra });

class FakeUtterance implements UtteranceLike {
  voice: VoiceLike | null = null;
  lang = "";
  rate = 1;
  pitch = 1;
  volume = 1;
  onstart: UtteranceLike["onstart"] = null;
  onend: UtteranceLike["onend"] = null;
  onerror: UtteranceLike["onerror"] = null;
  constructor(public text: string) {}
}

/** speechSynthesis as Chromium behaves: voices arrive later, start then end, cancel interrupts. */
class FakeSynth implements SynthLike {
  voices: VoiceLike[] = [];
  spoken: UtteranceLike[] = [];
  speaking = false;
  mode: "normal" | "silent" | "error" | "no_start_event" | "not_allowed" = "normal";
  readMs = 40;
  private current: UtteranceLike | null = null;
  private listeners: Array<() => void> = [];
  getVoices = () => this.voices;
  addEventListener(_type: "voiceschanged", fn: () => void) {
    this.listeners.push(fn);
  }
  load(vs: VoiceLike[]) {
    this.voices = vs;
    for (const fn of this.listeners) fn();
  }
  speak(u: UtteranceLike) {
    this.spoken.push(u);
    this.current = u;
    if (this.mode === "silent") return;
    if (this.mode === "error") return void setTimeout(() => u.onerror?.({ error: "synthesis-failed" }), 5);
    if (this.mode === "not_allowed") return void setTimeout(() => u.onerror?.({ error: "not-allowed" }), 1);
    setTimeout(() => {
      if (this.current !== u) return;
      this.speaking = true;
      if (this.mode !== "no_start_event") u.onstart?.({});
      setTimeout(() => {
        if (this.current !== u) return;
        this.speaking = false;
        this.current = null;
        u.onend?.({});
      }, this.readMs);
    }, 5);
  }
  cancel() {
    const u = this.current;
    this.current = null;
    this.speaking = false;
    u?.onerror?.({ error: "interrupted" });
  }
  pause() {}
  resume() {}
}

const TARGET = { kind: "overlay.tts" as const, rate: 1.2, pitch: 0.9, volume: 0.8, speak: true };
const setup = (voices: VoiceLike[] = [voice("Samantha", "en-US", { default: true }), voice("Thomas", "fr-FR"), voice("Google UK English", "en-GB", { localService: false })]) => {
  const synth = new FakeSynth();
  synth.voices = voices;
  let changes = 0;
  const speech = new WebSpeech({ synth, Utterance: FakeUtterance, onStatus: () => changes++ });
  return { synth, speech, changes: () => changes };
};

describe("read aloud with the browser's voices", () => {
  it("is available only with voices, and says when they arrive", () => {
    expect(new WebSpeech({ synth: undefined, Utterance: undefined }).status()).toEqual({ available: false });
    const { synth, speech, changes } = setup([]);
    expect(speech.status()).toEqual({ available: false });
    synth.load([voice("Samantha", "en-US", { default: true })]);
    expect(changes()).toBe(1);
    expect(speech.status()).toEqual({ available: true, voices: [{ name: "Samantha", lang: "en-US", default: true }] });
  });

  it("picks the named voice, else the language's voice on this machine, else any voice on this machine", () => {
    const { speech } = setup();
    expect(speech.pickVoice({ voice: "thomas" })?.name).toBe("Thomas");
    expect(speech.pickVoice({ voice: "Nobody", lang: "fr" })?.name).toBe("Thomas");
    expect(speech.pickVoice({ lang: "en-GB" })?.name).toBe("Google UK English"); // the only one for that language
    expect(speech.pickVoice({ lang: "en" })?.name).toBe("Samantha"); // local beats network
    expect(speech.pickVoice({ lang: "ja-JP" })?.name).toBe("Samantha");
  });

  it("says it started only once speech has begun, and when it is over", async () => {
    const { synth, speech } = setup();
    const r = await speech.say("hello chat", { ...TARGET, voice: "Samantha" }, 1000);
    expect(r.ok).toBe(true);
    expect(synth.speaking).toBe(true);
    const u = synth.spoken[0]!;
    expect([u.text, u.voice?.name, u.lang, u.rate, u.pitch, u.volume]).toEqual(["hello chat", "Samantha", "en-US", 1.2, 0.9, 0.8]);
    if (r.ok) await r.done;
    expect(synth.speaking).toBe(false);
  });

  it("fails, and stops trying, when speech doesn't start in time or errors", async () => {
    const { synth, speech } = setup();
    synth.mode = "silent";
    expect(await speech.say("hi", TARGET, 80)).toEqual({ ok: false, reason: "tts_failed", detail: "speech didn't start in time" });
    synth.mode = "error";
    expect(await speech.say("hi", TARGET, 1000)).toEqual({ ok: false, reason: "tts_failed", detail: "speech error: synthesis-failed" });
    expect(await setup([]).speech.say("hi", TARGET, 1000)).toMatchObject({ ok: false, reason: "tts_unavailable" });
  });

  it("in a tab nobody has clicked, says so and counts as unavailable until a click", async () => {
    const { synth, speech, changes } = setup();
    synth.mode = "not_allowed";
    expect(await speech.say("hi", TARGET, 1000)).toEqual({ ok: false, reason: "tts_failed", detail: "the browser wants a click on the page before it speaks" });
    expect(speech.blocked).toBe(true);
    expect(speech.status()).toEqual({ available: false });
    expect(changes()).toBe(1);
    synth.mode = "normal";
    speech.allowed();
    expect(changes()).toBe(2);
    expect(speech.status().available).toBe(true);
    speech.allowed(); // nothing to tell this time
    expect(changes()).toBe(2);
    const r = await speech.say("hi", TARGET, 1000);
    expect(r.ok).toBe(true);
  });

  it("counts the browser saying it is speaking, or the message ending, when a voice never sends start", async () => {
    const { synth, speech } = setup();
    synth.mode = "no_start_event";
    synth.readMs = 400;
    const long = await speech.say("a long one", TARGET, 1000);
    expect(long.ok).toBe(true);
    expect(synth.speaking).toBe(true); // found by asking, while it is still being read
    if (long.ok) await long.done;
    synth.readMs = 10;
    const short = await speech.say("hi", TARGET, 1000);
    expect(short.ok).toBe(true); // over before anyone asked: it ended without an error, so it was read
  });

  it("a new message, or cancel, cuts off the one before", async () => {
    const { synth, speech } = setup();
    synth.readMs = 10_000;
    const first = await speech.say("first", TARGET, 1000);
    const second = speech.say("second", TARGET, 1000);
    if (first.ok) await first.done; // ended by the second
    expect((await second).ok).toBe(true);
    speech.cancel();
    expect(synth.speaking).toBe(false);
  });

  it("keeps a caption-only message up long enough to read", () => {
    expect(captionMs("hi")).toBe(4000);
    expect(captionMs("x".repeat(150))).toBe(10_500);
    expect(captionMs("x".repeat(300))).toBe(19_500);
  });
});
