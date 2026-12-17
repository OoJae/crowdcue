/** Spike 6 page: passkey with PRF -> @crowdcue/keys. Exposed to Playwright as window.prf. */
import { deriveViewerKeys, fromHex, prfExtension, prfInput, readPrfResult, toHex } from "@crowdcue/keys";

const b64u = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const prf = {
  supported: async () => ({
    webauthn: typeof PublicKeyCredential !== "undefined",
    // Chrome 133+ reports extension support here; older engines don't have getClientCapabilities.
    capabilities: (await (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities?.()) ?? null,
  }),
  async create() {
    const cred = (await navigator.credentials.create({
      publicKey: {
        rp: { id: location.hostname, name: "Crowdcue spike" },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "viewer", displayName: "Viewer" },
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        extensions: prfExtension(await prfInput()),
      },
    })) as PublicKeyCredential;
    const r = readPrfResult(cred);
    return { id: b64u(cred.rawId), enabled: r.enabled, firstOnCreate: r.first ? toHex(r.first) : null };
  },
  async get(id: string | null) {
    const cred = (await navigator.credentials.get({
      publicKey: {
        rpId: location.hostname,
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: id ? [{ type: "public-key", id: unb64u(id) }] : [],
        userVerification: "required",
        extensions: prfExtension(await prfInput()),
      },
    })) as PublicKeyCredential;
    const r = readPrfResult(cred);
    return { id: b64u(cred.rawId), first: r.first ? toHex(r.first) : null };
  },
  async derive(prfHex: string, saltHex: string) {
    const k = await deriveViewerKeys(fromHex(prfHex), fromHex(saltHex));
    return { ckb: toHex(k.ckbSecretKey), fiber: toHex(k.fiberSecretKey) };
  },
};
(window as unknown as { prf: typeof prf }).prf = prf;
document.body.textContent = "ready";
