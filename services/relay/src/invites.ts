import { createHash, randomBytes } from "node:crypto";
import { Slug } from "@crowdcue/protocol";
import { z } from "zod";

/**
 * Streamers the operator invites while the relay runs (POST /api/invites), next to the ones in the
 * config. Adding one used to mean a new CROWDCUE_STREAMERS, which redeploys the hub and stops every
 * other stream's taps while fnn restarts; an invite takes effect at once. The relay keeps only a
 * hash of each relay token: the token is shown once, to the operator, who sends it to the streamer.
 */

/** SHA-256 of a relay token, hex. Agents' tokens are kept and compared this way. */
export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

/** A new relay token: 24 random bytes as hex, as `openssl rand -hex 24` makes. */
export const newRelayToken = (): string => randomBytes(24).toString("hex");

export const InviteRequest = z
  .object({
    slug: Slug,
    /** For the operator's list; the streamer's agent announces the name viewers see. */
    name: z.string().trim().min(1).max(60).optional(),
  })
  .strict();
export type InviteRequest = z.infer<typeof InviteRequest>;
