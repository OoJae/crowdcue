import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveStudioKey, signStudioAuth } from "@crowdcue/keys";
import { describe, expect, it } from "vitest";
import { FIRED_LOG_HEADER, FiredLog, StudioAuth } from "../src/studio.js";

const CODE = "setup-code-0123456789abcdef";
const NODE = `02${"ab".repeat(32)}`;
const ORIGIN = "https://agent.example";

function studio(over: { path?: string | null; attemptsPerMinute?: number; setupCode?: string } = {}) {
  const clock = { t: 1_000_000 };
  const auth = new StudioAuth({ path: over.path ?? null, secret: Buffer.alloc(32, 7), setupCode: over.setupCode ?? CODE, slug: "mira", node: NODE, now: () => clock.t, ...(over.attemptsPerMinute ? { attemptsPerMinute: over.attemptsPerMinute } : {}) });
  return { auth, clock };
}

/** A passkey's studio key signing the agent's challenge, as the studio page does. */
async function device(b: number) {
  const key = await deriveStudioKey(new Uint8Array(32).fill(b), "mira");
  return {
    publicKey: key.publicKey,
    sign: (nonce: string, origin = ORIGIN, slug = "mira") => signStudioAuth(key.secretKey, { slug, node: NODE, origin, nonce }),
  };
}
const bearer = (t: string) => `Bearer ${t}`;

