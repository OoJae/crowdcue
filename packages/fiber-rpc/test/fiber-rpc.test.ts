import { describe, expect, it } from "vitest";
import {
  CROWDCUE,
  FiberRpc,
  acceptedByUs,
  FiberRpcError,
  FiberTransportError,
  bytesToHex,
  ckb,
  fromHex,
  hexToBytes,
  hoursMs,
  invoiceTerminal,
  invoiceUdtScript,
  scriptToMolecule,
  heldTlcs,
  liveTlcs,
  maxFeeForHubHop,
  trampolineHubFee,
  tlcPhase,
  toHex,
  invoiceAllowsTrampoline,
  invoiceExpiresAt,
  invoicePayee,
  type Htlc,
} from "../src/index.js";

describe("hex codecs", () => {
  it("round-trips bigint and number", () => {
    expect(toHex(0)).toBe("0x0");
    expect(toHex(255)).toBe("0xff");
    expect(fromHex("0xff")).toBe(255n);
    const big = 2n ** 100n + 7n;
    expect(fromHex(toHex(big))).toBe(big);
  });
  it("rejects bad input", () => {
    expect(() => toHex(-1)).toThrow();
    expect(() => toHex(2 ** 60)).toThrow(/unsafe/);
    expect(() => fromHex("123")).toThrow();
  });
  it("bytes <-> hex", () => {
    const b = new Uint8Array([0, 1, 254, 255]);
    expect(bytesToHex(b)).toBe("0x0001feff");
    expect(hexToBytes("0x0001feff")).toEqual(b);
  });
});

describe("pinned Crowdcue parameters match the verified spec (synthesis.md §2)", () => {
  it("expiries", () => {
    expect(CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA).toBe("0xdbba00");
    expect(CROWDCUE.PLEDGE_FINAL_EXPIRY_DELTA).toBe("0xa4cb80");
    expect(CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT).toBe("0x337f980");
    expect(CROWDCUE.PLEDGE_TLC_EXPIRY_LIMIT).toBe("0x3010b00");
    expect(CROWDCUE.EFFECT_INVOICE_EXPIRY_S).toBe("0x258");
    expect(fromHex(CROWDCUE.PLEDGE_FINAL_EXPIRY_DELTA)).toBeGreaterThanOrEqual(160n * 60n * 1000n); // >= 160 min
  });
  it("fees, caps, reserves", () => {
    expect(CROWDCUE.HUB_FEE_MILLIONTHS).toBe("0xc350");
    expect(CROWDCUE.MAX_FEE_RATE_PER_THOUSAND).toBe("0x3c");
    expect(CROWDCUE.VIEWER_MAX_TLC_IN_FLIGHT).toBe("0x14");
    expect(CROWDCUE.STREAMER_MAX_TLC_IN_FLIGHT).toBe("0x7d");
    expect(CROWDCUE.ACCEPT_CKB_FUNDING).toBe("0x2540be400");
    expect(ckb(100n)).toBe(10_000_000_000n);
    expect(hoursMs(4)).toBe(14_400_000n);
  });
  it("max fee for one 5% hub hop is ceil(5%)+1", () => {
    expect(maxFeeForHubHop(100n)).toBe(6n);
    expect(maxFeeForHubHop(101n)).toBe(7n); // ceil(5.05) = 6, +1
    expect(maxFeeForHubHop(1n)).toBe(2n);
    expect(maxFeeForHubHop(1_000_000n)).toBe(50_001n);
  });
  it("trampoline hub fee is exactly ceil(5%) (spike 9b: 50,000 ok, 49,999 FeeInsufficient)", () => {
    expect(trampolineHubFee(1_000_000n)).toBe(50_000n);
    expect(trampolineHubFee(100_000_000n)).toBe(5_000_000n);
    expect(trampolineHubFee(300_000_007n)).toBe(15_000_001n);
    expect(trampolineHubFee(1n)).toBe(1n);
    expect(CROWDCUE.TRAMPOLINE_TLC_EXPIRY_LIMIT).toBe("0x5265c00");
  });
});

describe("invoiceTerminal", () => {
  it.each([
    ["Invoice is already paid", "already_settled"],
    ["invoice can not be canceled, current status: Paid", "already_settled"],
    ["Invoice is already cancelled", "already_cancelled"],
    ["invoice can not be canceled, current status: Cancelled", "already_cancelled"],
    ["Invoice is still open", "not_received"],
    ["Invoice is already expired", "expired"],
    ["invoice can not be canceled because payment preimage already exists", "has_preimage"],
  ])("%s -> %s", (msg, kind) => {
    expect(invoiceTerminal(new FiberRpcError("settle_invoice", -32000, msg))).toBe(kind);
  });
  it("returns null for real failures", () => {
    expect(invoiceTerminal(new Error("connection refused"))).toBeNull();
  });
});

