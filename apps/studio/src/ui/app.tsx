/** The studio: the screen for each stage, and the live view laid out for a browser or the OBS dock. */
import { useState } from "preact/hooks";
import { useStudio } from "../hooks.js";
import type { StudioSession, StudioState } from "../session.js";
import { ChatBots } from "./chat.js";
import { EffectEditor } from "./editor.js";
import { Devices, Effects, Goals, Review, Setup as SetupChecks, StatusPill, Stream, Taps, Tiles } from "./live.js";
import { DockDenied, Loading, Notice, Setup, SignIn, Unreachable } from "./screens.js";

export function App({ session }: { session: StudioSession }) {
  const s = useStudio(session);
  if (s.stage === "loading") return <Loading />;
  if (s.stage === "unreachable") return <Unreachable s={s} />;
  if (s.stage === "dock_denied") return <DockDenied />;
  if (s.stage === "setup") return <Setup s={s} session={session} />;
  if (s.stage === "signin") return <SignIn s={s} session={session} />;
  if (!s.live) return <Loading />;
  return s.role === "dock" ? <Dock s={s} session={session} /> : <Studio s={s} session={session} />;
}

function Offline({ s }: { s: StudioState }) {
  if (!s.liveError) return null;
  return (
    <p class="banner bad" role="status" data-banner="offline">
      <span class="dot" aria-hidden="true" /> Can't reach your agent ({s.liveError}). Showing what it said last.
    </p>
  );
}

function Studio({ s, session }: { s: StudioState; session: StudioSession }) {
  const live = s.live!;
  const [editing, setEditing] = useState(false);
  // Once the stream is ending or ended, wrapping it up (the log, the cash-out) is the main thing.
  const wrapping = live.stream.phase !== "live";
  return (
    <div class="page" data-view="studio">
      <header class="top">
        <div class="who">
          <p class="brand">
            <span class="dot" aria-hidden="true" /> Crowdcue Studio
          </p>
          <h1>{live.streamer.name}</h1>
        </div>
        <div class="top-actions">
          <StatusPill live={live} />
          <label class="toggle" title="Hides viewers' names, their messages and the dock link, for when this page is on stream">
            <input type="checkbox" checked={s.streamSafe} onChange={(e) => session.setStreamSafe((e.target as HTMLInputElement).checked)} data-input="stream-safe" />
            Stream-safe
          </label>
          <button type="button" class="btn small quiet" onClick={() => session.signOut()} data-action="sign-out">
            Sign out
          </button>
        </div>
      </header>
      <Offline s={s} />
      <Notice s={s} session={session} />
      {editing ? (
        <EffectEditor
          s={s}
          session={session}
          onClose={() => {
            session.dismiss();
            setEditing(false);
          }}
        />
      ) : (
        <>
          <Tiles live={live} />
          <div class="columns">
            <div class="col-main">
              {wrapping && <Stream s={s} session={session} />}
              <Review s={s} session={session} />
              <Goals s={s} session={session} canStart={live.stream.phase === "live"} />
              <Taps s={s} />
            </div>
            <aside class="col-side">
              {!wrapping && <Stream s={s} session={session} />}
              <SetupChecks live={live} />
              <Effects
                s={s}
                session={session}
                onEdit={() => {
                  session.dismiss();
                  setEditing(true);
                }}
              />
              <ChatBots s={s} session={session} />
              <Devices s={s} session={session} />
            </aside>
          </div>
        </>
      )}
    </div>
  );
}

/** The OBS dock: narrow, and only what's needed mid-stream. It can't manage passkeys or the dock link. */
function Dock({ s, session }: { s: StudioState; session: StudioSession }) {
  const live = s.live!;
  return (
    <div class="page dock" data-view="dock">
      <header class="top">
        <p class="brand">
          <span class="dot" aria-hidden="true" /> {live.streamer.name}
        </p>
        <StatusPill live={live} />
      </header>
      <Offline s={s} />
      <Notice s={s} session={session} />
      {live.stream.phase !== "live" && <Stream s={s} session={session} />}
      <Review s={s} session={session} />
      <Goals s={s} session={session} canStart={live.stream.phase === "live"} />
      <Effects s={s} session={session} />
      <Taps s={s} />
      {live.stream.phase === "live" && <Stream s={s} session={session} />}
    </div>
  );
}
