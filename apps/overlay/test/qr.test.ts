import jsQRImport from "jsqr";
import { describe, expect, it } from "vitest";
import { qrCode, shortLink } from "../src/qr.js";

// A CommonJS package: TypeScript sees the module object, the test runner hands over the function.
type Scan = typeof jsQRImport.default;
const jsQR: Scan = typeof jsQRImport === "function" ? (jsQRImport as unknown as Scan) : jsQRImport.default;

/** Draws the code the way the overlay does (dark path on white, quiet zone) and reads it back like a phone camera would. */
function scan(text: string, px = 4, quiet = 2): string | null {
  const code = qrCode(text);
  const side = (code.size + quiet * 2) * px;
  const rgba = new Uint8ClampedArray(side * side * 4).fill(255);
  // Fill from the SVG path itself, so the test covers what the page draws.
  const runs = [...code.path(quiet).matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)].map((m) => m.slice(1).map(Number) as [number, number, number]);
  for (const [x, y, w] of runs)
    for (let dy = 0; dy < px; dy++)
      for (let dx = 0; dx < w * px; dx++) {
        const i = ((y * px + dy) * side + x * px + dx) * 4;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 17;
      }
  return jsQR(rgba, side, side)?.data ?? null;
}

describe("the overlay's QR code", () => {
  it("reads back as the pay link", () => {
    for (const url of ["https://pay.crowdcue.app/s/demo", "http://localhost:8787/s/a-much-longer-streamer-name?ref=overlay", "https://relay-production-1a2b.up.railway.app/s/x"]) {
      expect(scan(url)).toBe(url);
    }
  });

  it("stays small enough to scan off a stream for a normal pay link", () => {
    // Version 3 (29 modules) at level M holds 42 bytes: a typical link stays coarse.
    expect(qrCode("https://pay.crowdcue.app/s/demo").size).toBeLessThanOrEqual(29);
  });

  it("covers exactly the dark modules", () => {
    const code = qrCode("https://pay.example/s/demo");
    let dark = 0;
    for (let r = 0; r < code.size; r++) for (let c = 0; c < code.size; c++) if (code.isDark(r, c)) dark++;
    const painted = [...code.path(0).matchAll(/h(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
    expect(painted).toBe(dark);
  });

  it("prints the link without its scheme", () => {
    expect(shortLink("https://pay.crowdcue.app/s/demo")).toBe("pay.crowdcue.app/s/demo");
    expect(shortLink("http://localhost:8787/s/demo/")).toBe("localhost:8787/s/demo");
    expect(shortLink("https://pay.example/")).toBe("pay.example");
    expect(shortLink("not a url")).toBe("not a url");
  });
});
