import type { ElsewhereClosed, FundingGrant, HubInfo, LinkCode, LinkStatus, SponsoredTap, ViewerAccount, ViewerElsewhere, ViewerSession } from "@crowdcue/protocol";
import { type RelayClient, RelayError } from "./relay-client.js";

/**
 * Who the viewer is to the relay: the public half of their CKB key, the node they pay from, and a
 * way to sign with the CKB key. The key itself stays with whoever built this (see @crowdcue/keys).
 */
export interface Identity {
  /** 33 bytes, compressed, 0x hex. */
  ckbPubkey: string;
  /** The viewer's Fiber node, as `node_info` names it. */
  nodePubkey: string;
  /** SHA-256 of the passkey's credential id. Absent for a wallet whose keys live in the browser. */
  credential?: string;
  /** Signs the relay's challenge (`signAuth` in @crowdcue/keys). */
  sign(challenge: { hub: string; node: string; nonce: string }): string | Promise<string>;
  /**
   * Signs the same nonce with the node's own key, for this viewer (`signNodeProof`), so the relay
   * keeps the node as one of the viewer's devices. Left out, the relay can't close this device's
   * channel when the viewer asks from another one.
   */
  signNode?(proof: { hub: string; viewer: string; nonce: string }): string | Promise<string>;
}

/**
 * The viewer's session at the relay. Signs in when first needed, and again when the relay stops
 * accepting the token. What the relay will do for this viewer (`account`) is kept up to date from
 * every answer that carries it.
 *
 * A `RelayError` with `keys_changed` (409) from any call means the passkey now derives other keys
 * than the first time the relay saw it. The page must stop: funding a channel for these keys could
 * strand the viewer's money under keys they can't derive again.
 */
export class RelaySession {
  account: ViewerAccount | null = null;
  hub: HubInfo | null = null;
  private token: string | null = null;
  private expiresAt = 0;
  private signing: Promise<ViewerSession> | null = null;

  constructor(
    private readonly relay: RelayClient,
    private readonly who: Identity,
    private readonly opts: { now?: () => number; onAccount?: (account: ViewerAccount) => void; /** The hub the page is talking to; a challenge naming another is refused. */ hubPubkey?: string } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private setAccount(account: ViewerAccount): ViewerAccount {
    this.account = account;
    this.opts.onAccount?.(account);
    return account;
  }

  /** Proves the CKB key to the relay. One sign-in at a time, however many calls are waiting for it. */
  signIn(): Promise<ViewerSession> {
    this.signing ??= (async () => {
      const challenge = await this.relay.challenge();
      // The signature names the hub, so that it is good at this deployment only.
      if (this.opts.hubPubkey && challenge.hub !== this.opts.hubPubkey) throw new RelayError(0, { error: "internal", message: "the relay's challenge names another hub" });
      const signature = await this.who.sign({ hub: challenge.hub, node: this.who.nodePubkey, nonce: challenge.nonce });
      const nodeSignature = this.who.signNode ? await this.who.signNode({ hub: challenge.hub, viewer: this.who.ckbPubkey, nonce: challenge.nonce }) : null;
      const session = await this.relay.session({
        nonce: challenge.nonce,
        ckbPubkey: this.who.ckbPubkey,
        nodePubkey: this.who.nodePubkey,
        ...(this.who.credential ? { credential: this.who.credential } : {}),
        signature,
        ...(nodeSignature ? { nodeSignature } : {}),
      });
      this.token = session.token;
      this.expiresAt = session.expiresAt;
      this.hub = session.hub;
      this.setAccount(session.account);
      return session;
    })().finally(() => {
      this.signing = null;
    });
    return this.signing;
  }

  private async authed<T>(call: (token: string) => Promise<T>): Promise<T> {
    // A minute's margin: a token about to run out is replaced before it is used.
    if (!this.token || this.now() > this.expiresAt - 60_000) await this.signIn();
    try {
      return await call(this.token!);
    } catch (e) {
      if (!(e instanceof RelayError) || e.status !== 401) throw e;
      // The relay restarted with another secret, or the token ran out early.
      this.token = null;
      await this.signIn();
      return call(this.token!);
    }
  }

  /** Asks the relay again what it will do for this viewer. */
  async refresh(): Promise<ViewerAccount> {
    return this.setAccount(await this.authed((t) => this.relay.me(t)));
  }

  /** Tells the relay whether the page is on screen. */
  async presence(visible: boolean): Promise<void> {
    await this.authed((t) => this.relay.presence(visible, t));
  }

  /**
   * The session token, if this page is signed in and the token has a minute left. Never signs in:
   * a paid tap works without a session, and only carries the viewer's chat name with one.
   */
  freshToken(): string | null {
    return this.token && this.now() < this.expiresAt - 60_000 ? this.token : null;
  }

  linkStatus(slug: string): Promise<LinkStatus> {
    return this.authed((t) => this.relay.linkStatus(slug, t));
  }

  linkCode(slug: string): Promise<LinkCode> {
    return this.authed((t) => this.relay.linkCode(slug, t));
  }

  unlink(slug: string): Promise<LinkStatus> {
    return this.authed((t) => this.relay.unlink(slug, t));
  }

  sponsoredTap(slug: string, effectId: string): Promise<SponsoredTap> {
    return this.authed((t) => this.relay.sponsoredTap(slug, effectId, t));
  }

  funding(asset: "ckb" | "udt" = "ckb"): Promise<FundingGrant> {
    return this.authed((t) => this.relay.funding(t, asset));
  }

  elsewhere(): Promise<ViewerElsewhere> {
    return this.authed((t) => this.relay.elsewhere(t));
  }

  closeElsewhere(channelId: string): Promise<ElsewhereClosed> {
    return this.authed((t) => this.relay.closeElsewhere(channelId, t));
  }

  async signFunding(grantId: string, req: { channelId: string; tx: unknown }): Promise<unknown> {
    return (await this.authed((t) => this.relay.signFunding(grantId, req, t))).tx;
  }
}
