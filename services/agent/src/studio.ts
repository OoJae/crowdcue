/**
 * The streamer's studio, served by their own cue agent: who may use it, and the log it offers.
 *
 * Signing in. The agent's control token doubles as the setup code: whoever holds it (it is in the
 * agent's config) may register a studio key, the one their passkey derives on the studio's site
 * (`deriveStudioKey`). After that, a passkey on any of the streamer's devices signs in by signing a
 * nonce the agent made up, with no code; each nonce signs in once. The setup code also signs in by
 * itself, for a browser without passkey PRF. A session is a token the agent sealed with its own
 * secret; nothing is kept per session. Removing a key ends that key's sessions at once, changing the
 * setup code ends the sessions it opened, and deleting the studio's file ends every session and
 * dock key (each names the file's random id).
 *
 * The OBS dock. Browser docks in OBS can't use passkeys, so the dock gets its own key in its URL's
 * fragment: it may see the live view and approve, skip and run goals, but not manage keys or read
 * the dock key itself. Making a new dock key ends the old one.
 *
 * The fired log. One CSV line per charged tap, kept for good in the data folder: when it fired,
 * which effect, the price and the payment hash. Next to a VOD's start time it says which moment
 * each paid effect was.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type StudioChallenge, verifyStudioAuth } from "@crowdcue/keys";

export interface StudioOwner {
  /** The studio key's compressed public key, 0x hex. */
  publicKey: string;
  /** What the streamer called the device, e.g. "MacBook". */
  label: string;
  addedAt: number;
}

interface Stored {
  v: 1;
  /** Made with the file. Every session and dock key names it, so a new file ends them all. */
  id: string;
  owners: StudioOwner[];
  /** Bumped to end every dock URL handed out so far. */
  dockGeneration: number;
}

export type StudioRole = "owner" | "dock";

export type StudioRefusal = "bad_code" | "bad_signature" | "expired" | "unknown_key" | "bad_request" | "too_many";

const b64 = (b: Buffer) => b.toString("base64url");
const PUBKEY = /^0x0[23][0-9a-f]{64}$/;

export class StudioAuth {
  private stored: Stored;
  /** Sign-in attempts in the last minute, for the code and for signatures. */
  private attempts: number[] = [];
  /** Nonces already signed in with, until they expire: a signature can't be replayed. */
  private readonly usedNonces = new Map<string, number>();
  /** Names the setup code in the sessions it opens, so a new code ends them. */
  private readonly codeSubject: string;

