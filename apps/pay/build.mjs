/**
 * Builds the pay page into dist/:
 *   index.html                      never cached for long (the relay sends no-cache)
 *   status.html                     the public status page, served at /status (src/status/)
 *   proof.html                      a goal's public proof page, served at /s/<slug>/goal/<id> (src/proof/)
 *   home.html, how.html,            the site: the hub's home at /, and /how, /streamers, /brand, /privacy
 *   streamers.html, brand.html,     (site/ for the markup, src/site/ for the script and styles, @crowdcue/brand
 *   privacy.html                    for the kit)
 *   brand/                          the brand kit's marks, wordmark, favicon and social card (packages/brand/assets)
 *   llms.txt                        a plain-text guide for AI tools, served at /llms.txt (llmstxt.org)
 *   evidence/                       the load runs and drills the status page shows (evidence.mjs)
 *   assets/<name>-<HASH>.js|css     content-hashed, cached for a year
 *
 * The page's own code is one small file. fiber-js (16 MB of WebAssembly wrapped in JavaScript) is a
 * separate chunk loaded after the page is on screen. `--compress` writes .br and .gz copies, which
 * the relay sends instead when the browser accepts them.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { build } from "esbuild";
import { buildEvidence } from "./evidence.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
const compress = process.argv.includes("--compress");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "assets"), { recursive: true });

const result = await build({
  entryPoints: { pay: join(here, "src/main.tsx"), status: join(here, "src/status/main.tsx"), proof: join(here, "src/proof/main.tsx"), site: join(here, "src/site/main.ts") },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  jsxImportSource: "preact",
  minify: true,
  sourcemap: false,
  outdir: join(out, "assets"),
  entryNames: "[name]-[hash]",
  chunkNames: "[name]-[hash]",
  assetNames: "[name]-[hash]",
  metafile: true,
  loader: { ".woff2": "file" },
  // The site's stylesheet points at the brand kit's files by their served path (copied below).
  external: ["/brand/*"],
  logLevel: "warning",
  define: { "process.env.NODE_ENV": '"production"' },
});

const outputs = Object.entries(result.metafile.outputs).map(([file, meta]) => ({ file: relative(out, join(here, file)), entry: meta.entryPoint, css: meta.cssBundle ? relative(out, join(here, meta.cssBundle)) : null, bytes: meta.bytes }));
/** Writes one page: its template with its own entry script and stylesheet put in. */
function page(template, source, target) {
  const entry = outputs.find((o) => o.entry?.endsWith(source) && o.file.endsWith(".js"));
  if (!entry) throw new Error(`no entry script for ${source} in the build`);
  const html = readFileSync(join(here, template), "utf8")
    .replace("<!--STYLES-->", entry.css ? `<link rel="stylesheet" href="/${entry.css}" />` : "")
    .replace("<!--SCRIPTS-->", `<script type="module" src="/${entry.file}"></script>`);
  writeFileSync(join(out, target), html);
}
page("index.html", "src/main.tsx", "index.html");
page("status.html", "src/status/main.tsx", "status.html");
page("proof.html", "src/proof/main.tsx", "proof.html");

// The site: each page's template with the shared head, header and footer put in, its own nav item
// marked, and the display face preloaded so the headline doesn't swap fonts after first paint.
const part = (name) => readFileSync(join(here, "site", `_${name}.html`), "utf8").trimEnd();
const display = readdirSync(join(out, "assets")).find((f) => /^fraunces-latin-soft-normal-[A-Z0-9]+\.woff2$/.test(f));
const preload = display ? `<link rel="preload" href="/assets/${display}" as="font" type="font/woff2" crossorigin />` : "";
for (const name of ["home", "how", "streamers", "brand", "privacy"]) {
  const template = join("site", `${name}.html`);
  if (!existsSync(join(here, template))) continue;
  page(template, "src/site/main.ts", `${name}.html`);
  const target = join(out, `${name}.html`);
  const header = part("header").replace(`data-nav="${name}"`, `data-nav="${name}" aria-current="page"`);
  writeFileSync(target, readFileSync(target, "utf8").replace("<!--HEAD-->", part("head").replace("<!--PRELOAD-->", preload)).replace("<!--HEADER-->", header).replace("<!--FOOTER-->", part("footer")));
}
cpSync(join(here, "../../packages/brand/assets"), join(out, "brand"), { recursive: true });
// A plain-text guide for AI tools a judge might use, served at /llms.txt. pnpm verify checks its numbers.
writeFileSync(join(out, "llms.txt"), readFileSync(join(here, "llms.txt")));
const evidence = buildEvidence(join(here, "../../docs"), join(out, "evidence"));
console.log(evidence ? `  evidence/  ${evidence.runs.length} load runs, ${evidence.drills?.drills.length ?? 0} drills${evidence.fresh ? ", the fresh-checkout run" : ""}` : "  evidence/  none (no docs/m4 or docs/m6 here)");

if (compress) {
  const files = (dir) => (statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))) : []);
  for (const file of [...files(join(out, "assets")), ...files(join(out, "evidence")), ...files(join(out, "brand"))]) {
    if (!/\.(js|css|json|svg)$/.test(file)) continue;
    const data = readFileSync(file);
    if (data.length < 1024) continue;
    writeFileSync(`${file}.br`, brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }));
    writeFileSync(`${file}.gz`, gzipSync(data, { level: 9 }));
  }
}

const kb = (n) => `${(n / 1024).toFixed(n < 1024 * 1024 ? 1 : 0)} KB`;
for (const name of readdirSync(join(out, "assets")).sort()) console.log(`  assets/${name}  ${kb(statSync(join(out, "assets", name)).size)}`);
console.log(`pay page built to ${out}${compress ? " (with .br and .gz copies)" : ""}`);
