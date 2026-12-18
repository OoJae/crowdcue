/**
 * Renders the brand's bitmaps from their sources: assets/og.png (the social card, from og.html)
 * and assets/apple-touch-icon.png (180 x 180, from assets/favicon.svg). Uses the repo's Playwright
 * (tools/e2e). Run: node packages/brand/scripts/render.mjs
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../tools/e2e/package.json"));
const { chromium } = require("playwright");
const assets = join(here, "../assets");

const browser = await chromium.launch();
try {
  const og = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await og.goto(pathToFileURL(join(here, "og.html")).href);
  await og.evaluate(() => document.fonts.ready);
  await og.screenshot({ path: join(assets, "og.png") });
  const icon = await browser.newPage({ viewport: { width: 180, height: 180 }, deviceScaleFactor: 1 });
  // Load from a file: page, so the icon's file: URL is allowed to load.
  await icon.goto(pathToFileURL(join(here, "og.html")).href);
  await icon.evaluate(async () => {
    document.head.innerHTML = "";
    document.body.style.cssText = "margin:0;width:180px;height:180px;background:#0b0a10";
    document.body.innerHTML = '<img src="../assets/favicon.svg" width="180" height="180" style="display:block">';
    await document.querySelector("img").decode();
  });
  await icon.screenshot({ path: join(assets, "apple-touch-icon.png") });
  console.log("rendered assets/og.png and assets/apple-touch-icon.png");
} finally {
  await browser.close();
}
