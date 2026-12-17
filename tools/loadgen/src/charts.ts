/**
 * Small, dependency-free SVG charts for the load results: line charts and a segmented bar.
 *
 * Specs follow the house rules: 2px lines, end dots with a surface ring, hairline gridlines, a
 * dashed reference line in the secondary ink that ends in its name and number, a legend for two
 * or more series plus direct end labels, text in text inks only, and its own dark-mode steps
 * (prefers-color-scheme). Every point carries a <title>, so hovering an SVG opened in a browser
 * shows its value. The raw numbers are in the JSON next to each chart.
 */

const W = 720;
const PAD = { bottom: 52, left: 64 };
/** Rough widths of a character, for laying out text without a browser: 13px and 12px system-ui. */
const CH13 = 6.9;
const CH12 = 6.6;

/** Categorical slots (light, dark), in their validated order. */
const SLOTS: Array<[string, string]> = [
  ["#257de0", "#338ced"],
  ["#f47230", "#e76624"],
  ["#00b894", "#00a888"],
  ["#f2a600", "#d28e05"],
  ["#ee7fac", "#e24d8b"],
  ["#008a17", "#0aac23"],
];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: Math.abs(x) < 10 && x % 1 !== 0 ? 1 : 0 });

/** Breaks a subtitle into lines that fit `width`: at its " · " joints first, then between words. */
export function wrap(text: string, width: number, ch = CH13): string[] {
  const max = Math.floor(width / ch);
  const lines: string[] = [];
  let cur = "";
  for (const part of text.split(" · ")) {
    const next = cur ? `${cur} · ${part}` : part;
    if (next.length <= max) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    cur = "";
    for (const word of part.split(" ")) {
      const w = cur ? `${cur} ${word}` : word;
      if (w.length <= max || !cur) cur = w;
      else {
        lines.push(cur);
        cur = word;
      }
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Title, wrapped subtitle and (for two or more series) a wrapped legend row; returns where the plot may start. */
function header(out: string[], title: string, subtitle: string, legend: Array<{ name: string; slot: number }>, swatch: "line" | "square"): number {
  out.push(`<text class="t" x="${PAD.left}" y="26">${esc(title)}</text>`);
  let ly = 26;
  for (const line of wrap(subtitle, W - PAD.left - 24)) {
    ly += 19;
    out.push(`<text class="st" x="${PAD.left}" y="${ly}">${esc(line)}</text>`);
  }
  if (legend.length) {
    ly += 24;
    let lx = PAD.left;
    for (const it of legend) {
      const w = 34 + it.name.length * CH13;
      if (lx + w > W - 16 && lx > PAD.left) {
        lx = PAD.left;
        ly += 20;
      }
      out.push(
        swatch === "line"
          ? `<line x1="${lx}" x2="${lx + 16}" y1="${ly - 4}" y2="${ly - 4}" style="stroke:var(--s${it.slot})" class="ln"/>`
          : `<rect x="${lx}" y="${ly - 10}" width="12" height="12" rx="3" style="fill:var(--s${it.slot})"/>`,
      );
      out.push(`<text class="st" x="${lx + (swatch === "line" ? 22 : 18)}" y="${ly}">${esc(it.name)}</text>`);
      lx += w;
    }
  }
  return ly + 22;
}

function style(slots: number): string {
  const vars = (i: number) => SLOTS.slice(0, slots).map(([l, d], k) => `--s${k + 1}:${i === 0 ? l : d};`).join("");
  return `<style>
.c{--surface:#ffffff;--ink:#191919;--ink2:#666666;--grid:#e7e7e7;--axis:#c2c2c2;${vars(0)}font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
@media (prefers-color-scheme: dark){.c{--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;${vars(1)}}}
.bg{fill:var(--surface)}.t{fill:var(--ink);font-size:16px;font-weight:600}.st{fill:var(--ink2);font-size:13px}
.tick{fill:var(--ink2);font-size:12px;font-variant-numeric:tabular-nums}.lab{fill:var(--ink);font-size:12px}
.grid{stroke:var(--grid);stroke-width:1}.axis{stroke:var(--axis);stroke-width:1}
.ref{stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:6 4}.reft{fill:var(--ink2);font-size:12px;paint-order:stroke;stroke:var(--surface);stroke-width:4px;stroke-linejoin:round}
.ln{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.dot{stroke:var(--surface);stroke-width:2}
.hit{fill:transparent}.hit:hover{fill:var(--ink2);fill-opacity:.15}
</style>`;
}

/** Round tick steps (1, 2, 2.5, 5 × 10^n) covering [0, max]. */
export function ticks(max: number, count = 5): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 1e-9; v += step) out.push(Math.round(v * 1e6) / 1e6);
  if (out.at(-1)! < max) out.push(Math.round((out.at(-1)! + step) * 1e6) / 1e6);
  return out;
}

export interface Series {
  name: string;
  points: Array<[number, number]>;
}

export interface LineChart {
  title: string;
  subtitle: string;
  xLabel: string;
  yLabel: string;
  series: Series[];
  /** Upper ends of the axes; default: a round number above the data. */
  xMax?: number;
  yMax?: number;
  /** A horizontal or vertical reference line: its name and value. */
  refs?: Array<{ axis: "x" | "y"; value: number; label: string }>;
  /** How a value reads in a hover title. */
  xUnit?: string;
  yUnit?: string;
  /** Draw markers on every point (sparse series, like a ramp's steps). */
  markers?: boolean;
  height?: number;
}

export function lineChart(c: LineChart): string {
  const head: string[] = [];
  const top = header(head, c.title, c.subtitle, c.series.length > 1 ? c.series.map((s, i) => ({ name: s.name, slot: i + 1 })) : [], "line");
  const PAD_TOP = Math.max(64, top);
  // Room on the right for the end labels, and no more.
  const right = Math.min(230, Math.max(28, ...c.series.map((s) => 18 + s.name.length * CH12)));
  const ih = c.height ?? 264;
  const H = PAD_TOP + ih + PAD.bottom;
  const iw = W - PAD.left - right;
  const allX = c.series.flatMap((s) => s.points.map((p) => p[0]));
  const allY = c.series.flatMap((s) => s.points.map((p) => p[1]));
  const xt = ticks(c.xMax ?? Math.max(1, ...allX, ...(c.refs ?? []).filter((r) => r.axis === "x").map((r) => r.value)));
  const yt = ticks(c.yMax ?? Math.max(1, ...allY, ...(c.refs ?? []).filter((r) => r.axis === "y").map((r) => r.value)));
  const xMax = xt.at(-1)!;
  const yMax = yt.at(-1)!;
  const x = (v: number) => PAD.left + (Math.min(v, xMax) / xMax) * iw;
  const y = (v: number) => PAD_TOP + ih - (Math.min(v, yMax) / yMax) * ih;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" class="c" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`${c.title}. ${c.subtitle}`)}">`, style(c.series.length));
  out.push(`<rect class="bg" width="${W}" height="${H}" rx="8"/>`, ...head);
  for (const v of yt) out.push(`<line class="${v === 0 ? "axis" : "grid"}" x1="${PAD.left}" x2="${PAD.left + iw}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${PAD.left - 8}" y="${y(v) + 4}" text-anchor="end">${fmt(v)}</text>`);
  for (const v of xt) out.push(`<text class="tick" x="${x(v)}" y="${PAD_TOP + ih + 18}" text-anchor="middle">${fmt(v)}</text>`);
  out.push(`<text class="tick" x="${PAD.left + iw / 2}" y="${H - 10}" text-anchor="middle">${esc(c.xLabel)}</text>`);
  out.push(`<text class="tick" transform="translate(16 ${PAD_TOP + ih / 2}) rotate(-90)" text-anchor="middle">${esc(c.yLabel)}</text>`);
  // Reference lines: over the grid, under the data.
  const placed: Array<{ x0: number; x1: number; y: number }> = [];
  // Their names go on top of the data, with a halo, so a line or dot never hides them.
  const refLabels: string[] = [];
  for (const r of c.refs ?? []) {
    // A horizontal line's name sits just above it, at the plot's right end.
    if (r.axis === "y") {
      out.push(`<line class="ref" x1="${PAD.left}" x2="${PAD.left + iw}" y1="${y(r.value)}" y2="${y(r.value)}"/>`);
      refLabels.push(`<text class="reft" x="${PAD.left + iw - 4}" y="${y(r.value) - 6}" text-anchor="end">${esc(r.label)}</text>`);
    }
    else {
      // A vertical line's name sits at its top, right of it; one that would run into another's drops a line.
      const x0 = x(r.value) + 4;
      const x1 = x0 + r.label.length * CH12;
      let ly = PAD_TOP + 12;
      while (placed.some((p) => p.y === ly && x0 < p.x1 + 6 && p.x0 < x1 + 6)) ly += 16;
      placed.push({ x0, x1, y: ly });
      out.push(`<line class="ref" x1="${x(r.value)}" x2="${x(r.value)}" y1="${PAD_TOP}" y2="${PAD_TOP + ih}"/>`);
      refLabels.push(`<text class="reft" x="${x0}" y="${ly}">${esc(r.label)}</text>`);
    }
  }
  const ends: Array<{ y: number; name: string; i: number }> = [];
  c.series.forEach((s, i) => {
    if (!s.points.length) return;
    const d = s.points.map((p, k) => `${k ? "L" : "M"}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join("");
    out.push(`<path class="ln" style="stroke:var(--s${i + 1})" d="${d}"><title>${esc(s.name)}</title></path>`);
    const pts = c.markers ? s.points : [s.points.at(-1)!];
    for (const p of pts) out.push(`<circle class="dot" style="fill:var(--s${i + 1})" cx="${x(p[0]).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="4"/>`);
    // Hover targets bigger than the marks, each with its value.
    const step = Math.max(1, Math.floor(s.points.length / 120));
    for (let k = 0; k < s.points.length; k += step) {
      const p = s.points[k]!;
      out.push(`<circle class="hit" cx="${x(p[0]).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="9"><title>${esc(`${s.name}: ${fmt(p[1])}${c.yUnit ?? ""} at ${fmt(p[0])}${c.xUnit ?? ""}`)}</title></circle>`);
    }
    const last = s.points.at(-1)!;
    ends.push({ y: y(last[1]), name: s.name, i });
  });
  out.push(...refLabels);
  // Direct end labels, unless two would collide (then the legend carries identity).
  ends.sort((a, b) => a.y - b.y);
  const apart = ends.every((e, k) => k === 0 || e.y - ends[k - 1]!.y >= 16);
  if (apart) for (const e of ends) out.push(`<text class="lab" x="${PAD.left + iw + 10}" y="${e.y + 4}">${esc(e.name)}</text>`);
  out.push("</svg>");
  return out.join("\n");
}