  constructor(
    private readonly d: {
      /** Where the owners are kept (JSON). Null keeps them in memory (tests). */
      path: string | null;
      /** Seals nonces and sessions. Derived from the agent's seed, so a restart keeps sessions. */
      secret: Buffer;
      setupCode: string;
      slug: string;
      node: string;
      now?: () => number;
      nonceTtlMs?: number;
      sessionTtlMs?: number;
      /** Sign-in attempts allowed per minute, across everyone. */
      attemptsPerMinute?: number;
    },
  ) {
    const raw = d.path && existsSync(d.path) ? (JSON.parse(readFileSync(d.path, "utf8")) as Partial<Stored>) : null;
    this.stored = {
      v: 1,
      id: typeof raw?.id === "string" && /^[\w-]{8,}$/.test(raw.id) ? raw.id : b64(randomBytes(12)),
      owners: Array.isArray(raw?.owners) ? raw.owners : [],
      dockGeneration: raw?.dockGeneration ?? 1,
    };
    // The id must outlive a restart, or a restart would sign everyone out.
    if (raw?.id !== this.stored.id) this.save();
    this.codeSubject = `code-${this.mac("code", d.setupCode)}`;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private save(): void {
    if (!this.d.path) return;
    mkdirSync(dirname(this.d.path), { recursive: true });
    const tmp = `${this.d.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.stored, null, 2), { mode: 0o600 });
    renameSync(tmp, this.d.path);
  }

  private mac(kind: string, body: string): string {
    return b64(createHmac("sha256", this.d.secret).update(`studio ${kind}\n${body}`).digest().subarray(0, 18));
  }

  private seal(kind: string, body: string): string {
    return `${body}.${this.mac(kind, body)}`;
  }

  private open(kind: string, sealed: string): string | null {
    const at = sealed.lastIndexOf(".");
    if (at < 1) return null;
    const body = sealed.slice(0, at);
    const given = Buffer.from(sealed.slice(at + 1));
    const want = Buffer.from(this.mac(kind, body));
    return given.length === want.length && timingSafeEqual(given, want) ? body : null;
  }

  /** False once too many sign-ins were tried in the last minute (a guessed code, a replayed nonce). */
  private allowAttempt(): boolean {
    const now = this.now();
    this.attempts = this.attempts.filter((t) => now - t < 60_000);
    if (this.attempts.length >= (this.d.attemptsPerMinute ?? 30)) return false;
    this.attempts.push(now);
    return true;
  }

  private codeOk(code: unknown): boolean {
    if (typeof code !== "string") return false;
    const a = Buffer.from(code.trim());
    const b = Buffer.from(this.d.setupCode);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  owners(): StudioOwner[] {
    return this.stored.owners.map((o) => ({ ...o }));
  }

  /** What a signed-out studio page may know: who this is, and whether a key is registered yet. */
  hello(): { slug: string; node: string; hasOwner: boolean } {
    return { slug: this.d.slug, node: this.d.node, hasOwner: this.stored.owners.length > 0 };
  }

  challenge(): { nonce: string; expiresAt: number } {
    const expiresAt = this.now() + (this.d.nonceTtlMs ?? 120_000);
    return { nonce: this.seal("nonce", `${expiresAt.toString(36)}.${b64(randomBytes(12))}`), expiresAt };
  }

  private signedBy(req: { publicKey?: unknown; nonce?: unknown; signature?: unknown }, origin: string): StudioRefusal | null {
    if (typeof req.publicKey !== "string" || !PUBKEY.test(req.publicKey) || typeof req.nonce !== "string" || typeof req.signature !== "string") return "bad_request";
    const body = this.open("nonce", req.nonce);
    const expiresAt = body ? Number.parseInt(body.split(".")[0] ?? "", 36) : Number.NaN;
    if (!body || !Number.isFinite(expiresAt)) return "bad_signature";
    const now = this.now();
    if (expiresAt < now) return "expired";
    const c: StudioChallenge = { slug: this.d.slug, node: this.d.node, origin, nonce: req.nonce };
    if (!verifyStudioAuth(req.publicKey, c, req.signature)) return "bad_signature";
    for (const [n, at] of this.usedNonces) if (at < now) this.usedNonces.delete(n);
    if (this.usedNonces.has(req.nonce)) return "expired";
    this.usedNonces.set(req.nonce, expiresAt);
    return null;
  }

  private session(subject: string): { token: string; expiresAt: number } {
    const expiresAt = this.now() + (this.d.sessionTtlMs ?? 30 * 24 * 3600_000);
    return { token: this.seal("session", `${this.stored.id}.${subject}.${expiresAt.toString(36)}`), expiresAt };
  }

  /**
   * Registers a studio key: the first device, or another one. Needs the setup code (or a signed-in
   * owner: `byOwner`) and a signature by the key over a fresh nonce, made on `origin` (the
   * request's Origin header).
   */
  addOwner(req: { setupCode?: unknown; publicKey?: unknown; nonce?: unknown; signature?: unknown; label?: unknown }, origin: string, byOwner = false): { token: string; expiresAt: number } | { refused: StudioRefusal } {
    if (!this.allowAttempt()) return { refused: "too_many" };
    if (!byOwner && !this.codeOk(req.setupCode)) return { refused: "bad_code" };
    const why = this.signedBy(req, origin);
    if (why) return { refused: why };
    const publicKey = req.publicKey as string;
    const label = typeof req.label === "string" && req.label.trim() ? req.label.trim().slice(0, 40) : "Passkey";
    if (!this.stored.owners.some((o) => o.publicKey === publicKey)) {
      if (this.stored.owners.length >= 20) return { refused: "too_many" };
      this.stored.owners.push({ publicKey, label, addedAt: this.now() });
      this.save();
    }
    return this.session(publicKey);
  }

  /** Signs in with a registered key's signature, or with the setup code alone. */
  signIn(req: { setupCode?: unknown; publicKey?: unknown; nonce?: unknown; signature?: unknown }, origin: string): { token: string; expiresAt: number } | { refused: StudioRefusal } {
    if (!this.allowAttempt()) return { refused: "too_many" };
    if (req.setupCode !== undefined) return this.codeOk(req.setupCode) ? this.session(this.codeSubject) : { refused: "bad_code" };
    const why = this.signedBy(req, origin);
    if (why) return { refused: why };
    if (!this.stored.owners.some((o) => o.publicKey === req.publicKey)) return { refused: "unknown_key" };
    return this.session(req.publicKey as string);
  }

  /** Removes a key: its sessions end at once. */
  removeOwner(publicKey: string): boolean {
    const before = this.stored.owners.length;
    this.stored.owners = this.stored.owners.filter((o) => o.publicKey !== publicKey);
    if (this.stored.owners.length === before) return false;
    this.save();
    return true;
  }

  /** The OBS dock's key, for its URL's fragment. */
  dockKey(): string {
    return this.seal("dock", this.dockBody());
  }

  private dockBody(): string {
    return `dock.${this.stored.id}.${this.stored.dockGeneration}`;
  }

  /** Ends every dock URL handed out so far; returns the new key. */
  newDockKey(): string {
    this.stored.dockGeneration++;
    this.save();
    return this.dockKey();
  }

  /** Who an `Authorization: Bearer …` header belongs to, or null. */
  read(header: string | undefined): StudioRole | null {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    if (!m) return null;
    const token = m[1]!;
    if (this.open("dock", token) === this.dockBody()) return "dock";
    const body = this.open("session", token);
    if (!body) return null;
    const [id, subject, exp, ...rest] = body.split(".");
    const expiresAt = Number.parseInt(exp ?? "", 36);
    if (rest.length || id !== this.stored.id || !subject || !Number.isFinite(expiresAt) || expiresAt < this.now()) return null;
    if (subject !== this.codeSubject && !this.stored.owners.some((o) => o.publicKey === subject)) return null;
    return "owner";
  }
}

/** A field for the fired log: quoted when it holds a comma, quote or line break. */
const csv = (v: string): string => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export const FIRED_LOG_HEADER = "fired_at,effect_id,effect,price,unit,payment_hash,viewer";

/** One CSV line per charged tap, appended for good. */
export class FiredLog {
  constructor(private readonly path: string | null) {
    if (path && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${FIRED_LOG_HEADER}\n`);
    }
  }

  private lines: string[] = [FIRED_LOG_HEADER];

  add(e: { at: number; effectId: string; effect: string; price: string; unit: string; hash: string; viewer?: string }): void {
    const line = [new Date(e.at).toISOString(), e.effectId, csv(e.effect), e.price, e.unit, e.hash, csv(e.viewer ?? "")].join(",");
    if (this.path) appendFileSync(this.path, `${line}\n`);
    else this.lines.push(line);
  }

  read(): string {
    return this.path ? readFileSync(this.path, "utf8") : `${this.lines.join("\n")}\n`;
  }

  /** The log with only the taps charged from `since` to `until` (one stream's). A quoted field may hold a line break. */
  readBetween(since: number, until = Number.POSITIVE_INFINITY): string {
    const out = [FIRED_LOG_HEADER];
    let record = "";
    let quotes = 0;
    let header = true;
    for (const line of this.read().split("\n")) {
      record = record ? `${record}\n${line}` : line;
      quotes += line.split('"').length - 1;
      if (quotes % 2) continue;
      if (header) header = false;
      else if (record) {
        const at = Date.parse(record.slice(0, record.indexOf(",")));
        if (at >= since && at <= until) out.push(record);
      }
      record = "";
      quotes = 0;
    }
    return `${out.join("\n")}\n`;
  }
}
