import type { FiberRpc } from "./client.js";
import type { Channel, CkbInvoiceStatus, Hash256, PaymentResult, Pubkey } from "./types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

/** Poll until `fn` returns a non-undefined value. Fiber has no push events for browsers; native nodes poll too as a backstop. */
export async function pollUntil<T>(fn: () => Promise<T | undefined>, what: string, opts: PollOptions = {}): Promise<T> {
  const interval = opts.intervalMs ?? 250;
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

export function waitPayment(rpc: FiberRpc, hash: Hash256, opts?: PollOptions): Promise<PaymentResult> {
  return pollUntil(
    async () => {
      const p = await rpc.getPayment(hash);
      return p.status === "Success" || p.status === "Failed" ? p : undefined;
    },
    `payment ${hash}`,
    opts,
  );
}

export function waitInvoiceStatus(
  rpc: FiberRpc,
  hash: Hash256,
  statuses: CkbInvoiceStatus[],
  opts?: PollOptions,
): Promise<CkbInvoiceStatus> {
  return pollUntil(
    async () => {
      const r = await rpc.getInvoice(hash);
      return statuses.includes(r.status) ? r.status : undefined;
    },
    `invoice ${hash} in ${statuses.join("|")}`,
    opts,
  );
}

/** Wait for a ChannelReady channel with `peer` matching `pred`. */
export function waitChannelReady(
  rpc: FiberRpc,
  peer: Pubkey,
  pred: (c: Channel) => boolean = () => true,
  opts?: PollOptions,
): Promise<Channel> {
  return pollUntil(
    async () => {
      const chans = await rpc.listChannels({ pubkey: peer });
      return chans.find((c) => c.state.state_name === "ChannelReady" && pred(c));
    },
    `channel ready with ${peer}`,
    { intervalMs: 1000, timeoutMs: 180_000, ...opts },
  );
}
