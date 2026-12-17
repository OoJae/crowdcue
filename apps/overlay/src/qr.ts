import qrcode from "qrcode-generator";

export interface QrCode {
  /** Modules per side, without the quiet zone. */
  size: number;
  isDark(row: number, col: number): boolean;
  /** An SVG path of the dark modules, one unit per module, offset by `margin` modules of quiet zone. */
  path(margin: number): string;
}

/**
 * A QR code for `text` at error-correction level M: it survives stream compression and a viewer's
 * phone camera at an angle, and a pay-page link still fits in a small version.
 */
export function qrCode(text: string): QrCode {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const size = qr.getModuleCount();
  return {
    size,
    isDark: (r, c) => qr.isDark(r, c),
    path(margin) {
      // One subpath per horizontal run of dark modules keeps the path short.
      let d = "";
      for (let r = 0; r < size; r++) {
        let c = 0;
        while (c < size) {
          if (!qr.isDark(r, c)) {
            c++;
            continue;
          }
          let end = c;
          while (end < size && qr.isDark(r, end)) end++;
          d += `M${c + margin} ${r + margin}h${end - c}v1h${c - end}z`;
          c = end;
        }
      }
      return d;
    },
  };
}

/** What the overlay prints under the code: the link without its scheme or a trailing slash. */
export function shortLink(url: string): string {
  try {
    const u = new URL(url);
    const path = `${u.pathname}${u.search}`.replace(/\/$/, "");
    return `${u.host}${path}`;
  } catch {
    return url;
  }
}
