/**
 * Where the viewer's keys come from.
 *
 *  - passkey: the WebAuthn PRF output of a passkey made for this site, through @crowdcue/keys. The
 *    CKB key (the viewer's address and identity) is the same on every device with that passkey;
 *    the Fiber key is one per device, from a random salt kept in this browser. Nothing secret is
 *    stored: every page load asks the passkey again.
 *  - device: two random keys kept in localStorage (M1's wallet). For test chains only: on a
 *    developer's link (#ckbKey=…), for a browser that already holds such a wallet (its channel
 *    lives under those keys), and where passkeys can't give a PRF output.
 */
import { credentialTag, deriveViewerKeys, newDeviceSalt, prfExtension, prfInput, readPrfResult, toHex } from "@crowdcue/keys";
import { CKB_KEY, FIBER_KEY, type DevKeys, fromHex, loadDevKeys } from "./wallet.js";

export type KeySource = "passkey" | "device";

export interface WalletKeys extends DevKeys {
  source: KeySource;
  /** SHA-256 of the passkey's credential id: lets the relay notice a passkey that now gives other keys. */
  credential?: string;
}

export type VaultProblem =
  /** The viewer closed the passkey prompt, or it timed out. */
  | "cancelled"
  /** The passkey (or this browser) can't give a PRF output, so no keys can come from it. */
  | "no_prf"
  /** No WebAuthn here, or not on this address (an IP address can't hold passkeys). */
  | "unsupported"
  | "failed";

export class VaultError extends Error {
  constructor(
    readonly problem: VaultProblem,
    message: string,
  ) {
    super(message);
    this.name = "VaultError";
  }
}

/** The browser's WebAuthn, as the vault uses it. Tests pass a fake. */
export interface WebAuthnPort {
  /** Whether the browser says it supports PRF; null when it doesn't say. */
  prfSupport(): Promise<boolean | null>;
  create(o: { rpId: string; rpName: string; userId: Uint8Array; userName: string; prfInput: Uint8Array }): Promise<{ rawId: Uint8Array; prf: { enabled: boolean | null; first: Uint8Array | null } }>;
  get(o: { rpId: string; allow: Uint8Array[]; prfInput: Uint8Array }): Promise<{ rawId: Uint8Array; prf: { enabled: boolean | null; first: Uint8Array | null } }>;
}

type Store = Pick<Storage, "getItem" | "setItem">;

/** Which passkey this browser used last, so the next prompt goes straight to it. Not secret. */
const PASSKEY_KEY = "crowdcue.passkey.v1";
const SALT_PREFIX = "crowdcue.deviceSalt.";

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Can this address hold passkeys? WebAuthn needs a domain name (localhost counts), not an IP address. */
export function passkeyHost(hostname: string): boolean {
  return hostname === "localhost" || (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) && !hostname.includes(":") && hostname.includes("."));
}

export class KeyVault {
  constructor(
    private readonly d: {
      store: Store;
      /** Null where the browser has no WebAuthn. */
      webauthn: WebAuthnPort | null;
      rpId: string;
      rpName?: string;
      /** A CKB key from the page's #ckbKey=… link (developers). */
      importCkbKey?: string | null;
    },
  ) {}

  /** Keys this browser can use without asking: a browser wallet it already holds, or one from the link. */
  stored(): WalletKeys | null {
    if (this.d.importCkbKey || this.d.store.getItem(CKB_KEY)) return { ...loadDevKeys(this.d.store, this.d.importCkbKey), source: "device" };
    return null;
  }

  /** This browser has unlocked a passkey before. */
  hasPasskey(): boolean {
    return this.record() !== null;
  }

  /**
   * Forgets which passkey this browser used, so the next "existing" unlock lets the viewer choose
   * any of theirs. Its device salt stays: the same passkey, chosen again, is the same node.
   */
  forgetPasskey(): void {
    this.d.store.setItem(PASSKEY_KEY, "null");
  }

  canUsePasskeys(): boolean {
    return this.d.webauthn !== null && passkeyHost(this.d.rpId);
  }

  async prfSupport(): Promise<boolean | null> {
    if (!this.canUsePasskeys()) return false;
    return this.d.webauthn!.prfSupport().catch(() => null);
  }

  /** A new browser wallet (test chains only; the caller checks). */
  makeDeviceWallet(): WalletKeys {
    return { ...loadDevKeys(this.d.store), source: "device" };
  }

