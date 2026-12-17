import type { MusicStatus, ReleaseReason } from "@crowdcue/protocol";

export type PlayResult = { ok: true; done: Promise<void> } | { ok: false; reason: Extract<ReleaseReason, "player_unavailable" | "track_failed">; detail?: string };

/** What the overlay core needs to play a requested song. */
export interface PlayerLike {
  status(): MusicStatus;
  /**
   * Starts playing `url`. Resolves once the song is really playing (then `done` resolves when it
   * ends or is stopped), or with the reason it didn't within `timeoutMs`. Only then is the viewer charged.
   */
  play(url: string, volume: number, timeoutMs: number): Promise<PlayResult>;
  /** Stops whatever is playing. */
  stop(): void;
}

type AudioEvent = "playing" | "ended" | "error";

/** The parts of an HTMLAudioElement this uses, so tests can pass a stand-in. */
export interface AudioLike {
  src: string;
  volume: number;
  preload: string;
  readonly error: { code: number; message?: string } | null;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener(type: AudioEvent, fn: () => void): void;
  removeEventListener(type: AudioEvent, fn: () => void): void;
}

/**
 * Plays songs in an audio element in the browser source. OBS captures a browser source's sound
 * ("Control audio via OBS"), or the desktop's. The file comes from the cue agent, which serves only
 * the songs in the streamer's list.
 */
export class WebPlayer implements PlayerLike {
  /**
   * Chrome refuses to play sound in a tab nobody has clicked yet (NotAllowedError). OBS's browser
   * source doesn't ask for that. Until a click, the player counts as unavailable, so viewers see
   * song requests greyed out instead of requesting in vain.
   */
  private needsClick = false;
  private current: { stop: () => void } | null = null;

  constructor(
    private readonly d: {
      makeAudio: (() => AudioLike) | undefined;
      /** Whether it can play changed (it wants a click, or got one). */
      onStatus?: () => void;
    },
  ) {}

  /** True when the browser wants a click on the page before it plays sound. */
  get blocked(): boolean {
    return this.needsClick;
  }

  /** Someone clicked or typed on the page: the browser lets it play now. */
  allowed(): void {
    if (!this.needsClick) return;
    this.needsClick = false;
    this.d.onStatus?.();
  }

  status(): MusicStatus {
    return { available: Boolean(this.d.makeAudio) && !this.needsClick };
  }

  play(url: string, volume: number, timeoutMs: number): Promise<PlayResult> {
    if (!this.d.makeAudio) return Promise.resolve({ ok: false, reason: "player_unavailable", detail: "this browser can't play audio" });
    // One song at a time: anything still playing stops first.
    this.stop();
    const audio = this.d.makeAudio();
    audio.preload = "auto";
    audio.volume = volume;
    return new Promise<PlayResult>((resolve) => {
      let started = false;
      let finished = false;
      let endDone!: () => void;
      const done = new Promise<void>((r) => (endDone = r));
      const off = () => {
        clearTimeout(timer);
        audio.removeEventListener("playing", onPlaying);
        audio.removeEventListener("ended", onEnded);
        audio.removeEventListener("error", onError);
      };
      const finish = () => {
        if (finished) return;
        finished = true;
        off();
        if (this.current === entry) this.current = null;
        endDone();
      };
      /** Stops the sound, then: before it started, a failure; after, the end. */
      const halt = (reason: "player_unavailable" | "track_failed", detail: string) => {
        if (finished) return;
        const wasStarted = started;
        finish();
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        if (!wasStarted) resolve({ ok: false, reason, detail });
      };
      const onPlaying = () => {
        if (started || finished) return;
        started = true;
        clearTimeout(timer);
        resolve({ ok: true, done });
      };
      const onEnded = () => (started ? finish() : halt("track_failed", "the song ended before it played"));
      const onError = () => halt("track_failed", `the song couldn't be loaded${audio.error?.message ? `: ${audio.error.message}` : ""}`);
      const timer = setTimeout(() => halt("track_failed", "the song didn't start in time"), timeoutMs);
      const entry = { stop: () => halt("track_failed", "stopped") };
      this.current = entry;
      audio.addEventListener("playing", onPlaying);
      audio.addEventListener("ended", onEnded);
      audio.addEventListener("error", onError);
      audio.src = url;
      audio.play().catch((e: unknown) => {
        const name = (e as { name?: string } | null)?.name;
        if (name === "NotAllowedError") {
          this.needsClick = true;
          this.d.onStatus?.();
          return halt("player_unavailable", "the browser wants a click on the page before it plays sound");
        }
        // AbortError: stopped, or another song took its place; that path has already answered.
        if (name === "AbortError") return;
        halt("track_failed", e instanceof Error ? e.message : String(e));
      });
    });
  }

  stop(): void {
    this.current?.stop();
  }
}
