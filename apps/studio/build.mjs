/**
 * Builds the studio into dist/. The cue agent serves it at /studio/, so the page loads its assets
 * by relative paths (assets/<name>-<HASH>.js|css, content-hashed).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "assets"), { recursive: true });

const result = await build({
  entryPoints: { studio: join(here, "src/main.tsx") },
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  jsxImportSource: "preact",
  minify: true,
  sourcemap: false,
  outdir: join(out, "assets"),
  entryNames: "[name]-[hash]",
  assetNames: "[name]-[hash]",
  metafile: true,
  loader: { ".woff2": "file" },
  logLevel: "warning",
  define: { "process.env.NODE_ENV": '"production"' },
});

const outputs = Object.entries(result.metafile.outputs).map(([file, meta]) => ({ file: relative(out, join(here, file)), entry: meta.entryPoint, bytes: meta.bytes }));
const entry = outputs.find((o) => o.entry && o.file.endsWith(".js"));
const css = outputs.find((o) => o.file.endsWith(".css"));
if (!entry) throw new Error("no entry script in the build");

const html = readFileSync(join(here, "index.html"), "utf8")
  .replace("<!--STYLES-->", css ? `<link rel="stylesheet" href="${css.file}" />` : "")
  .replace("<!--SCRIPTS-->", `<script type="module" src="${entry.file}"></script>`);
writeFileSync(join(out, "index.html"), html);
for (const o of outputs) console.log(`studio: ${o.file}  ${(o.bytes / 1024).toFixed(1)} KB`);
console.log(`studio built to ${out}`);
