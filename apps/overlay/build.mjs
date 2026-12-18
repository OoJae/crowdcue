import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  sourcemap: true,
  outfile: join(out, "overlay.js"),
  logLevel: "warning",
});
// The stylesheet is bundled too, for the brand's tokens and fonts; the fonts sit beside it.
await build({
  entryPoints: [join(here, "overlay.css")],
  bundle: true,
  minify: true,
  outfile: join(out, "overlay.css"),
  loader: { ".woff2": "file" },
  assetNames: "[name]-[hash]",
  logLevel: "warning",
});
copyFileSync(join(here, "index.html"), join(out, "index.html"));
console.log(`overlay built to ${out}`);