describe("the studio's sign-in", () => {
  it("registers a passkey's key with the setup code, then signs that key in without it", async () => {
    const { auth } = studio();
    expect(auth.hello()).toEqual({ slug: "mira", node: NODE, hasOwner: false });
    const mac = await device(1);
    const { nonce } = auth.challenge();
    const added = auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce), label: "MacBook" }, ORIGIN);
    expect("token" in added && auth.read(bearer(added.token))).toBe("owner");
    expect(auth.hello().hasOwner).toBe(true);
    expect(auth.owners()).toEqual([{ publicKey: mac.publicKey, label: "MacBook", addedAt: 1_000_000 }]);

    const n2 = auth.challenge().nonce;
    const again = auth.signIn({ publicKey: mac.publicKey, nonce: n2, signature: mac.sign(n2) }, ORIGIN);
    expect("token" in again && auth.read(bearer(again.token))).toBe("owner");
  });

  it("refuses a wrong code, a key that isn't registered, a signature for another site or studio, and an old nonce", async () => {
    const { auth, clock } = studio();
    const mac = await device(1);
    const phone = await device(2);
    let { nonce } = auth.challenge();
    expect(auth.addOwner({ setupCode: "wrong", publicKey: mac.publicKey, nonce, signature: mac.sign(nonce) }, ORIGIN)).toEqual({ refused: "bad_code" });
    expect(auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: phone.sign(nonce) }, ORIGIN)).toEqual({ refused: "bad_signature" });
    expect(auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce, "https://evil.example") }, ORIGIN)).toEqual({ refused: "bad_signature" });
    expect(auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce, ORIGIN, "kai") }, ORIGIN)).toEqual({ refused: "bad_signature" });
    expect(auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce: "made.up.nonce", signature: mac.sign("made.up.nonce") }, ORIGIN)).toEqual({ refused: "bad_signature" });
    expect(auth.addOwner({ setupCode: CODE, publicKey: "0x1234", nonce, signature: mac.sign(nonce) }, ORIGIN)).toEqual({ refused: "bad_request" });
    clock.t += 121_000;
    expect(auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce) }, ORIGIN)).toEqual({ refused: "expired" });
    expect(auth.owners()).toEqual([]);

    ({ nonce } = auth.challenge());
    expect(auth.signIn({ publicKey: phone.publicKey, nonce, signature: phone.sign(nonce) }, ORIGIN)).toEqual({ refused: "unknown_key" });
  });

  it("lets a signed-in streamer add another device's key without the code", async () => {
    const { auth } = studio();
    const phone = await device(2);
    const { nonce } = auth.challenge();
    expect(auth.addOwner({ publicKey: phone.publicKey, nonce, signature: phone.sign(nonce), label: "Phone" }, ORIGIN)).toEqual({ refused: "bad_code" });
    const r = auth.addOwner({ publicKey: phone.publicKey, nonce, signature: phone.sign(nonce), label: "Phone" }, ORIGIN, true);
    expect("token" in r && auth.owners().map((o) => o.label)).toEqual(["Phone"]);
  });

  it("signs in with the setup code alone, for a browser without passkeys", () => {
    const { auth } = studio();
    const r = auth.signIn({ setupCode: ` ${CODE} ` }, ORIGIN);
    expect("token" in r && auth.read(bearer(r.token))).toBe("owner");
    expect(auth.signIn({ setupCode: `${CODE}x` }, ORIGIN)).toEqual({ refused: "bad_code" });
  });

  it("ends a session when it expires or its key is removed, and reads nothing it didn't seal", async () => {
    const { auth, clock } = studio();
    const mac = await device(1);
    const { nonce } = auth.challenge();
    const r = auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce) }, ORIGIN);
    if (!("token" in r)) throw new Error("not added");
    expect(auth.read(bearer(`${r.token}x`))).toBeNull();
    expect(auth.read(r.token)).toBeNull(); // not a Bearer header
    expect(auth.read(undefined)).toBeNull();
    expect(new StudioAuth({ path: null, secret: Buffer.alloc(32, 8), setupCode: CODE, slug: "mira", node: NODE, now: () => clock.t }).read(bearer(r.token))).toBeNull(); // another agent's secret
    expect(auth.removeOwner(mac.publicKey)).toBe(true);
    expect(auth.read(bearer(r.token))).toBeNull();
    expect(auth.removeOwner(mac.publicKey)).toBe(false);

    const code = auth.signIn({ setupCode: CODE }, ORIGIN);
    if (!("token" in code)) throw new Error("not signed in");
    clock.t += 30 * 24 * 3600_000 + 1;
    expect(auth.read(bearer(code.token))).toBeNull();
  });

  it("gives the OBS dock a key of its own, which a new one replaces", () => {
    const { auth } = studio();
    const first = auth.dockKey();
    expect(auth.read(bearer(first))).toBe("dock");
    expect(auth.dockKey()).toBe(first);
    const second = auth.newDockKey();
    expect(second).not.toBe(first);
    expect(auth.read(bearer(first))).toBeNull();
    expect(auth.read(bearer(second))).toBe("dock");
  });

  it("keeps its keys and the dock key across a restart, in a file only the agent reads", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "crowdcue-studio-")), "studio.json");
    const { auth } = studio({ path });
    const mac = await device(1);
    const { nonce } = auth.challenge();
    const r = auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce), label: "MacBook" }, ORIGIN);
    const dock = auth.newDockKey();
    const after = studio({ path }).auth;
    expect(after.owners().map((o) => o.label)).toEqual(["MacBook"]);
    expect("token" in r && after.read(bearer(r.token))).toBe("owner");
    expect(after.read(bearer(dock))).toBe("dock");
    expect(JSON.parse(readFileSync(path, "utf8")).owners).toHaveLength(1);
  });

  it("signs in once per nonce: a signature can't be replayed", async () => {
    const { auth } = studio();
    const mac = await device(1);
    let { nonce } = auth.challenge();
    auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce), label: "MacBook" }, ORIGIN);
    // The nonce that registered the key can't sign in with it.
    expect(auth.signIn({ publicKey: mac.publicKey, nonce, signature: mac.sign(nonce) }, ORIGIN)).toEqual({ refused: "expired" });
    ({ nonce } = auth.challenge());
    const signed = { publicKey: mac.publicKey, nonce, signature: mac.sign(nonce) };
    expect("token" in auth.signIn(signed, ORIGIN)).toBe(true);
    expect(auth.signIn(signed, ORIGIN)).toEqual({ refused: "expired" });
    // A refused signature doesn't use the nonce up.
    ({ nonce } = auth.challenge());
    expect(auth.signIn({ publicKey: mac.publicKey, nonce, signature: (await device(2)).sign(nonce) }, ORIGIN)).toEqual({ refused: "bad_signature" });
    expect("token" in auth.signIn({ publicKey: mac.publicKey, nonce, signature: mac.sign(nonce) }, ORIGIN)).toBe(true);
  });

  it("a new setup code ends the sessions the old one opened, not a passkey's", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "crowdcue-studio-")), "studio.json");
    const { auth } = studio({ path });
    const mac = await device(1);
    const { nonce } = auth.challenge();
    const byKey = auth.addOwner({ setupCode: CODE, publicKey: mac.publicKey, nonce, signature: mac.sign(nonce), label: "MacBook" }, ORIGIN);
    const byCode = auth.signIn({ setupCode: CODE }, ORIGIN);
    if (!("token" in byKey) || !("token" in byCode)) throw new Error("no sessions");
    // A restart with the same code keeps both.
    const same = studio({ path }).auth;
    expect([same.read(bearer(byKey.token)), same.read(bearer(byCode.token))]).toEqual(["owner", "owner"]);
    // The streamer changes the code (it leaked): the code's sessions end; the passkey's don't.
    const changed = studio({ path, setupCode: "a-brand-new-code-0123456789" }).auth;
    expect(changed.read(bearer(byCode.token))).toBeNull();
    expect(changed.read(bearer(byKey.token))).toBe("owner");
  });

  it("a new studio file ends every session and dock key, even with the same seed and code", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "crowdcue-studio-")), "studio.json");
    const { auth } = studio({ path });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const byCode = auth.signIn({ setupCode: CODE }, ORIGIN);
    const dock = auth.dockKey();
    if (!("token" in byCode)) throw new Error("no session");
    rmSync(path);
    const fresh = studio({ path }).auth;
    expect(fresh.read(bearer(byCode.token))).toBeNull();
    expect(fresh.read(bearer(dock))).toBeNull();
    expect(fresh.dockKey()).not.toBe(dock);
  });

  it("turns away sign-ins past the limit for a minute", () => {
    const { auth, clock } = studio({ attemptsPerMinute: 3 });
    for (let i = 0; i < 3; i++) expect(auth.signIn({ setupCode: "guess" }, ORIGIN)).toEqual({ refused: "bad_code" });
    expect(auth.signIn({ setupCode: CODE }, ORIGIN)).toEqual({ refused: "too_many" });
    clock.t += 60_001;
    expect("token" in auth.signIn({ setupCode: CODE }, ORIGIN)).toBe(true);
  });
});

