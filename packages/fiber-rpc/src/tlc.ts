import type { Channel, Htlc } from "./types.js";

/**
 * Lifecycle phase of an entry in `list_channels[].pending_tlcs`.
 *
 * fnn 0.10.1 lists every TLC still in `tlc_state`, including ones already settled or failed:
 * a removed TLC stays as `RemoveAckConfirmed` (balance already applied) until the next
 * commitment_signed on that channel runs `clean_up_failed_tlcs`. On an idle channel that can
 * be indefinitely. Count only `held` (plus `adding` where in-flight matters) as money locked.
 */
export type TlcPhase = "adding" | "held" | "removing" | "removed";

export function tlcPhase(t: Pick<Htlc, "status">): TlcPhase {
  const s = t.status;
  if ("Outbound" in s) {
    switch (s.Outbound) {
      case "LocalAnnounced":
        return "adding";
      case "Committed":
        return "held";
      case "RemoteRemoved":
      case "RemoveWaitPrevAck":
      case "RemoveWaitAck":
        return "removing";
      case "RemoveAckConfirmed":
        return "removed";
    }
  } else {
    switch (s.Inbound) {
      case "RemoteAnnounced":
      case "AnnounceWaitPrevAck":
      case "AnnounceWaitAck":
        return "adding";
      case "Committed":
        return "held";
      case "LocalRemoved":
        return "removing";
      case "RemoveAckConfirmed":
        return "removed";
    }
  }
  throw new Error(`unknown TLC status ${JSON.stringify(s)}`);
}

/** TLCs that still lock money (adding, held or being removed); excludes already-removed leftovers. */
export const liveTlcs = (c: Pick<Channel, "pending_tlcs">): Htlc[] => c.pending_tlcs.filter((t) => tlcPhase(t) !== "removed");
/** TLCs fully committed and not being removed: what a hold invoice's "Received" corresponds to. */
export const heldTlcs = (c: Pick<Channel, "pending_tlcs">): Htlc[] => c.pending_tlcs.filter((t) => tlcPhase(t) === "held");
