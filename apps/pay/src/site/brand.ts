/**
 * The brand page: click a swatch to copy its hex, and press the demo key to see the cue states in turn.
 */
export function brand(): void {
  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-copy]"))) {
    b.addEventListener("click", () => {
      const value = b.dataset.copy ?? "";
      const done = b.querySelector<HTMLElement>("[data-copied]");
      void navigator.clipboard
        ?.writeText(value)
        .then(() => {
          if (!done) return;
          done.textContent = "Copied";
          setTimeout(() => (done.textContent = value), 1400);
        })
        .catch(() => undefined);
    });
  }

  // The press demo: STANDBY → GO, or STANDBY → RELEASE, the two endings of every tap.
  const demo = document.querySelector<HTMLElement>("[data-press-demo]");
  if (!demo) return;
  const lamp = demo.querySelector<HTMLElement>("[data-lamp]");
  const say = demo.querySelector<HTMLElement>("[data-say]");
  let timer = 0;
  const run = (ending: "go" | "release") => {
    clearTimeout(timer);
    demo.dataset.state = "standby";
    if (say) say.textContent = "Standby · held";
    timer = window.setTimeout(() => {
      demo.dataset.state = ending;
      if (say) say.textContent = ending === "go" ? "Go · fired, now it's paid" : "Release · not fired, not charged";
    }, 1100);
  };
  demo.querySelector("[data-run=go]")?.addEventListener("click", () => run("go"));
  demo.querySelector("[data-run=release]")?.addEventListener("click", () => run("release"));
  lamp?.addEventListener("click", () => run("go"));
}
