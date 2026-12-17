import type WebSocket from "ws";

/**
 * Lets go of a client socket for good: no listener of ours runs again.
 *
 * A socket that is still connecting reports being closed as an "error" event, and an error event
 * with no listener is an uncaught exception. So one listener that does nothing stays on.
 */
export function discard(ws: WebSocket | null, how: "close" | "terminate"): void {
  if (!ws) return;
  ws.removeAllListeners();
  ws.on("error", () => undefined);
  if (how === "close") ws.close();
  else ws.terminate();
}
