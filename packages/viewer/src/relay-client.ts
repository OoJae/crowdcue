import {
  ApiError,
  ElsewhereClosed,
  FundingGrant,
  FundingSigned,
  GoalLog,
  GoalsList,
  LinkCode,
  LinkStatus,
  PledgeGrant,
  type PledgeRequest,
  PledgeStatus,
  PresenceAck,
  SponsoredTap,
  StreamerInfo,
  TapAbandoned,
  TapGrant,
  type TapRequest,
  TapStatus,
  ViewerAccount,
  ViewerChallenge,
  ViewerElsewhere,
  ViewerNodeConfig,
  ViewerRegistered,
  ViewerSession,
  type ViewerSessionRequest,
} from "@crowdcue/protocol";
import type { z } from "zod";

/** The relay said no, or couldn't be reached (`status` 0). */
export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly api: ApiError,
  ) {
    super(`relay: ${api.error}${api.message ? `: ${api.message}` : ""}`);
    this.name = "RelayError";
  }
}

const SIGN_TIMEOUT_MS = 45_000;
/**
 * A call that got no answer at all (the connection was refused or reset, say by a server whose
 * listen queue was full during a burst) is made once more after this long, plus up to as much
 * again at random so a crowd doesn't come back in step.
 */
const RETRY_AFTER_MS = 150;

/** Whether a call is worth repeating once when no answer came back. Only calls that change nothing, or whose repeat moves no money. */
type Repeat = "once" | "never";

