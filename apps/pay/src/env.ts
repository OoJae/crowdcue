import type { PageVisibility } from "./session.js";

/**
 * What kind of browser the page is in, for the things that decide whether a wallet can live here.
 *
 *  - In-app browsers (Instagram, TikTok, Facebook…) and Android WebViews have no passkeys with PRF
 *    and lose their storage freely. The viewer is told to open the link in their real browser.
 *  - Safari, and every browser on iPhone and iPad, deletes a site's stored data after 7 days
 *    without a visit. The wallet's channel lives in that data, so the viewer is told so.
 */
export interface Environment {
  /** The app whose built-in browser this is, if one is recognised. */
  inApp: string | null;
  android: boolean;
  ios: boolean;
  /** Safari, or any browser on iPhone/iPad (all of them are WebKit underneath). */
  webkit: boolean;
  /** Opened from the Home Screen. On iOS this has storage of its own, apart from Safari's. */
  standalone: boolean;
}

const IN_APP: Array<[RegExp, string]> = [
  [/Instagram/i, "Instagram"],
  [/FBAN|FBAV|FB_IAB|FBIOS/i, "Facebook"],
  [/musical_ly|BytedanceWebview|TikTok/i, "TikTok"],
  [/Snapchat/i, "Snapchat"],
  [/\bLine\//i, "LINE"],
  [/MicroMessenger/i, "WeChat"],
  [/LinkedInApp/i, "LinkedIn"],
  [/Twitter|TwitterAndroid/i, "X"],
  [/Discord/i, "Discord"],
];

export function detectEnvironment(ua: string, opts: { standalone?: boolean } = {}): Environment {
  const android = /Android/i.test(ua);
  const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile\//i.test(ua));
  let inApp = IN_APP.find(([re]) => re.test(ua))?.[1] ?? null;
  // An Android WebView says "; wv)" in its user agent.
  if (!inApp && android && /;\s*wv\)/i.test(ua)) inApp = "an app";
  const desktopSafari = /Safari\//i.test(ua) && /Version\//i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS|Android/i.test(ua);
  return { inApp, android, ios, webkit: ios || desktopSafari, standalone: !!opts.standalone };
}

/** A link that opens `href` in Chrome on Android, out of whatever app the page is in. */
export function chromeIntent(href: string): string {
  const u = new URL(href);
  return `intent://${u.host}${u.pathname}${u.search}${u.hash}#Intent;scheme=${u.protocol.replace(":", "")};package=com.android.chrome;end`;
}

/**
 * The page's visibility as the browser reports it. "gone": the page is being unloaded, put in the
 * back-forward cache (pagehide), or frozen (Chrome's freeze): there is no time left to wait for a tap.
 */
export function pageVisibility(doc: Document = document, win: Window = window): PageVisibility {
  const now = () => (doc.visibilityState === "hidden" ? "hidden" : "visible");
  return {
    hidden: () => doc.visibilityState === "hidden",
    onChange(fn) {
      const changed = () => fn(now());
      const gone = () => fn("gone");
      // Back from the back-forward cache: the page is as it was left, minus the hub.
      const shown = (e: PageTransitionEvent) => e.persisted && fn(now());
      doc.addEventListener("visibilitychange", changed);
      doc.addEventListener("freeze", gone);
      doc.addEventListener("resume", changed);
      win.addEventListener("pagehide", gone);
      win.addEventListener("pageshow", shown);
      return () => {
        doc.removeEventListener("visibilitychange", changed);
        doc.removeEventListener("freeze", gone);
        doc.removeEventListener("resume", changed);
        win.removeEventListener("pagehide", gone);
        win.removeEventListener("pageshow", shown);
      };
    },
  };
}

/** Asks the browser to keep this site's storage when space runs low. Resolves to whether it will. */
export async function persistStorage(): Promise<boolean | null> {
  const s = (globalThis.navigator as Navigator | undefined)?.storage;
  if (!s?.persist) return null;
  try {
    return (await s.persisted?.()) || (await s.persist());
  } catch {
    return null;
  }
}