function mockFetch(handler: (body: any) => { status?: number; json?: unknown; delayMs?: number }) {
  const calls: any[] = [];
  let inflight = 0;
  let peak = 0;
  const f = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ body, headers: init.headers });
    inflight++;
    peak = Math.max(peak, inflight);
    const r = handler(body);
    await new Promise((res) => setTimeout(res, r.delayMs ?? 0));
    inflight--;
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls, peak: () => peak };
}

describe("FiberRpc", () => {
  it("wraps params in a one-element array and sends the bearer token", async () => {
    const m = mockFetch(() => ({ json: { jsonrpc: "2.0", id: 1, result: { channels: [] } } }));
    const rpc = new FiberRpc("http://x", { fetch: m.f, token: "tok" });
    await rpc.listChannels({ include_closed: true });
    expect(m.calls[0].body.method).toBe("list_channels");
    expect(m.calls[0].body.params).toEqual([{ include_closed: true }]);
    expect((m.calls[0].headers as Record<string, string>).authorization).toBe("Bearer tok");
    await rpc.nodeInfo();
    expect(m.calls[1].body.params).toEqual([]);
  });
  it("surfaces RPC errors with the message", async () => {
    const m = mockFetch(() => ({ json: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Invoice is still open" } } }));
    const rpc = new FiberRpc("http://x", { fetch: m.f });
    const err = await rpc.settleInvoice("0x" + "00".repeat(32) as any, "0x" + "11".repeat(32) as any).catch((e) => e);
    expect(err).toBeInstanceOf(FiberRpcError);
    expect(invoiceTerminal(err)).toBe("not_received");
  });
  it("marks 429 retryable", async () => {
    const m = mockFetch(() => ({ status: 429, json: {} }));
    const err = await new FiberRpc("http://x", { fetch: m.f }).nodeInfo().catch((e) => e);
    expect(err).toBeInstanceOf(FiberTransportError);
    expect(err.retryable).toBe(true);
  });
  it("never exceeds maxConcurrency", async () => {
    const m = mockFetch(() => ({ json: { result: null }, delayMs: 5 }));
    const rpc = new FiberRpc("http://x", { fetch: m.f, maxConcurrency: 3 });
    await Promise.all(Array.from({ length: 20 }, () => rpc.nodeInfo()));
    expect(m.peak()).toBeLessThanOrEqual(3);
    expect(m.calls).toHaveLength(20);
  });
});

describe("tlcPhase", () => {
  const h = (status: Htlc["status"]): Htlc => ({ id: "0x0", amount: "0x1", payment_hash: `0x${"00".repeat(32)}`, expiry: "0x0", status });
  it("classifies every v0.10.1 status", () => {
    expect(tlcPhase(h({ Outbound: "LocalAnnounced" }))).toBe("adding");
    expect(tlcPhase(h({ Outbound: "Committed" }))).toBe("held");
    expect(tlcPhase(h({ Outbound: "RemoteRemoved" }))).toBe("removing");
    expect(tlcPhase(h({ Outbound: "RemoveWaitPrevAck" }))).toBe("removing");
    expect(tlcPhase(h({ Outbound: "RemoveWaitAck" }))).toBe("removing");
    expect(tlcPhase(h({ Outbound: "RemoveAckConfirmed" }))).toBe("removed");
    expect(tlcPhase(h({ Inbound: "RemoteAnnounced" }))).toBe("adding");
    expect(tlcPhase(h({ Inbound: "AnnounceWaitPrevAck" }))).toBe("adding");
    expect(tlcPhase(h({ Inbound: "AnnounceWaitAck" }))).toBe("adding");
    expect(tlcPhase(h({ Inbound: "Committed" }))).toBe("held");
    expect(tlcPhase(h({ Inbound: "LocalRemoved" }))).toBe("removing");
    expect(tlcPhase(h({ Inbound: "RemoveAckConfirmed" }))).toBe("removed");
  });
  it("rejects unknown statuses", () => {
    expect(() => tlcPhase(h({ Inbound: "Bogus" } as never))).toThrow(/unknown TLC status/);
  });
  it("liveTlcs drops removed leftovers, heldTlcs keeps only Committed", () => {
    const c = { pending_tlcs: [h({ Inbound: "Committed" }), h({ Inbound: "RemoveAckConfirmed" }), h({ Inbound: "LocalRemoved" })] };
    expect(liveTlcs(c)).toHaveLength(2);
    expect(heldTlcs(c)).toHaveLength(1);
  });
});

describe("transport", () => {
  it("sends the [params] envelope and returns the result", async () => {
    const seen: Array<[string, unknown[]]> = [];
    const rpc = new FiberRpc("wasm://viewer", {
      transport: async (m, p) => {
        seen.push([m, p]);
        return { payment_hash: "0x01", status: "Inflight", fee: "0x0" };
      },
    });
    await rpc.nodeInfo();
    const r = await rpc.getPayment("0x01");
    expect(seen).toEqual([
      ["node_info", []],
      ["get_payment", [{ payment_hash: "0x01" }]],
    ]);
    expect(r.status).toBe("Inflight");
  });
  it("turns anything thrown into a FiberRpcError with the message", async () => {
    const rpc = new FiberRpc("wasm://viewer", {
      transport: async (m) => {
        if (m === "a") throw new Error("Invoice is already paid");
        throw "no path found";
      },
    });
    const a = await rpc.call("a").catch((e) => e);
    expect(a).toBeInstanceOf(FiberRpcError);
    expect(invoiceTerminal(a)).toBe("already_settled");
    const b = await rpc.call("b").catch((e) => e);
    expect((b as FiberRpcError).rpcMessage).toBe("no path found");
  });
});

describe("invoice attributes", () => {
  // Shape captured from fnn 0.10.1 new_invoice on the devnet.
  const invoice = {
    data: {
      timestamp: "0x1a2718afda6" as const,
      payment_hash: `0x${"12".repeat(32)}` as const,
      attrs: [
        { expiry_time: "0x258" },
        { feature: ["TRAMPOLINE_ROUTING_OPTIONAL"] },
        { final_htlc_minimum_expiry_delta: "0xdbba00" },
        { hash_algorithm: "sha256" },
        { payee_public_key: "029b07675dbebb37f917f90391bd6c2dd4614e13d34ac65c2b8f6481c7e7a5720a" },
      ],
    },
  };
  it("reads the payee, expiry and trampoline flag", () => {
    expect(invoicePayee(invoice)).toBe("029b07675dbebb37f917f90391bd6c2dd4614e13d34ac65c2b8f6481c7e7a5720a");
    expect(invoiceExpiresAt(invoice)).toBe(0x1a2718afda6 + 600_000);
    expect(invoiceAllowsTrampoline(invoice)).toBe(true);
  });
  it("treats an invoice with no expiry as never expiring, and reports missing attributes", () => {
    const bare = { data: { ...invoice.data, attrs: [] } };
    expect(invoiceExpiresAt(bare)).toBe(Number.POSITIVE_INFINITY);
    expect(invoicePayee(bare)).toBeUndefined();
    expect(invoiceAllowsTrampoline(bare)).toBe(false);
  });
});

describe("token invoices", () => {
  // Taken from a real fnn 0.10.1 invoice on the devnet.
  const script = { code_hash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95", hash_type: "data2", args: `0x${"ab".repeat(32)}` } as const;
  const encoded = `0x5500000010000000300000003100000050bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b950420000000${"ab".repeat(32)}`;

  it("encodes a script the way fnn writes udt_script", () => {
    expect(scriptToMolecule(script)).toBe(encoded);
    expect(scriptToMolecule({ ...script, hash_type: "type", args: "0x" })).toBe("0x35000000100000003000000031000000" + script.code_hash.slice(2) + "01" + "00000000");
  });

  it("reads the token from an invoice", () => {
    const data = { timestamp: "0x1" as const, payment_hash: `0x${"00".repeat(32)}` as const, attrs: [{ udt_script: encoded }] };
    expect(invoiceUdtScript({ data })).toBe(encoded);
    expect(invoiceUdtScript({ data: { ...data, attrs: [] } })).toBeUndefined();
  });
});

describe("acceptedByUs", () => {
  const s = (state_name: string, state_flags?: unknown) => ({ state: { state_name, state_flags } });
  it("is true for an open whose accept we sent, as fnn reports it under its new id", () => {
    expect(acceptedByUs(s("NegotiatingFunding", "INIT_SENT"))).toBe(true);
    expect(acceptedByUs(s("NegotiatingFunding", "OUR_INIT_SENT | THEIR_INIT_SENT"))).toBe(true);
    expect(acceptedByUs(s("NegotiatingFunding", "OUR_INIT_SENT"))).toBe(true);
  });
  it("is false for an open still waiting for our accept, and for any other state", () => {
    expect(acceptedByUs(s("NegotiatingFunding", "THEIR_INIT_SENT"))).toBe(false);
    expect(acceptedByUs(s("NegotiatingFunding"))).toBe(false);
    expect(acceptedByUs(s("NegotiatingFunding", "AWAITING_EXTERNAL_FUNDING"))).toBe(false);
    expect(acceptedByUs(s("ChannelReady", "INIT_SENT"))).toBe(false);
  });
});