/** The pay page's HTTP calls to the relay. Every answer is checked against the protocol's schemas. */
export class RelayClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  private readonly retryAfterMs: number;
  /** Calls that got no answer the first time and were made again. */
  retries = 0;

  constructor(baseUrl: string, opts: { fetch?: typeof fetch; timeoutMs?: number; retryAfterMs?: number } = {}) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? ((...a) => fetch(...a));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.retryAfterMs = opts.retryAfterMs ?? RETRY_AFTER_MS;
  }

  private send(path: string, body: unknown, token: string | undefined, timeoutMs: number): Promise<Response> {
    return this.fetchImpl(this.base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async call<T extends z.ZodTypeAny>(
    schema: T,
    path: string,
    body?: unknown,
    token?: string,
    timeoutMs = this.timeoutMs,
    repeat: Repeat = body === undefined ? "once" : "never",
  ): Promise<z.infer<T>> {
    let res: Response;
    try {
      res = await this.send(path, body, token, timeoutMs);
    } catch (first) {
      // A timeout means the relay may still be working on it: only a call that got nothing back is repeated.
      const timedOut = first instanceof Error && (first.name === "TimeoutError" || first.name === "AbortError");
      if (repeat === "never" || timedOut) throw unreachable(first);
      await new Promise((r) => setTimeout(r, this.retryAfterMs * (1 + Math.random())));
      this.retries++;
      try {
        res = await this.send(path, body, token, timeoutMs);
      } catch (second) {
        throw unreachable(second);
      }
    }
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const api = ApiError.safeParse(json);
      throw new RelayError(res.status, api.success ? api.data : { error: "internal", message: `HTTP ${res.status}` });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new RelayError(res.status, { error: "internal", message: "the relay's answer didn't match the protocol" });
    return parsed.data;
  }

  streamer = (slug: string) => this.call(StreamerInfo, `/api/s/${encodeURIComponent(slug)}`);
  /**
   * With the viewer's session token, the tap carries the chat name they linked for this streamer.
   * Repeated once if nothing came back: at worst the relay handed out an invoice nobody pays, which
   * expires, and no money moves until the viewer pays one.
   */
  tap = (slug: string, req: TapRequest, token?: string) => this.call(TapGrant, `/api/s/${encodeURIComponent(slug)}/taps`, req, token, undefined, "once");
  tapStatus = (hash: string) => this.call(TapStatus, `/api/taps/${hash}`);
  abandon = (hash: string) => this.call(TapAbandoned, `/api/taps/${hash}/abandon`, {}, undefined, undefined, "once");
  /** Open goals and votes, and the ones that ended lately. */
  goals = (slug: string) => this.call(GoalsList, `/api/s/${encodeURIComponent(slug)}/goals`);
  /** One ended goal's public record: the streamer's signed outcome and the hub's signed count. */
  goalLog = (slug: string, goalId: string) => this.call(GoalLog, `/api/s/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}/log`);
  pledge = (slug: string, goalId: string, req: PledgeRequest) =>
    this.call(PledgeGrant, `/api/s/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}/pledges`, req, undefined, undefined, "once");
  /** Where a goal's public record is, for a link anyone can open. */
  goalLogUrl = (slug: string, goalId: string) => `${this.base}/api/s/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}/log`;
  /** The page that checks that record for anyone, with no wallet. */
  goalProofUrl = (slug: string, goalId: string) => `${this.base}/s/${encodeURIComponent(slug)}/goal/${encodeURIComponent(goalId)}`;
  pledgeStatus = (hash: string) => this.call(PledgeStatus, `/api/pledges/${hash}`);
  abandonPledge = (hash: string) => this.call(TapAbandoned, `/api/pledges/${hash}/abandon`, {}, undefined, undefined, "once");
  registerViewer = (pubkey: string) => this.call(ViewerRegistered, "/api/viewers", { pubkey });
  /** What this deployment's browser nodes are started with. */
  nodeConfig = () => this.call(ViewerNodeConfig, "/api/node");

  // ---- Signed in (see RelaySession, which keeps the token) ---------------------------------------
  challenge = () => this.call(ViewerChallenge, "/api/viewers/challenge", {});
  session = (req: ViewerSessionRequest) => this.call(ViewerSession, "/api/viewers/session", req);
  me = (token: string) => this.call(ViewerAccount, "/api/viewers/me", undefined, token);
  /** Whether this page is on screen (see ViewerPresence). */
  presence = (visible: boolean, token: string) => this.call(PresenceAck, "/api/viewers/presence", { visible }, token, undefined, "once");
  /** A tap the hub pays for. It ends at `tapStatus` like any other. */
  sponsoredTap = (slug: string, effectId: string, token: string) => this.call(SponsoredTap, `/api/s/${encodeURIComponent(slug)}/sponsored`, { effectId }, token);
  /** A treasury-funded channel: in CKB, or in the relay's token (ViewerAccount.fundingToken). */
  funding = (token: string, asset: "ckb" | "udt" = "ckb") => this.call(FundingGrant, "/api/viewers/funding", asset === "udt" ? { asset } : {}, token);
  /** The hub's channels with this wallet's other devices. */
  elsewhere = (token: string) => this.call(ViewerElsewhere, "/api/viewers/elsewhere", undefined, token);
  /** The hub closes one of them; the money goes to this wallet's own address. */
  closeElsewhere = (channelId: string, token: string) => this.call(ElsewhereClosed, "/api/viewers/elsewhere/close", { channelId }, token, undefined, "once");
  /** The chat name this viewer linked for a streamer, and their claim code if one is outstanding. */
  linkStatus = (slug: string, token: string) => this.call(LinkStatus, `/api/s/${encodeURIComponent(slug)}/link`, undefined, token);
  /** A claim code to type in the streamer's chat (`!cue CODE`). */
  linkCode = (slug: string, token: string) => this.call(LinkCode, `/api/s/${encodeURIComponent(slug)}/link`, {}, token);
  unlink = (slug: string, token: string) => this.call(LinkStatus, `/api/s/${encodeURIComponent(slug)}/link/forget`, {}, token);
  /** The relay checks the transaction against the chain before signing, which can take a while on a public node. */
  signFunding = (grantId: string, req: { channelId: string; tx: unknown }, token: string) =>
    this.call(FundingSigned, `/api/viewers/funding/${encodeURIComponent(grantId)}/sign`, req, token, Math.max(this.timeoutMs, SIGN_TIMEOUT_MS));
}

function unreachable(e: unknown): RelayError {
  return new RelayError(0, { error: "internal", message: e instanceof Error ? e.message : String(e) });
}
