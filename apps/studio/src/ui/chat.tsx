/** The chat bots: sign the bot in to each platform's chat, and see whether it is reading. */
import { useEffect, useState } from "preact/hooks";
import { wait } from "../format.js";
import { useNow } from "../hooks.js";
import type { ChatPlatformView, StudioSession, StudioState } from "../session.js";

type P = { s: StudioState; session: StudioSession };

const NAMES = { twitch: "Twitch", youtube: "YouTube", kick: "Kick" } as const;

export function ChatBots({ s, session }: P) {
  useEffect(() => {
    void session.loadChat();
  }, [session]);
  const chat = s.chat;
  return (
    <section class="panel" aria-labelledby="chat-h" data-panel="chat">
      <h2 id="chat-h">Chat bot</h2>
      <p class={`chat-status${chat?.listening ? " on" : ""}`} data-listening={chat?.listening ? "yes" : "no"}>
        <span class="dot" aria-hidden="true" /> {chat?.listening ? "Answering !cue in your chat" : "Not reading your chat"}
      </p>
      {chat ? (
        <ul class="chat-platforms">
          {chat.platforms.map((p) => (
            <Platform key={p.platform} p={p} s={s} session={session} />
          ))}
        </ul>
      ) : (
        <p class="muted">Asking your agent…</p>
      )}
      {chat && (
        <div class="chat-simulcast">
          <label class="toggle">
            <input type="checkbox" checked={!!chat.simulcast} disabled={!!s.busy} onChange={(e) => void session.setSimulcast((e.target as HTMLInputElement).checked)} data-input="chat-simulcast" />
            I stream to Twitch and other platforms at the same time
          </label>
          <p class="fine">
            {chat.simulcast ? "On stream, only names linked from Twitch show; everyone else shows as “a viewer”." : "Turn this on for a simulcast: Twitch doesn't allow other platforms' chat activity on a Twitch stream that also goes elsewhere."} You still see every name in Taps, unless stream-safe is on.
          </p>
        </div>
      )}
      <p class="fine">
        Viewers type <b>!cue</b> to get your page's link, and <b>!cue</b> with the code from their page to show their chat name on stream instead of “a viewer”. The bot posts as you, only when asked, and only in your own channel.
      </p>
    </section>
  );
}

function Platform({ p, s, session }: { p: ChatPlatformView; s: StudioState; session: StudioSession }) {
  const name = NAMES[p.platform];
  const busy = !!s.busy;
  const connect = (
    <button type="button" class="btn small" disabled={busy} onClick={() => void session.connectChat(p.platform)} data-action={`chat-connect-${p.platform}`}>
      {p.account ? "Connect again" : "Connect"}
    </button>
  );
  const disconnect = (
    <button type="button" class="link" disabled={busy} onClick={() => void session.disconnectChat(p.platform)} data-action={`chat-disconnect-${p.platform}`}>
      Disconnect
    </button>
  );
  return (
    <li class="chat-platform" data-platform={p.platform} data-state={p.state}>
      <div class="chat-head">
        <b>{name}</b>
        <span class="muted">{line(p)}</span>
      </div>
      {p.state === "authorizing" && p.device && <DeviceCode device={p.device} name={name} safe={s.streamSafe} />}
      {p.state === "authorizing" && p.authorize && <AuthorizeLink authorize={p.authorize} name={name} safe={s.streamSafe} />}
      {p.problem && (
        <p class="chat-problem" role="status">
          {p.problem}
        </p>
      )}
      {p.state !== "unavailable" && p.state !== "authorizing" && <div class="row">{p.account ? (p.state === "error" ? [connect, disconnect] : disconnect) : connect}</div>}
    </li>
  );
}

function line(p: ChatPlatformView): string {
  const as = p.account ? ` as ${p.account}` : "";
  switch (p.state) {
    case "unavailable":
      return p.platform === "kick" ? "Not offered by this stream's relay" : "Not offered on this node";
    case "off":
      return "Not connected";
    case "authorizing":
      return "Signing in…";
    case "connecting":
      return `Connecting${as}…`;
    case "listening":
      return `Reading chat${as}`;
    case "waiting":
      return `Connected${as}: reads chat once you're live there`;
    case "quota":
      return `Connected${as}: paused for today`;
    case "error":
      return `Stopped${as}`;
  }
}

/**
 * The code to type on the platform's page. Hidden while stream-safe is on: whoever types it first
 * connects the bot to their own account, so it must not show on stream.
 */
function DeviceCode({ device, name, safe }: { device: NonNullable<ChatPlatformView["device"]>; name: string; safe: boolean }) {
  const now = useNow(1000);
  const [shown, setShown] = useState(false);
  const hidden = safe && !shown;
  const where = device.verificationUri.replace(/^https?:\/\//, "").replace(/\?.*$/, "");
  return (
    <div class="chat-device" data-device="yes">
      <p>
        On {name}'s page{" "}
        <a href={device.verificationUri} target="_blank" rel="noopener noreferrer">
          {where}
        </a>
        , signed in as you, enter:
      </p>
      <p class="chat-code mono" data-code={hidden ? "hidden" : device.userCode}>
        {hidden ? "••••••••" : device.userCode}
      </p>
      {hidden && (
        <button type="button" class="link" onClick={() => setShown(true)} data-action="chat-show-code">
          Show the code (stream-safe is on: make sure this page is off stream)
        </button>
      )}
      <p class="fine">Good for {wait(Math.max(0, device.expiresAt - now))}. This panel updates once you've entered it.</p>
    </div>
  );
}

/**
 * The link to the platform's page where the streamer allows Crowdcue (Kick). Hidden while
 * stream-safe is on, for the same reason as a code: whoever opens it first and signs in connects
 * the bot to their own account.
 */
function AuthorizeLink({ authorize, name, safe }: { authorize: NonNullable<ChatPlatformView["authorize"]>; name: string; safe: boolean }) {
  const now = useNow(1000);
  const [shown, setShown] = useState(false);
  const hidden = safe && !shown;
  return (
    <div class="chat-device" data-authorize={hidden ? "hidden" : "shown"}>
      <p>Open {name}'s page, signed in as you, and allow Crowdcue to read and answer your chat.</p>
      {hidden ? (
        <button type="button" class="link" onClick={() => setShown(true)} data-action="chat-show-link">
          Show the link (stream-safe is on: make sure this page is off stream)
        </button>
      ) : (
        <p>
          <a class="btn small" href={authorize.url} target="_blank" rel="noopener noreferrer" data-action="chat-open-authorize">
            Open {name}
          </a>
        </p>
      )}
      <p class="fine">Good for {wait(Math.max(0, authorize.expiresAt - now))}. This panel updates once you've allowed it.</p>
    </div>
  );
}
