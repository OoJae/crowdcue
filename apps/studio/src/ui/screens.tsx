/** The screens before the studio: setting up, signing in, and the ones that say what's wrong. */
import { useState } from "preact/hooks";
import type { StudioSession, StudioState } from "../session.js";

export function Notice({ s, session }: { s: StudioState; session: StudioSession }) {
  if (!s.notice) return null;
  return (
    <p class={`notice ${s.notice.kind}`} role={s.notice.kind === "bad" ? "alert" : "status"} data-notice={s.notice.kind}>
      {s.notice.text}
      <button type="button" class="link" onClick={() => session.dismiss()} aria-label="Dismiss">
        ×
      </button>
    </p>
  );
}

function Shell({ title, children }: { title: string; children: preact.ComponentChildren }) {
  return (
    <main class="gate">
      <div class="gate-card">
        <p class="brand">
          <span class="dot" aria-hidden="true" /> Crowdcue Studio
        </p>
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

/** Where the setup code is, in the streamer's words. */
const CODE_HINT = "The setup code is CROWDCUE_CONTROL_TOKEN in your node's variables (or .env), or CROWDCUE_OVERLAY_TOKEN if that isn't set. With a config file, it's goals.controlToken, or overlay.token if that isn't set.";

function CodeOnly({ s, session }: { s: StudioState; session: StudioSession }) {
  const [code, setCode] = useState("");
  return (
    <form
      class="stack"
      data-form="code"
      onSubmit={(e) => {
        e.preventDefault();
        void session.signInWithCode(code);
      }}
    >
      <label class="field">
        <span>Setup code</span>
        <input type="password" autoComplete="off" value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} data-input="code-only" />
      </label>
      <button type="submit" class="btn" disabled={!code.trim() || !!s.busy} data-action="code-sign-in">
        {s.busy === "code" ? "Signing in…" : "Sign in with the code"}
      </button>
      <p class="fine">This browser keeps you signed in for 30 days. A passkey is safer: the code then stays in your agent's config.</p>
    </form>
  );
}

/** Why there is no passkey button: an IP address, or a browser without WebAuthn. */
function NoPasskeys() {
  const ip = typeof location !== "undefined" && !/[a-z]/i.test(location.hostname.replace(/^\[|\]$/g, "").replace(/:/g, ""));
  return <p class="fine">{ip ? `Passkeys need a domain name, not an IP address: open this page as localhost${typeof location !== "undefined" && location.port ? `:${location.port}` : ""}/studio/ (or your agent's domain) to use one.` : "This browser can't make passkeys, so the setup code signs you in."}</p>;
}

export function Setup({ s, session }: { s: StudioState; session: StudioSession }) {
  const [code, setCode] = useState("");
  const [label, setLabel] = useState(guessDevice());
  const [codeOnly, setCodeOnly] = useState(!s.passkeys);
  return (
    <Shell title={s.hello?.name ? `Set up ${s.hello.name}’s studio` : "Set up your studio"}>
      <p class="lead">Approve messages and song requests, run goals and votes, and watch every tap as it lands. Your studio runs on your own agent, next to your Fiber node.</p>
      <Notice s={s} session={session} />
      {codeOnly ? (
        <CodeOnly s={s} session={session} />
      ) : (
        <form
          class="stack"
          data-form="setup"
          onSubmit={(e) => {
            e.preventDefault();
            void session.setUp(code, label);
          }}
        >
          <label class="field">
            <span>Setup code</span>
            <input type="password" autoComplete="off" value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} data-input="setup-code" />
            <small>{CODE_HINT}</small>
          </label>
          <label class="field">
            <span>This device</span>
            <input value={label} maxLength={40} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} data-input="device" />
          </label>
          <button type="submit" class="btn primary" disabled={!code.trim() || !!s.busy} data-action="setup">
            {s.busy === "setup" ? "Waiting for the passkey…" : "Make a passkey and sign in"}
          </button>
          <p class="fine">The passkey stays on your device (Touch ID, or your password manager). After this, signing in needs only the passkey, on any device it syncs to.</p>
        </form>
      )}
      {s.passkeys ? (
        <button type="button" class="link" onClick={() => setCodeOnly(!codeOnly)} data-action="toggle-code-only">
          {codeOnly ? "Use a passkey instead" : "No passkeys in this browser? Use the code only"}
        </button>
      ) : (
        <NoPasskeys />
      )}
    </Shell>
  );
}

export function SignIn({ s, session }: { s: StudioState; session: StudioSession }) {
  const [codeOnly, setCodeOnly] = useState(!s.passkeys);
  return (
    <Shell title={s.hello?.name ? `${s.hello.name}’s studio` : "Your studio"}>
      <Notice s={s} session={session} />
      {codeOnly ? (
        <CodeOnly s={s} session={session} />
      ) : (
        <div class="stack">
          <button type="button" class="btn primary" disabled={!!s.busy} onClick={() => void session.signIn()} data-action="sign-in">
            {s.busy === "signin" ? "Waiting for the passkey…" : "Sign in with your passkey"}
          </button>
          <p class="fine">A new device whose passkeys don't sync with the first one: use the setup code once, then add a passkey from the studio.</p>
        </div>
      )}
      {s.passkeys ? (
        <button type="button" class="link" onClick={() => setCodeOnly(!codeOnly)} data-action="toggle-code-only">
          {codeOnly ? "Use your passkey instead" : "Use the setup code instead"}
        </button>
      ) : (
        <NoPasskeys />
      )}
    </Shell>
  );
}

export function Unreachable({ s }: { s: StudioState }) {
  return (
    <Shell title="Can't reach your agent">
      <p class="lead">The studio is served by your cue agent, and it didn't answer: {s.liveError ?? "no reason given"}.</p>
      <button type="button" class="btn" onClick={() => location.reload()}>
        Try again
      </button>
    </Shell>
  );
}

export function DockDenied() {
  return (
    <Shell title="This dock link no longer works">
      <p class="lead">A newer dock link was made in the studio, so this one stopped working. Open the studio, copy the dock link under “OBS dock”, and paste it into OBS (Docks › Custom Browser Docks).</p>
    </Shell>
  );
}

export function Loading() {
  return (
    <main class="gate">
      <p class="muted">Loading…</p>
    </main>
  );
}

/** A name for this device, to tell passkeys apart later. */
function guessDevice(): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "This device";
}
