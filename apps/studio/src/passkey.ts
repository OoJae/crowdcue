/**
 * The studio key from a passkey: WebAuthn's PRF output on this site, through @crowdcue/keys.
 * Nothing secret is stored in the browser; each sign-in asks the passkey again. A passkey synced to
 * the streamer's other devices (iCloud Keychain, a password manager) gives the same key there.
 */
import { deriveStudioKey, prfExtension, prfInput, readPrfResult } from "@crowdcue/keys";

export interface PasskeyPort {
  /** Whether the browser says it supports PRF; null when it doesn't say. */
  prfSupport(): Promise<boolean | null>;
  create(o: { rpId: string; userName: string; prfInput: Uint8Array }): Promise<{ rawId: Uint8Array; prf: Uint8Array | null; prfEnabled: boolean | null }>;
  get(o: { rpId: string; allow: Uint8Array[]; prfInput: Uint8Array }): Promise<{ rawId: Uint8Array; prf: Uint8Array | null }>;
}

export type PasskeyProblem = "cancelled" | "no_prf" | "unsupported" | "failed";

export class PasskeyError extends Error {
  constructor(
    readonly problem: PasskeyProblem,
    message: string,
  ) {
    super(message);
    this.name = "PasskeyError";
  }
}

type Store = Pick<Storage, "getItem" | "setItem">;
/** Which passkey this browser used last, so the next prompt goes straight to it. Not secret. */
const LAST = "crowdcue.studio.passkey.v1";

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** WebAuthn needs a domain name (localhost counts), not an IP address. */
export function passkeyHost(hostname: string): boolean {
  return hostname === "localhost" || (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) && !hostname.includes(":") && hostname.includes("."));
}

/** Asks for a passkey (`create` makes one) and derives the studio key for `slug`. Must run from a click. */
export async function studioKey(port: PasskeyPort | null, store: Store, rpId: string, slug: string, mode: "create" | "existing"): Promise<{ secretKey: Uint8Array; publicKey: `0x${string}` }> {
  if (!port || !passkeyHost(rpId)) throw new PasskeyError("unsupported", "This browser can't use passkeys on this address.");
  const input = await prfInput();
  let rawId: Uint8Array;
  let first: Uint8Array | null;
  try {
    if (mode === "create") {
      const made = await port.create({ rpId, userName: `Crowdcue Studio · ${slug}`, prfInput: input });
      if (made.prfEnabled === false) throw new PasskeyError("no_prf", "This passkey can't sign in to the studio: it doesn't support the PRF extension.");
      rawId = made.rawId;
      first = made.prf;
      // Most authenticators give the PRF output only when the passkey is used, not when it is made.
      if (!first) first = (await port.get({ rpId, allow: [rawId], prfInput: input })).prf;
    } else {
      const last = store.getItem(LAST);
      const got = await port.get({ rpId, allow: last ? [unb64u(last)] : [], prfInput: input });
      rawId = got.rawId;
      first = got.prf;
    }
  } catch (e) {
    if (e instanceof PasskeyError) throw e;
    const name = (e as { name?: string })?.name;
    if (name === "NotAllowedError" || name === "AbortError") throw new PasskeyError("cancelled", "The passkey prompt was closed before it finished.");
    if (name === "SecurityError" || name === "NotSupportedError") throw new PasskeyError("unsupported", "This browser can't use passkeys on this address.");
    throw new PasskeyError("failed", e instanceof Error ? e.message : String(e));
  }
  if (!first || first.length !== 32) throw new PasskeyError("no_prf", "This passkey didn't give the secret the studio key is made from (no PRF output).");
  store.setItem(LAST, b64u(rawId));
  return deriveStudioKey(first, slug);
}

/** WebAuthn as the browser provides it. */
export function browserPasskeys(): PasskeyPort | null {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials) return null;
  const read = (cred: Credential | null) => {
    if (!cred) throw new PasskeyError("cancelled", "No passkey was chosen.");
    const c = cred as PublicKeyCredential;
    const prf = readPrfResult(c);
    return { rawId: new Uint8Array(c.rawId), prf: prf.first, prfEnabled: prf.enabled };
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
            rp: { id: o.rpId, name: "Crowdcue Studio" },
            user: { id: crypto.getRandomValues(new Uint8Array(16)) as BufferSource, name: o.userName, displayName: o.userName },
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
