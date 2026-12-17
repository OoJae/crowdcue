import { describe, expect, it } from "vitest";
import { RelayClient, RelayError } from "../src/relay-client.js";

const VIEWER = `02${"11".repeat(32)}`;
const GRANT = {
  hash: `0x${"ab".repeat(32)}`,
  invoice: "fibt1...",
  effectId: "wave",
  amount: "100000000",
  fee: "5000000",
  expiresAt: 1_900_000_000_000,
};

/** A fetch that fails with a connection reset the first `failures` times, then answers. */
function flaky(failures: number, answer: unknown = GRANT, status = 200) {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)}`);
    if (calls.length <= failures) throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

describe("relay client: a call that got no answer", () => {
  it("makes a tap request once more, and the second answer counts", async () => {
    const f = flaky(1);
    const relay = new RelayClient("http://relay.test/", { fetch: f.impl, retryAfterMs: 1 });
    const grant = await relay.tap("demo", { effectId: "wave", viewer: VIEWER });
    expect(grant.hash).toBe(GRANT.hash);
    expect(f.calls).toEqual(["POST http://relay.test/api/s/demo/taps", "POST http://relay.test/api/s/demo/taps"]);
    expect(relay.retries).toBe(1);
  });

  it("gives up after the second try, as unreachable (status 0)", async () => {
    const f = flaky(2);
    const relay = new RelayClient("http://relay.test", { fetch: f.impl, retryAfterMs: 1 });
    const err = await relay.tap("demo", { effectId: "wave", viewer: VIEWER }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayError);
    expect((err as RelayError).status).toBe(0);
    expect((err as RelayError).api).toMatchObject({ error: "internal", message: "fetch failed" });
    expect(f.calls).toHaveLength(2);
  });

  it("repeats a read", async () => {
    const f = flaky(1, { pubkey: `0x02${"22".repeat(32)}`, registered: true });
    const relay = new RelayClient("http://relay.test", { fetch: f.impl, retryAfterMs: 1 });
    await relay.tapStatus(GRANT.hash).catch(() => undefined);
    expect(f.calls).toEqual([`GET http://relay.test/api/taps/${GRANT.hash}`, `GET http://relay.test/api/taps/${GRANT.hash}`]);
  });

  it("never repeats a call whose repeat could cost money or a grant", async () => {
    for (const call of [
      (r: RelayClient) => r.sponsoredTap("demo", "wave", "token"),
      (r: RelayClient) => r.funding("token"),
      (r: RelayClient) => r.signFunding("grant-1", { channelId: `0x${"cd".repeat(32)}`, tx: {} }, "token"),
    ]) {
      const f = flaky(1);
      const relay = new RelayClient("http://relay.test", { fetch: f.impl, retryAfterMs: 1 });
      const err = await call(relay).catch((e: unknown) => e);
      expect((err as RelayError).status).toBe(0);
      expect(f.calls).toHaveLength(1);
      expect(relay.retries).toBe(0);
    }
  });

  it("doesn't repeat a call that timed out, since the relay may still be working on it", async () => {
    const calls: string[] = [];
    const impl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as typeof fetch;
    const relay = new RelayClient("http://relay.test", { fetch: impl, retryAfterMs: 1 });
    const err = await relay.tap("demo", { effectId: "wave", viewer: VIEWER }).catch((e: unknown) => e);
    expect((err as RelayError).status).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("doesn't repeat a call the relay answered, even with an error", async () => {
    const f = flaky(0, { error: "busy" }, 503);
    const relay = new RelayClient("http://relay.test", { fetch: f.impl, retryAfterMs: 1 });
    const err = await relay.tap("demo", { effectId: "wave", viewer: VIEWER }).catch((e: unknown) => e);
    expect((err as RelayError).status).toBe(503);
    expect((err as RelayError).api.error).toBe("busy");
    expect(f.calls).toHaveLength(1);
  });
});
