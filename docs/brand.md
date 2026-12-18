# Crowdcue brand: "Cue light"

Backstage, a cue light tells a performer when: **standby**, then **go**. A Crowdcue payment works the same way. It is held while the effect is on its way, charged once it fires, and released if it doesn't. The brand is that light, and its colours are those states.

The kit lives in [packages/brand](../packages/brand): tokens, fonts, motion rules and the marks. The pay page, the status and proof pages, the site, the studio, the overlay and the stage all read it. The site's Brand page (`/brand` on the hub) shows it live, with downloads.

## The mark

A lamp under its hood: the hood, a bezel, and the lit lamp.

| File | Use |
|---|---|
| `assets/mark.svg` | The default mark: lime lamp, for dark grounds |
| `assets/mark-ink.svg` | For light grounds |
| `assets/mark-standby.svg`, `assets/mark-release.svg` | The lamp in a payment state, only where it shows that state |
| `assets/wordmark.svg`, `assets/lockup.svg` (and `-ink`) | "crowdcue" in Fraunces, outlined to paths; mark plus wordmark |
| `assets/favicon.svg`, `assets/apple-touch-icon.png` | App icons |
| `assets/og.png` | The social card, 1200 × 630 |

- Keep clear space of half the lamp's width around the mark.
- Don't recolour the hood or the bezel, outline the mark, or set it on a busy picture.
- The wordmark is always lower case.
- `pnpm --filter @crowdcue/brand wordmark` redraws the wordmark and lockups from the font (Python fontTools). `pnpm --filter @crowdcue/brand render` redraws `og.png` and the touch icon (Playwright, from `scripts/og.html`).

## Colour

Near-monochrome, with one accent.

| Token | Hex | Role |
|---|---|---|
| `--blackout` | #0B0A10 | Every background |
| `--house` | #14121C | Cards and surfaces |
| `--spot` | #F3F1FA | Ink, the hood and the bezel |
| `--haze` | #A39DB8 | Secondary ink (7.6:1 on Blackout) |
| `--go` | #C6FF3A | **The accent.** Fired, and the one main action on a page |
| `--standby` | #9B8CFF | Held. Payment state only |
| `--release` | #FFB648 | Not fired, not charged. Payment state only. A reassurance, not an error |
| `--fault` | #FF6B6B | Something broke |

Violet and amber never decorate. If something is violet, someone's money is held; if it's amber, it was released.

## Type

| Role | Face | Where |
|---|---|---|
| Display | Fraunces, SOFT 100, weight 780 | Headlines, names, big numbers. At most one italic word per headline, in lime |
| Body | Instrument Sans, 400 to 700 | Reading |
| Utility | Martian Mono | Labels (upper case, tracked), cue numbers, amounts, timings |

All three are open-source variable fonts (SIL OFL, licences in `packages/brand/fonts`), latin subsets, about 190 KB together, served from Crowdcue's own pages: the pay page is cross-origin isolated and loads nothing from elsewhere.

## Motion

- Entrances ease out (`--ease-out`, cubic-bezier(.16, 1, .3, 1)) over 0.6 to 1.2 s. State changes use `--ease-io`. Buttons answer in under 0.3 s.
- A pressed button sinks 2 px and flashes a ring, like a cue light going to GO.
- Only `transform` and `opacity` animate.
- Amounts never count up or spin.
- With reduced motion turned on, transitions and animations are off, and the site shows its 3D scene as stacked cards with a still poster.

## The site

The hub serves the site: `/` (home, with the 3D Cue Key scene), `/how`, `/streamers`, `/brand` and `/privacy`. The markup is in `apps/pay/site/`, the script and styles in `apps/pay/src/site/`, and `apps/pay/build.mjs` puts them together. The home page's scene is three.js, built from primitives (no model files), loaded after first paint and only where WebGL works and motion isn't reduced. Scrolling presses the key through one payment's life: held, locked at each hop, played on stream, settled, or released.