  private record(): { id: string; tag: string } | null {
    try {
      const r = JSON.parse(this.d.store.getItem(PASSKEY_KEY) ?? "null") as { id?: unknown; tag?: unknown } | null;
      return r && typeof r.id === "string" && typeof r.tag === "string" ? { id: r.id, tag: r.tag } : null;
    } catch {
      return null;
    }
  }

  private salt(tag: string): Uint8Array {
    const key = SALT_PREFIX + tag;
    const saved = this.d.store.getItem(key);
    if (saved && /^0x[0-9a-f]{64}$/.test(saved)) return fromHex(saved);
    const salt = newDeviceSalt();
    this.d.store.setItem(key, toHex(salt));
    return salt;
  }

  /**
   * Asks for the passkey and derives the keys. `create` makes a new passkey; `existing` uses one
   * made before (on this device, or synced to it). Must run from a click.
   */
  async unlockPasskey(mode: "create" | "existing"): Promise<WalletKeys> {
    if (!this.canUsePasskeys()) throw new VaultError("unsupported", "This browser can't use passkeys on this address.");
    const webauthn = this.d.webauthn!;
    const input = await prfInput();
    const known = this.record();
    let rawId: Uint8Array;
    let first: Uint8Array | null;
    try {
      if (mode === "create") {
        const made = await webauthn.create({ rpId: this.d.rpId, rpName: this.d.rpName ?? "Crowdcue", userId: crypto.getRandomValues(new Uint8Array(16)), userName: `Crowdcue wallet ${new Date().toISOString().slice(0, 10)}`, prfInput: input });
        if (made.prf.enabled === false) throw new VaultError("no_prf", "This passkey can't hold a wallet: it doesn't support the PRF extension.");
        rawId = made.rawId;
        first = made.prf.first;
        // Most authenticators give the PRF output only when the passkey is used, not when it is made.
        if (!first) first = (await webauthn.get({ rpId: this.d.rpId, allow: [rawId], prfInput: input })).prf.first;
      } else {
        const got = await webauthn.get({ rpId: this.d.rpId, allow: known ? [unb64u(known.id)] : [], prfInput: input });
        rawId = got.rawId;
        first = got.prf.first;
      }
    } catch (e) {
      if (e instanceof VaultError) throw e;
      const name = (e as { name?: string })?.name;
      if (name === "NotAllowedError" || name === "AbortError") throw new VaultError("cancelled", "The passkey prompt was closed before it finished.");
      if (name === "SecurityError" || name === "NotSupportedError") throw new VaultError("unsupported", "This browser can't use passkeys on this address.");
      throw new VaultError("failed", e instanceof Error ? e.message : String(e));
    }
    if (!first || first.length !== 32) throw new VaultError("no_prf", "This passkey didn't give the secret a wallet is made from (no PRF output).");
    const tag = await credentialTag(rawId);
    const keys = await deriveViewerKeys(first, this.salt(tag));
    this.d.store.setItem(PASSKEY_KEY, JSON.stringify({ id: b64u(rawId), tag }));
    return { fiberKey: keys.fiberSecretKey, ckbKey: keys.ckbSecretKey, fresh: mode === "create", source: "passkey", credential: tag };
  }
}

/** WebAuthn as the browser provides it. */
export function browserWebAuthn(): WebAuthnPort | null {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials) return null;
  const read = (cred: Credential | null) => {
    if (!cred) throw new VaultError("cancelled", "No passkey was chosen.");
    const c = cred as PublicKeyCredential;
    return { rawId: new Uint8Array(c.rawId), prf: readPrfResult(c) };
  };
  return {
    async prfSupport() {
      const caps = await (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities?.();
      return caps && "extension:prf" in caps ? !!caps["extension:prf"] : null;
    },
    async create(o) {
      return read(
        await navigator.credentials.create({
          publicKey: {
            rp: { id: o.rpId, name: o.rpName },
            user: { id: o.userId as BufferSource, name: o.userName, displayName: o.userName },
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            pubKeyCredParams: [
              { type: "public-key", alg: -7 },
              { type: "public-key", alg: -257 },
            ],
            authenticatorSelection: { residentKey: "required", userVerification: "required" },
            extensions: prfExtension(o.prfInput),
          },
        }),
      );
    },
    async get(o) {
      return read(
        await navigator.credentials.get({
          publicKey: {
            rpId: o.rpId,
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            allowCredentials: o.allow.map((id) => ({ type: "public-key" as const, id: id as BufferSource })),
            userVerification: "required",
            extensions: prfExtension(o.prfInput),
          },
        }),
      );
    },
  };
}

export { FIBER_KEY, CKB_KEY };
