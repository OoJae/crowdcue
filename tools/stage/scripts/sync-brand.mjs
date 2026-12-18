/**
 * Copies the brand's fonts and marks from packages/brand into public/brand, which the stage serves
 * at /brand/ (its page allows fonts from its own origin only). Run after changing the brand:
 *   node tools/stage/scripts/sync-brand.mjs
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const brand = join(here, "../../../packages/brand");
const out = join(here, "../public/brand");
mkdirSync(out, { recursive: true });
const files = [
  ["fonts", "fraunces-latin-soft-normal.woff2"],
  ["fonts", "instrument-sans-latin-wght-normal.woff2"],
  ["fonts", "martian-mono-latin-wght-normal.woff2"],
  ["assets", "mark.svg"],
  ["assets", "favicon.svg"],
];
for (const [dir, name] of files) copyFileSync(join(brand, dir, name), join(out, name));
console.log(`copied ${files.length} files to ${out}`);
