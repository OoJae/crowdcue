import type { EffectTarget, ReleaseReason, SpeechStatus } from "@crowdcue/protocol";

export type TtsTarget = Extract<EffectTarget, { kind: "overlay.tts" }>;
export type SayResult = { ok: true; done: Promise<void> } | { ok: false; reason: Extract<ReleaseReason, "tts_unavailable" | "tts_failed">; detail?: string };

/** What the overlay core needs from text-to-speech. */
export interface SpeechLike {
  status(): SpeechStatus;
  /**
   * Starts reading `text`. Resolves once speech has really begun (then `done` resolves when it
   * ends), or with the reason it didn't within `timeoutMs`. Only then is the viewer charged.
   */
  say(text: string, target: TtsTarget, timeoutMs: number): Promise<SayResult>;
  /** Stops whatever is being read. */
  cancel(): void;
}

/** The parts of the Web Speech API this uses, so tests can pass a stand-in. */
export interface SynthLike {
  getVoices(): VoiceLike[];
  speak(u: UtteranceLike): void;
  cancel(): void;
  pause(): void;
  resume(): void;
  readonly speaking: boolean;
  addEventListener(type: "voiceschanged", fn: () => void): void;
}
export interface VoiceLike {
  readonly name: string;
  readonly lang: string;
  readonly default: boolean;
  readonly localService: boolean;
}
export interface UtteranceLike {
  text: string;
  voice: VoiceLike | null;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  onstart: ((ev: unknown) => void) | null;
  onend: ((ev: unknown) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
}

const MAX_VOICES = 400;
/** Chromium stops a long utterance from a network voice after about 15 s unless it is nudged. */
const NUDGE_MS = 10_000;

/**
 * Text-to-speech with the browser's own voices (`speechSynthesis`). In OBS on macOS these are the
 * system's voices. Nothing leaves the streaming PC.
 *
 * Whether OBS's browser source has voices, and whether OBS captures what they say, is spike 5's to
 * confirm on the streamer's machine. Until then the overlay reports `available: false` when it finds
 * no voices, and read-aloud effects are greyed out for viewers.
 */
export class WebSpeech implements SpeechLike {
  private voices: VoiceLike[] = [];
  /**
   * Chrome refuses to speak in a tab nobody has clicked yet ("not-allowed"). OBS's browser source
   * doesn't ask for that, but the same page opened in a browser tab does: until a click, the voices
   * count as unavailable, so viewers see read-aloud effects greyed out instead of tapping in vain.
   */
  private needsClick = false;
  private current: { u: UtteranceLike; nudge: ReturnType<typeof setInterval> | null } | null = null;

  constructor(
    private readonly d: {
      synth: SynthLike | undefined;
      Utterance: (new (text: string) => UtteranceLike) | undefined;
      /** The list of voices changed (Chromium fills it in a moment after the page loads). */
      onStatus?: () => void;
    },
  ) {
    if (!d.synth) return;
    this.voices = d.synth.getVoices();
    d.synth.addEventListener("voiceschanged", () => {
      this.voices = d.synth!.getVoices();
      d.onStatus?.();
    });
  }

  /** True when the browser wants a click on the page before it speaks. */
  get blocked(): boolean {
    return this.needsClick;
  }

  /** Someone clicked or typed on the page: the browser lets it speak now. */
  allowed(): void {
    if (!this.needsClick) return;
    this.needsClick = false;
    this.d.onStatus?.();
  }

  status(): SpeechStatus {
    const available = Boolean(this.d.synth && this.d.Utterance && this.voices.length > 0 && !this.needsClick);
    return { available, ...(available ? { voices: this.voices.slice(0, MAX_VOICES).map((v) => ({ name: v.name.slice(0, 100), lang: v.lang.slice(0, 35), ...(v.default ? { default: true } : {}) })) } : {}) };
  }

  /** The named voice; else the default voice for the language; else a voice on this machine (they don't cut out). */
  pickVoice(target: Pick<TtsTarget, "voice" | "lang">): VoiceLike | null {
    const vs = this.voices;
    if (target.voice) {
      const named = vs.find((v) => v.name === target.voice) ?? vs.find((v) => v.name.toLowerCase() === target.voice!.toLowerCase());
      if (named) return named;
    }
    const lang = target.lang?.toLowerCase().replace("_", "-");
    const base = lang?.split("-")[0];
    const of = (v: VoiceLike) => v.lang.toLowerCase().replace("_", "-");
    // The exact language and region first (en-GB), then the language (any en), then anything.
    const exact = lang ? vs.filter((v) => of(v) === lang) : [];
    const sameBase = base ? vs.filter((v) => of(v).split("-")[0] === base) : [];
    const pool = exact.length ? exact : sameBase.length ? sameBase : vs;
    return pool.find((v) => v.default && v.localService) ?? pool.find((v) => v.localService) ?? pool.find((v) => v.default) ?? pool[0] ?? null;
  }

  say(text: string, target: TtsTarget, timeoutMs: number): Promise<SayResult> {
    const { synth, Utterance } = this.d;
    if (!synth || !Utterance) return Promise.resolve({ ok: false, reason: "tts_unavailable", detail: "this browser has no speech" });
    if (!this.voices.length) this.voices = synth.getVoices();
    if (!this.voices.length) return Promise.resolve({ ok: false, reason: "tts_unavailable", detail: "this browser has no voices" });

    const u = new Utterance(text);
    const voice = this.pickVoice(target);
    u.voice = voice;
    u.lang = voice?.lang ?? target.lang ?? "";
    u.rate = target.rate;
    u.pitch = target.pitch;
    u.volume = target.volume;

    // One message at a time: anything left over (a stuck queue) goes first.
    this.cancel();
    return new Promise<SayResult>((resolve) => {
      let started = false;
      let finished = false;
      let endDone!: () => void;
      const done = new Promise<void>((r) => (endDone = r));
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(poll);
        if (this.current?.u === u) {
          if (this.current.nudge) clearInterval(this.current.nudge);
          this.current = null;
        }
        endDone();
      };
      const start = () => {
        if (started || finished) return;
        started = true;
        clearTimeout(timer);
        clearInterval(poll);
        resolve({ ok: true, done });
      };
      const fail = (detail: string) => {
        if (started) return finish();
        finish();
        resolve({ ok: false, reason: "tts_failed", detail });
      };
      const timer = setTimeout(() => {
        if (started) return;
        fail("speech didn't start in time");
        synth.cancel();
      }, timeoutMs);
      // Some voices never send `start`; the browser saying it is speaking counts.
      const poll = setInterval(() => {
        if (synth.speaking && this.current?.u === u) start();
      }, 50);
      u.onstart = start;
      // Ending without an error means it was read, even if `start` never came.
      u.onend = () => {
        start();
        finish();
      };
      u.onerror = (ev) => {
        if (ev?.error === "not-allowed" && !started) {
          this.needsClick = true;
          this.d.onStatus?.();
          return fail("the browser wants a click on the page before it speaks");
        }
        fail(`speech error: ${ev?.error ?? "unknown"}`);
      };
      const nudge = voice && !voice.localService ? setInterval(() => synth.speaking && (synth.pause(), synth.resume()), NUDGE_MS) : null;
      this.current = { u, nudge };
      try {
        synth.speak(u);
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      }
    });
  }

  cancel(): void {
    if (this.current?.nudge) clearInterval(this.current.nudge);
    this.current = null;
    this.d.synth?.cancel();
  }
}

/** How long a caption-only message stays on screen: time to read it, within 4 to 20 s. */
export const captionMs = (text: string): number => Math.min(20_000, Math.max(4000, 1500 + [...text].length * 60));
