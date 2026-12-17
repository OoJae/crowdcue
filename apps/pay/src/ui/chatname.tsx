import type { PaySession, PayState } from "../session.js";
import { Copyable, Spinner } from "./bits.js";

/**
 * The viewer's chat name on stream. Taps show as "a viewer" until the viewer types a claim code in
 * the stream's chat. The card never names a platform: a page reached from one stream doesn't point
 * at the others.
 */
export function ChatName({ session, s, now }: { session: PaySession; s: PayState; now: number }) {
  const c = s.chatName;
  if (!c) return null;
  return (
    <section class="panel chat-name" aria-label="Your name on stream" data-chat-name={c.state}>
      <h2>Your name on stream</h2>
      {c.state === "linked" ? (
        <>
          <p class="lede">
            Your taps show as <b class="chat-handle">{c.name}</b>.
          </p>
          <div class="actions">
            <button type="button" class="btn btn-quiet" onClick={() => void session.getChatCode()} data-action="chat-code">
              Use another chat name
            </button>
            <button type="button" class="btn btn-quiet" onClick={() => void session.unlinkChatName()} data-action="chat-unlink">
              Unlink
            </button>
          </div>
        </>
      ) : c.state === "code" ? (
        <>
          <p class="lede">Type this in the stream's chat:</p>
          <Copyable value={c.command} label="the chat message">
            {c.command}
          </Copyable>
          <p class="busy chat-wait">
            <Spinner size={14} /> Waiting for it in chat · {left(c.expiresAt - now)}
          </p>
          <p class="fine">Only the account that types it gets linked. Your wallet stays private: the name is all that shows.</p>
        </>
      ) : (
        <>
          <p class="lede">
            Your taps show as <b>a viewer</b>. To show your chat name instead, get a code and type it in the stream's chat.
          </p>
          <button type="button" class="btn" onClick={() => void session.getChatCode()} data-action="chat-code">
            Get a code
          </button>
        </>
      )}
      {"error" in c && c.error && (
        <p class="error" role="alert">
          {c.error}
        </p>
      )}
    </section>
  );
}

/** "9:58" from milliseconds; never below 0:00. Rounded down: a 10-minute code never shows 10:01. */
export function left(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
