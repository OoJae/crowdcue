import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ChatPlatform } from "@crowdcue/protocol";

/**
 * OAuth's device flow (RFC 8628), as Twitch and Google run it: the agent asks for a code, the
 * streamer types it on the platform's own page on any device, and the agent polls until they have.
 * No redirect URL, so it works from a node with no public address of its own.
 */

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
}

export interface Tokens {
  access: string;
  /** Null if the platform gave none. */
  refresh: string | null;
  expiresAt: number;
}

export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
  }
}

const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

async function body(res: Response): Promise<Record<string, unknown>> {
  return ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
}

/** Twitch says what went wrong in `message`, Google in `error`. */
const errorOf = (b: Record<string, unknown>): string => String(b.error ?? b.message ?? "unknown").toLowerCase();

export async function startDevice(fetchFn: typeof fetch, url: string, fields: Record<string, string>, now: number): Promise<DeviceCode> {
  const res = await fetchFn(url, form(fields));
  const b = await body(res);
  if (!res.ok) throw new OAuthError(res.status, errorOf(b));
  return {
    deviceCode: String(b.device_code),
    userCode: String(b.user_code),
    // Google calls it verification_url.
    verificationUri: String(b.verification_uri ?? b.verification_url),
    expiresAt: now + Number(b.expires_in ?? 600) * 1000,
    intervalMs: Math.max(1, Number(b.interval ?? 5)) * 1000,
  };
}

export type DevicePoll = { tokens: Tokens } | { wait: "pending" | "slower" } | { failed: "denied" | "expired" | string };

export async function pollDevice(fetchFn: typeof fetch, url: string, fields: Record<string, string>, now: number): Promise<DevicePoll> {
  const res = await fetchFn(url, form({ ...fields, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }));
  const b = await body(res);
  if (res.ok) return { tokens: tokensOf(b, now) };
  const e = errorOf(b);
  if (e === "authorization_pending") return { wait: "pending" };
  if (e === "slow_down") return { wait: "slower" };
  if (e === "access_denied") return { failed: "denied" };
  if (e === "expired_token" || e.includes("invalid device code")) return { failed: "expired" };
  return { failed: e };
}

/** A new access token. "signed_out": the refresh token is no good, the streamer must connect again. */
export async function refreshTokens(fetchFn: typeof fetch, url: string, fields: Record<string, string>, refresh: string, now: number): Promise<Tokens | "signed_out"> {
  const res = await fetchFn(url, form({ ...fields, grant_type: "refresh_token", refresh_token: refresh }));
  const b = await body(res);
  if (res.ok) {
    const t = tokensOf(b, now);
    // Google keeps the refresh token it gave before; Twitch hands out a new one each time.
    return { ...t, refresh: t.refresh ?? refresh };
  }
  if (res.status === 400 || res.status === 401) return "signed_out";
  throw new OAuthError(res.status, errorOf(b));
}

function tokensOf(b: Record<string, unknown>, now: number): Tokens {
  if (typeof b.access_token !== "string") throw new OAuthError(200, "no access_token");
  return { access: b.access_token, refresh: typeof b.refresh_token === "string" ? b.refresh_token : null, expiresAt: now + Number(b.expires_in ?? 3600) * 1000 };
}

/** A platform account the agent may read and write chat with. */
export interface ChatAccount extends Tokens {
  /** The platform's id for the streamer's channel. */
  id: string;
  /** What the studio shows: the login or channel title. */
  name: string;
}

interface Stored {
  v: 1;
  accounts: Partial<Record<ChatPlatform, ChatAccount>>;
  /** YouTube API units used, by Pacific day (the quota resets at midnight there). */
  youtubeUnits?: { day: string; used: number };
  /** The streamer streams to Twitch and other platforms at once: only Twitch names show on stream. */
  simulcast?: boolean;
}

/**
 * The chat accounts' tokens, on the node's volume, readable by the agent's user only. They never
 * leave the node: the studio is told the account's name and nothing else.
 */
export class ChatStore {
  private data: Stored = { v: 1, accounts: {} };

  constructor(private readonly path: string) {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Stored>;
      this.data = { v: 1, accounts: raw.accounts ?? {}, ...(raw.youtubeUnits ? { youtubeUnits: raw.youtubeUnits } : {}), ...(raw.simulcast ? { simulcast: true } : {}) };
    }
  }

  account(platform: ChatPlatform): ChatAccount | null {
    return this.data.accounts[platform] ?? null;
  }

  setAccount(platform: ChatPlatform, account: ChatAccount | null): void {
    if (account) this.data.accounts[platform] = account;
    else delete this.data.accounts[platform];
    this.save();
  }

  youtubeUnits(day: string): number {
    return this.data.youtubeUnits?.day === day ? this.data.youtubeUnits.used : 0;
  }

  setYoutubeUnits(day: string, used: number): void {
    this.data.youtubeUnits = { day, used };
    this.save();
  }

  simulcast(): boolean {
    return this.data.simulcast === true;
  }

  setSimulcast(on: boolean): void {
    if (on) this.data.simulcast = true;
    else delete this.data.simulcast;
    this.save();
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

/** How a platform's chat is doing, for the studio. */
export type ChatState =
  /** No app is set up for this platform on this node. */
  | "unavailable"
  /** Not connected. */
  | "off"
  /** Waiting for the streamer to type the code on the platform's page. */
  | "authorizing"
  | "connecting"
  /** Reading chat. */
  | "listening"
  /** Connected, waiting for a live stream to read the chat of (YouTube). */
  | "waiting"
  /** The platform's daily allowance is used up; back after it resets (YouTube). */
  | "quota"
  | "error";

export interface ChatView {
  platform: ChatPlatform;
  state: ChatState;
  /** The connected account's name. */
  account: string | null;
  /** While authorizing: what to type, and where. */
  device: { userCode: string; verificationUri: string; expiresAt: number } | null;
  /** While authorizing on a platform that signs in by link (Kick): the page to open, and until when. */
  authorize?: { url: string; expiresAt: number } | null;
  problem: string | null;
}

/** One platform's chat, as the agent runs it. */
export interface ChatAdapter {
  readonly platform: ChatPlatform;
  view(): ChatView;
  /** True while chat messages are being read. */
  readonly listening: boolean;
  /** Picks up a stored account, if there is one. */
  start(): void;
  stop(): void;
  /** Starts signing in: the device flow, or (Kick) a link from the relay. */
  connect(): Promise<ChatView>;
  /** Forgets the account and stops reading. */
  disconnect(): Promise<ChatView>;
  /** Posts in the streamer's chat; `to` is the message being answered. */
  send(text: string, to?: { id: string }): Promise<boolean>;
}
