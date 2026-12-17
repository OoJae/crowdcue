/**
 * Songs for the demo and the tests, made here: short melodies of sine tones, written as WAV files.
 * Nobody else owns them, so playing them on a stream is fine anywhere.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RATE = 16_000;

interface Tune {
  id: string;
  title: string;
  /** Semitones above A3, one per beat; null is a rest. */
  notes: Array<number | null>;
  beatMs: number;
}

const TUNES: Tune[] = [
  { id: "sunrise", title: "Sunrise", notes: [3, 7, 10, 15, 10, 7, 12, 15], beatMs: 300 },
  { id: "night-drive", title: "Night drive", notes: [0, 3, 7, 3, 5, 8, 12, 8, 3, 7, 10, null, 0, 7, 12, null], beatMs: 250 },
  { id: "tiny-loop", title: "Tiny loop", notes: [12, 7, 9, 4, 5, 0, 5, 7], beatMs: 220 },
];

export const MUSIC_ARTIST = "Crowdcue test tones";

/** The songs as an effect's `request.tracks` lists them: each with its file in the music folder. */
export const DEMO_TRACKS = TUNES.map((t) => ({ id: t.id, title: t.title, artist: MUSIC_ARTIST, durationMs: t.notes.length * t.beatMs, file: `${t.id}.wav` }));

/** Writes the songs into `dir` (the agent's `music.dir`), unless they are there already. */
export function writeDemoTracks(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const t of TUNES) {
    const file = join(dir, `${t.id}.wav`);
    if (!existsSync(file)) writeFileSync(file, wav(t));
  }
}

/** 16-bit mono PCM: each note with a soft fifth above it, a quick attack and a decay, so it sounds like a little keyboard. */
function wav(t: Tune): Buffer {
  const perBeat = Math.round((RATE * t.beatMs) / 1000);
  const samples = new Int16Array(perBeat * t.notes.length);
  t.notes.forEach((note, i) => {
    if (note === null) return;
    const f = 220 * 2 ** (note / 12);
    for (let n = 0; n < perBeat; n++) {
      const s = n / RATE;
      const env = Math.min(1, n / (RATE * 0.01)) * Math.exp((-3 * n) / perBeat);
      const v = Math.sin(2 * Math.PI * f * s) * 0.7 + Math.sin(2 * Math.PI * f * 1.5 * s) * 0.2;
      samples[i * perBeat + n] = Math.round(v * env * 0.5 * 32767);
    }
  });
  const data = Buffer.from(samples.buffer);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVE", 8);
  head.write("fmt ", 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** How long a WAV written here plays, from its header. */
export function wavMs(bytes: ArrayBuffer): number {
  const v = new DataView(bytes);
  return (v.getUint32(40, true) / v.getUint32(28, true)) * 1000;
}
