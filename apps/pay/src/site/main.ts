/**
 * The site's script, shared by every page: smooth scroll, reveals below the fold, split headlines,
 * and the ring a button flashes when it's pressed. The home page adds its status data and, where
 * the device can, the 3D stage (a separate chunk, loaded after first paint).
 *
 * Reduced motion: no smooth scroll, no reveals, no 3D. The page is complete without any of it.
 */
import Lenis from "lenis";
import "./site.css";

export type FrameFn = (time: number) => void;

const root = document.documentElement;
root.classList.add("js");
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

// One animation loop for the page: smooth scroll first, then anyone who asked for a frame.
const frames = new Set<FrameFn>();
const lenis = reduced ? null : new Lenis({ lerp: 0.1, anchors: { offset: -72 }, autoRaf: false });
const loop = (t: number) => {
  lenis?.raf(t);
  for (const f of frames) f(t);
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

// A pressed button flashes a ring, like a cue light going to GO.
document.addEventListener("click", (e) => {
  const b = (e.target as Element | null)?.closest?.(".btn");
  if (!b) return;
  b.classList.remove("is-cued");
  void (b as HTMLElement).offsetWidth;
  b.classList.add("is-cued");
  setTimeout(() => b.classList.remove("is-cued"), 650);
});

// The menu on small screens.
const header = document.querySelector<HTMLElement>(".site-header");
const toggle = header?.querySelector<HTMLButtonElement>(".nav-toggle");
const setMenu = (open: boolean) => {
  header?.classList.toggle("nav-open", open);
  toggle?.setAttribute("aria-expanded", String(open));
};
toggle?.addEventListener("click", () => setMenu(!header?.classList.contains("nav-open")));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && header?.classList.contains("nav-open")) {
    setMenu(false);
    toggle?.focus();
  }
});
header?.querySelectorAll(".site-nav a").forEach((a) => a.addEventListener("click", () => setMenu(false)));

/** Splits a headline into lines that rise one after another; the original markup comes back afterwards. */
function splitLines(el: HTMLElement): void {
  const html = el.innerHTML;
  const words = el.textContent?.trim().split(/\s+/) ?? [];
  if (!words.length) return;
  el.innerHTML = words.map((w) => `<span class="w">${w.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>`).join(" ");
  const lines: string[][] = [];
  let top = Number.NaN;
  for (const span of Array.from(el.querySelectorAll<HTMLElement>(".w"))) {
    if (span.offsetTop !== top) {
      lines.push([]);
      top = span.offsetTop;
    }
    lines[lines.length - 1]!.push(span.textContent ?? "");
  }
  el.innerHTML = lines.map((l, i) => `<span class="split-line"><span style="transition-delay:${i * 0.08}s">${l.join(" ")}</span></span>`).join("");
  el.addEventListener(
    "transitionend",
    () => {
      setTimeout(() => (el.innerHTML = html), 400 + lines.length * 80);
    },
    { once: true },
  );
}

if (!reduced) {
  const below = (el: Element) => el.getBoundingClientRect().top > innerHeight * 0.9;
  const io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        en.target.classList.add("is-in");
        io.unobserve(en.target);
      }
    },
    { rootMargin: "0px 0px -15% 0px" },
  );
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-reveal]"))) {
    if (below(el)) el.classList.add("reveal");
    io.observe(el);
  }
  const doSplit = () => {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-split]"))) {
      if (!below(el)) continue;
      splitLines(el);
      io.observe(el);
    }
  };
  // Lines are measured in the real font, so wait for it (but not for long).
  Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1200))]).then(doSplit);
}

const page = document.body.dataset.page;
if (page === "home") {
  void import("./home.js").then((m) => m.home({ lenis, frames, reduced }));
} else if (page === "brand") {
  void import("./brand.js").then((m) => m.brand());
}