describe("the fired log", () => {
  it("keeps one CSV line per charged tap, quoting what needs it, across restarts", () => {
    const path = join(mkdtempSync(join(tmpdir(), "crowdcue-fired-")), "fired.csv");
    new FiredLog(path).add({ at: Date.UTC(2026, 11, 15, 20, 0, 5), effectId: "wave", effect: "Wave", price: "0.1", unit: "CKB", hash: `0x${"aa".repeat(32)}` });
    new FiredLog(path).add({ at: Date.UTC(2026, 11, 15, 20, 1, 0), effectId: "shout", effect: 'Shout, "loud"', price: "0.2", unit: "CKB", hash: `0x${"bb".repeat(32)}`, viewer: "mira" });
    expect(readFileSync(path, "utf8")).toBe(
      `${FIRED_LOG_HEADER}\n2026-12-15T20:00:05.000Z,wave,Wave,0.1,CKB,0x${"aa".repeat(32)},\n2026-12-15T20:01:00.000Z,shout,"Shout, ""loud""",0.2,CKB,0x${"bb".repeat(32)},mira\n`,
    );
  });
  it("gives one stream's taps, whole even when a quoted field holds a line break", () => {
    const log = new FiredLog(null);
    const at = (m: number) => Date.UTC(2026, 11, 15, 20, m);
    const tap = (m: number, viewer?: string) => log.add({ at: at(m), effectId: "wave", effect: "Wave", price: "0.1", unit: "CKB", hash: `0x${String(m).padStart(2, "0").repeat(32)}`, ...(viewer ? { viewer } : {}) });
    tap(1);
    tap(10, 'two\nlines "and quotes"');
    tap(20, "2026-12-15T20:30:00.000Z,fake");
    tap(40);
    const lines = (since: number, until?: number) => log.readBetween(since, until).trim().split("\n");
    expect(lines(at(5), at(30))).toEqual([
      FIRED_LOG_HEADER,
      `2026-12-15T20:10:00.000Z,wave,Wave,0.1,CKB,0x${"10".repeat(32)},"two`,
      `lines ""and quotes"""`,
      `2026-12-15T20:20:00.000Z,wave,Wave,0.1,CKB,0x${"20".repeat(32)},"2026-12-15T20:30:00.000Z,fake"`,
    ]);
    expect(lines(at(30))).toEqual([FIRED_LOG_HEADER, `2026-12-15T20:40:00.000Z,wave,Wave,0.1,CKB,0x${"40".repeat(32)},`]);
    expect(lines(at(50))).toEqual([FIRED_LOG_HEADER]);
  });
});
