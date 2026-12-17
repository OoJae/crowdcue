import type { Channel } from "./types.js";

/**
 * An inbound open this node has already accepted. fnn renames the channel from its temporary id
 * when it accepts, and the channel stays in NegotiatingFunding for a moment with our side sent
 * (OUR_INIT_SENT|THEIR_INIT_SENT, or INIT_SENT). When our side is exactly the reserve, its local
 * balance is still 0, so without this check it looks like a new open waiting for an accept, and an
 * accept by its new id fails with "No channel with temp id".
 */
export function acceptedByUs(c: Pick<Channel, "state">): boolean {
  if (c.state.state_name !== "NegotiatingFunding" || typeof c.state.state_flags !== "string") return false;
  const flags = c.state.state_flags.split("|").map((f) => f.trim());
  return flags.includes("OUR_INIT_SENT") || flags.includes("INIT_SENT");
}
