import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileInside, serveMedia } from "../src/static.js";

const dir = mkdtempSync(join(tmpdir(), "crowdcue-music-"));
const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
mkdirSync(join(dir, "sub"));
writeFileSync(join(dir, "sub", "song.ogg"), bytes);
writeFileSync(join(tmpdir(), "crowdcue-outside.mp3"), "not yours");

let base = "";
const server = createServer((req, res) => serveMedia(fileInside(dir, "sub/song.ogg")!, req, res));
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

describe("serving a song's file", () => {
  it("finds files inside the music folder only", () => {
    expect(fileInside(dir, "sub/song.ogg")).toBe(join(dir, "sub", "song.ogg"));
    expect(fileInside(dir, "sub")).toBeNull(); // a folder
    expect(fileInside(dir, "missing.mp3")).toBeNull();
    expect(fileInside(dir, "../crowdcue-outside.mp3")).toBeNull();
    expect(fileInside(dir, "sub/../../crowdcue-outside.mp3")).toBeNull();
  });

  it("sends the whole file with its type, or the part asked for", async () => {
    const all = await fetch(base);
    expect(all.status).toBe(200);
    expect(all.headers.get("content-type")).toBe("audio/ogg");
    expect(all.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await all.arrayBuffer())).toEqual(bytes);

    const part = await fetch(base, { headers: { range: "bytes=100-199" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(100, 200));

    const rest = await fetch(base, { headers: { range: "bytes=900-" } });
    expect(rest.headers.get("content-range")).toBe("bytes 900-999/1000");
    expect((await rest.arrayBuffer()).byteLength).toBe(100);

    const last = await fetch(base, { headers: { range: "bytes=-10" } });
    expect(Buffer.from(await last.arrayBuffer())).toEqual(bytes.subarray(990));

    const beyond = await fetch(base, { headers: { range: "bytes=5000-" } });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe("bytes */1000");
  });
});
