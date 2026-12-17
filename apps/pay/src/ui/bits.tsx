import type { ComponentChildren } from "preact";
import { useCopied } from "./hooks.js";

export function Wordmark() {
  return (
    <span class="wordmark" aria-label="Crowdcue">
      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
        <circle cx="10" cy="10" r="9" fill="none" stroke="currentColor" stroke-width="2" opacity=".35" />
        <circle cx="10" cy="10" r="4.5" fill="currentColor" />
      </svg>
      crowdcue
    </span>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span class="spinner" style={{ width: `${size}px`, height: `${size}px` }} aria-hidden="true" />;
}

export function Check() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M3 8.5l3.2 3.2L13 5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** Long keys and hashes: shown shortened, copied whole. */
export function Copyable({ value, label, children }: { value: string; label: string; children?: ComponentChildren }) {
  const [copied, copy] = useCopied();
  return (
    <button type="button" class="copyable" onClick={() => copy(value)} title={`Copy ${label}`} aria-label={`Copy ${label}`}>
      <span class="mono">{children ?? value}</span>
      <span class={`copy-flag${copied ? " on" : ""}`}>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

export function Row({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="row">
      <span class="row-label">{label}</span>
      <span class="row-value">{children}</span>
    </div>
  );
}

/** Saves text as a file from the browser. */
export function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
