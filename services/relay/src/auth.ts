import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fromHex, lockArgsOf, verifyAuth, verifyNodeProof } from "@crowdcue/keys";
import type { ViewerChallenge, ViewerSessionRequest } from "@crowdcue/protocol";

/** A signed-in viewer: the lock args of their CKB key, and the Fiber node they pay from. */
export interface Viewer {
  args: string;
  node: string;
}

const b64 = (b: Buffer) => b.toString("base64url");

/**
 * Viewer sessions without a session table. The relay signs what it hands out with its own secret:
 * a nonce to sign, then a token that says which viewer it is until it expires. Nothing is kept, so
 * a relay restart loses no session as long as the secret is the same.
 */
export class ViewerAuth {
  constructor(
    private readonly d: {
      secret: Buffer;
      hubPubkey: () => string;
      now?: () => number;
      nonceTtlMs?: number;
      tokenTtlMs?: number;
    },
  ) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private mac(kind: string, body: string): string {
    return b64(createHmac("sha256", this.d.secret).update(`${kind}\n${body}`).digest().subarray(0, 18));
  }

  private sealed(kind: string, body: string): string {
    return `${body}.${this.mac(kind, body)}`;
  }

  /** The body of something this relay sealed, or null if it didn't, or it has expired. */
  private open(kind: string, sealed: string): string | null {
    const at = sealed.lastIndexOf(".");
    if (at < 1) return null;
    const body = sealed.slice(0, at);
    const given = Buffer.from(sealed.slice(at + 1));
    const want = Buffer.from(this.mac(kind, body));
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    return body;
  }

  /** A keyed hash of an IP address: enough to count per address, no use for finding one. */
  ipTag(ip: string): string {
    return this.mac("ip", ip).slice(0, 16);
  }

  /** A keyed hash of `value`, different for each `kind`: a pseudonym only this relay can make (activity.ts). */
  tag(kind: string, value: string): string {
    return this.mac(`tag:${kind}`, value).slice(0, 16);
  }

  challenge(): ViewerChallenge {
    const expiresAt = this.now() + (this.d.nonceTtlMs ?? 120_000);
    return { nonce: this.sealed("nonce", `${expiresAt.toString(36)}.${b64(randomBytes(12))}`), hub: this.d.hubPubkey(), expiresAt };
  }

  /** Checks a sign-in. The viewer it proves, or null. */
  verify(req: ViewerSessionRequest): Viewer | null {
    const body = this.open("nonce", req.nonce);
    if (!body) return null;
    const expiresAt = Number.parseInt(body.split(".")[0] ?? "", 36);
    if (!Number.isFinite(expiresAt) || expiresAt < this.now()) return null;
    if (!verifyAuth(req.ckbPubkey, { hub: this.d.hubPubkey(), node: req.nodePubkey, nonce: req.nonce }, req.signature)) return null;
    return { args: lockArgsOf(fromHex(req.ckbPubkey)), node: req.nodePubkey };
  }

  /** The node in a verified sign-in also signed for this viewer: it is one of their devices. */
  nodeProven(req: ViewerSessionRequest): boolean {
    return !!req.nodeSignature && verifyNodeProof(req.nodePubkey, { hub: this.d.hubPubkey(), viewer: req.ckbPubkey, nonce: req.nonce }, req.nodeSignature);
  }

  token(viewer: Viewer): { token: string; expiresAt: number } {
    const expiresAt = this.now() + (this.d.tokenTtlMs ?? 12 * 3600_000);
    return { token: this.sealed("token", `${viewer.args}.${viewer.node}.${expiresAt.toString(36)}`), expiresAt };
  }

  /** The viewer a token names, or null. Takes the `Authorization` header as it came. */
  read(header: string | undefined): Viewer | null {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    const body = m ? this.open("token", m[1]!) : null;
    if (!body) return null;
    const [args, node, exp] = body.split(".");
    if (!args || !node || !exp || Number.parseInt(exp, 36) < this.now()) return null;
    return { args, node };
  }
}