export interface SegmentedBar {
  title: string;
  subtitle: string;
  parts: Array<{ name: string; value: number }>;
  unit: string;
  /** A sentence under the bar. */
  note?: string;
}

/** One whole split into parts: a tall segmented bar with its legend. */
export function segmentedBar(c: SegmentedBar): string {
  const iw = W - 2 * PAD.left;
  const total = c.parts.reduce((a, p) => a + Math.max(0, p.value), 0) || 1;
  const head: string[] = [];
  const by = header(head, c.title, c.subtitle, [], "square") - 6;
  const body: string[] = [];
  let bx = PAD.left;
  const gap = 2;
  const legend: Array<{ name: string; slot: number }> = [];
  c.parts.forEach((p, i) => {
    const w = (Math.max(0, p.value) / total) * iw;
    // A part that took no time has no block, but keeps its place (and slot) in the legend.
    if (w <= 0) {
      legend.push({ name: `${p.name} (${fmt(p.value)} ${c.unit})`, slot: i + 1 });
      return;
    }
    const bw = Math.max(1, w - gap);
    const label = `${fmt(p.value)} ${c.unit}`;
    const fits = bw > label.length * 7 + 12;
    // White on every slot but yellow (slot 4), which takes near-black.
    const ink = i === 3 ? "#0b0b0b" : "#ffffff";
    body.push(`<rect x="${bx.toFixed(1)}" y="${by}" width="${bw.toFixed(1)}" height="28" rx="4" style="fill:var(--s${i + 1})"><title>${esc(`${p.name}: ${label} (${Math.round((p.value / total) * 100)}%)`)}</title></rect>`);
    if (fits) body.push(`<text x="${(bx + 6).toFixed(1)}" y="${by + 18}" style="fill:${ink};font-size:12px;font-weight:600">${esc(label)}</text>`);
    legend.push({ name: `${p.name}${fits ? "" : ` (${label})`}`, slot: i + 1 });
    bx += w;
  });
  // The legend, in block order, wrapped.
  let lx = PAD.left;
  let ly = by + 56;
  for (const it of legend) {
    const w = 34 + it.name.length * CH13;
    if (lx + w > W - PAD.left && lx > PAD.left) {
      lx = PAD.left;
      ly += 22;
    }
    body.push(`<rect x="${lx}" y="${ly - 10}" width="12" height="12" rx="3" style="fill:var(--s${it.slot})"/><text class="st" x="${lx + 18}" y="${ly}">${esc(it.name)}</text>`);
    lx += w;
  }
  let H = ly + 20;
  if (c.note) {
    for (const line of wrap(c.note, iw, CH12)) {
      H += 4;
      body.push(`<text class="tick" x="${PAD.left}" y="${H + 12}">${esc(line)}</text>`);
      H += 14;
    }
    H += 14;
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" class="c" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`${c.title}. ${c.parts.map((p) => `${p.name} ${fmt(p.value)} ${c.unit}`).join(", ")}`)}">`,
    style(c.parts.length),
    `<rect class="bg" width="${W}" height="${H}" rx="8"/>`,
    ...head,
    ...body,
    "</svg>",
  ].join("\n");
}

export interface StackedBars {
  title: string;
  subtitle: string;
  /** The parts every row splits into, in order: each keeps its slot in every row. */
  parts: string[];
  /** One bar a row: its name and a value for each part. */
  rows: Array<{ name: string; values: number[] }>;
  unit: string;
  xLabel: string;
  note?: string;
}

/** Several wholes split into the same parts, on one scale: a segmented bar a row, a legend above, an axis below. */
export function stackedBars(c: StackedBars): string {
  const head: string[] = [];
  const top = header(head, c.title, c.subtitle, c.parts.map((name, i) => ({ name, slot: i + 1 })), "square");
  const left = Math.max(PAD.left, 24 + Math.max(...c.rows.map((r) => r.name.length)) * CH12);
  const iw = W - left - 24;
  const xt = ticks(Math.max(1, ...c.rows.map((r) => r.values.reduce((a, v) => a + Math.max(0, v), 0))));
  const xMax = xt.at(-1)!;
  const x = (v: number) => left + (v / xMax) * iw;
  const rowH = 28;
  const rowGap = 16;
  const plotTop = top + 6;
  const plotH = c.rows.length * (rowH + rowGap) - rowGap;
  const body: string[] = [];
  // Hairline gridlines under the bars, the zero line a little stronger.
  for (const v of xt) body.push(`<line class="${v === 0 ? "axis" : "grid"}" x1="${x(v)}" x2="${x(v)}" y1="${plotTop - 6}" y2="${plotTop + plotH + 6}"/><text class="tick" x="${x(v)}" y="${plotTop + plotH + 24}" text-anchor="middle">${fmt(v)}</text>`);
  body.push(`<text class="tick" x="${left + iw / 2}" y="${plotTop + plotH + 46}" text-anchor="middle">${esc(c.xLabel)}</text>`);
  c.rows.forEach((r, k) => {
    const y = plotTop + k * (rowH + rowGap);
    body.push(`<text class="lab" x="${left - 10}" y="${y + 18}" text-anchor="end">${esc(r.name)}</text>`);
    let acc = 0;
    r.values.forEach((v, i) => {
      if (v <= 0) return;
      const bx = x(acc);
      const bw = Math.max(1, x(acc + v) - bx - 2);
      const label = `${fmt(v)}`;
      // White on every slot but yellow (slot 4), which takes near-black.
      const ink = i === 3 ? "#0b0b0b" : "#ffffff";
      body.push(`<rect x="${bx.toFixed(1)}" y="${y}" width="${bw.toFixed(1)}" height="${rowH}" rx="4" style="fill:var(--s${i + 1})"><title>${esc(`${r.name}, ${c.parts[i]}: ${fmt(v)} ${c.unit}`)}</title></rect>`);
      if (bw > label.length * 7 + 10) body.push(`<text x="${(bx + 5).toFixed(1)}" y="${y + 18}" style="fill:${ink};font-size:12px;font-weight:600;pointer-events:none">${esc(label)}</text>`);
      acc += v;
    });
  });
  let H = plotTop + plotH + 62;
  if (c.note) {
    for (const line of wrap(c.note, W - 2 * PAD.left, CH12)) {
      body.push(`<text class="tick" x="${PAD.left}" y="${H + 4}">${esc(line)}</text>`);
      H += 18;
    }
    H += 8;
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" class="c" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`${c.title}. ${c.rows.map((r) => `${r.name}: ${r.values.map((v, i) => `${c.parts[i]} ${fmt(v)} ${c.unit}`).join(", ")}`).join("; ")}`)}">`,
    style(c.parts.length),
    `<rect class="bg" width="${W}" height="${H}" rx="8"/>`,
    ...head,
    ...body,
    "</svg>",
  ].join("\n");
}

/** A CDF: for each latency, the share of taps (in %) at or below it. Thinned to at most `max` points. */
export function cdf(values: number[], max = 200): Array<[number, number]> {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return [];
  const step = Math.max(1, Math.floor(s.length / max));
  const pts: Array<[number, number]> = [[0, 0]];
  for (let i = 0; i < s.length; i += step) pts.push([s[i]!, ((i + 1) / s.length) * 100]);
  pts.push([s.at(-1)!, 100]);
  return pts;
}
