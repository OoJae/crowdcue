/**
 * Viewer keys from a passkey.
 *
 * The pay page asks the passkey for a WebAuthn PRF output (32 bytes, bound to the credential and
 * to the pay page's rpId) and derives everything else from it with HKDF-SHA256:
 *
 *   ckbSecretKey   = HKDF(prf, salt "crowdcue/v1/ckb",  info "ckb-wallet")
 *                    Same on every device that has the passkey, so the viewer's CKB address (the
 *                    channel shutdown lock and the watchtower sweep-back target) never changes.
 *   fiberSecretKey = HKDF(prf, salt deviceSalt,         info "crowdcue/v1/fiber-node")
 *                    One fiber node identity per device. deviceSalt is random and lives next to the
 *                    node's IndexedDB: if storage is wiped, the old channel state is gone anyway and
 *                    the device comes back as a new node rather than a confused copy of the old one.
 *
 * Both are rejected-and-retried until they are valid secp256k1 scalars. WebCrypto only, so the
 * same code runs in the browser and in Node.
 *
 * Always pass both keys to fiber-js start(): without them it generates random keys.
 */

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const PRF_INPUT_LABEL = "crowdcue/webauthn-prf/v1";
const CKB_SALT = enc.encode("crowdcue/v1/ckb");
const CKB_INFO = enc.encode("ckb-wallet");
const FIBER_INFO = enc.encode("crowdcue/v1/fiber-node");

export const toHex = (b: Uint8Array): `0x${string}` => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
export const fromHex = (h: string): Uint8Array => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 !== 0 || /[^0-9a-fA-F]/.test(s)) throw new Error("invalid hex");
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const bigFromBytes = (b: Uint8Array) => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);

/** The fixed PRF input (`prf.eval.first`): SHA-256 of a versioned label. */
export async function prfInput(): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", enc.encode(PRF_INPUT_LABEL)));
}

export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length = 32): Promise<Uint8Array> {
  const key = await subtle().importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const bits = await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, key, length * 8);
  return new Uint8Array(bits);
}

/** HKDF output that is a valid secp256k1 secret key (0 < k < n), retrying with a counter byte. */
export async function deriveSecp256k1Key(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<Uint8Array> {
  for (let counter = 0; counter < 256; counter++) {
    const k = await hkdfSha256(ikm, salt, counter === 0 ? info : new Uint8Array([...info, counter]));
    const n = bigFromBytes(k);
    if (n > 0n && n < SECP256K1_N) return k;
  }
  throw new Error("no valid secp256k1 key in 256 attempts");
}

export interface ViewerKeys {
  /** Same on every device with this passkey. */
  ckbSecretKey: Uint8Array;
  /** One per device (deviceSalt). */
  fiberSecretKey: Uint8Array;
}

export async function deriveViewerKeys(prfOutput: Uint8Array, deviceSalt: Uint8Array): Promise<ViewerKeys> {
  if (prfOutput.length !== 32) throw new Error(`PRF output must be 32 bytes, got ${prfOutput.length}`);
  if (deviceSalt.length < 16) throw new Error("device salt must be at least 16 bytes");
  const [ckbSecretKey, fiberSecretKey] = await Promise.all([
    deriveSecp256k1Key(prfOutput, CKB_SALT, CKB_INFO),
    deriveSecp256k1Key(prfOutput, deviceSalt, FIBER_INFO),
  ]);
  return { ckbSecretKey, fiberSecretKey };
}

export function newDeviceSalt(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

// ---- WebAuthn PRF plumbing (browser) ------------------------------------------------------------

/** `extensions` for navigator.credentials.create / get that request the PRF output for our input. */
export function prfExtension(input: Uint8Array): AuthenticationExtensionsClientInputs {
  return { prf: { eval: { first: input as BufferSource } } } as AuthenticationExtensionsClientInputs;
}

export interface PrfResult {
  /** create(): whether the authenticator supports PRF for this credential. */
  enabled: boolean | null;
  /** The 32-byte PRF output, if the ceremony returned one (get() always should; create() may not). */
  first: Uint8Array | null;
}

export function readPrfResult(cred: PublicKeyCredential): PrfResult {
  const ext = cred.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer | ArrayBufferView } } };
  const first = ext.prf?.results?.first;
  return {
    enabled: ext.prf?.enabled ?? null,
    first: first ? new Uint8Array(ArrayBuffer.isView(first) ? first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength) : first) : null,
  };
}

export * from "./identity.js";
export * from "./statements.js";
export * from "./funding.js";
export * from "./studio.js";
export * from "./address.js";
