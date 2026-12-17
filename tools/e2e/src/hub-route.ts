/**
 * The hub notices when fnn's payment history has written off its own channel to a streamer, and
 * clears it, on a real local chain.
 *
 *   CROWDCUE_DEVNET=.devnet-b pnpm e2e:hub-route
 *
 * Uses the devnet's hub (H) and streamer (S) nodes and the ready channel H opened to S (any earlier
 * end-to-end run leaves one). Nothing else may be running against S: this script dials H back in
 * place of the cue agent. It:
 *   1. checks H can route to S: the relay's own Hub.checkRoute, a dry run of one of S's invoices;
 *   2. writes the channel off in H's history the way the fnn source says it happens: H pays one of
 *      S's invoices with less than it asks, S refuses it with FinalIncorrectTlcAmount, and fnn fails
 *      S's whole node in H's history at amount 0 (history.rs, fail_node);
 *   3. checks that H's dry run to S now finds no route, though the channel is ready and funded;
 *   4. lets Hub.checkRoute find it twice and drop S's node; dials H from S as the agent would;
 *   5. checks H can route to S again, and pays S for real over the same channel.
 * Writes docs/m4/hub-route.json.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FiberRpc, fromHex, toHex } from "@crowdcue/fiber-rpc";
import { Hub, RelayConfig, memoryLogger } from "@crowdcue/relay";
import { CKB, ROOT, deployment, onTestnet } from "./stack.ts";

const OUT = join(ROOT, "docs/m4");
const PROBE = CKB / 10n; // 0.1 CKB, an effect's price
type Hash = `0x${string}`;

interface Check { name: string; ok: boolean; detail?: unknown }
const result: { startedAt: string; chain: string; checks: Check[]; timings: Record<string, number>; errors: Record<string, string | null>; error?: string; durationMs?: number; pass?: boolean } = {
  startedAt: new Date().toISOString(),
  chain: "devnet",
  checks: [],
  timings: {},
  errors: {},
};
const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomHash = (): Hash => `0x${createHash("sha256").update(randomBytes(32)).digest("hex")}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function main(): Promise<void> {
  if (onTestnet()) throw new Error("run this on a local devnet (CROWDCUE_DEVNET=.devnet-b): it writes off, then restores, a real channel");
  const t0 = Date.now();
  const dep = deployment();
  const H = new FiberRpc(`http://127.0.0.1:${dep.nodes.hub!.rpc}`);
  const S = new FiberRpc(`http://127.0.0.1:${dep.nodes.streamer!.rpc}`);
  const [h, s] = await Promise.all([H.nodeInfo(), S.nodeInfo()]);
  const hubAddress = h.addresses.find((a) => !a.includes("/ws"));
  if (!hubAddress) throw new Error("the hub announces no TCP address to dial back");

  const channels = async () => (await H.listChannels({ pubkey: s.pubkey })).filter((c) => c.state.state_name === "ChannelReady" && !c.is_acceptor);
  const connected = async () => (await H.listPeers()).some((p) => p.pubkey === s.pubkey);
  if (!(await connected())) await S.connectPeer({ address: hubAddress });
  for (let i = 0; i < 20 && !(await channels()).length; i++) await sleep(500);
  const ready = await channels();
  if (!ready.some((c) => fromHex(c.local_balance) >= CKB)) throw new Error("the hub has no ready channel to the devnet's streamer with 1 CKB on its side; run an end-to-end run first (pnpm e2e:native)");

  const log = memoryLogger();
  const hub = new Hub({ rpc: H as never, config: RelayConfig.parse({}), log, udtAllowed: () => false });
  // The invoice the relay would check with: one of S's effect invoices (a hold invoice, as the agent makes them).
  const probeHash = randomHash();
  const probe = (await S.newInvoice({ amount: toHex(PROBE), currency: "Fibd", payment_hash: probeHash, hash_algorithm: "sha256", expiry: toHex(600), allow_trampoline_routing: true })).invoice_address;
  const ask = () => hub.checkRoute(s.pubkey, { invoice: probe, amount: PROBE });

  check("before: the hub can route to the streamer over its own channel (a dry run)", (await ask()) === "ok");

  // 2. One payment S refuses outright. Default hash algorithm, as H's payment uses: a mismatch is
  // refused as IncorrectOrUnknownPaymentDetails, which fnn's history counts as a success.
  const badHash = randomHash();
  await S.newInvoice({ amount: toHex(CKB), currency: "Fibd", payment_hash: badHash, expiry: toHex(600) });
  await H.sendPayment({ target_pubkey: s.pubkey as never, amount: toHex(CKB / 2n), payment_hash: badHash as never } as never);
  let bad = await H.getPayment(badHash as never);
  for (let i = 0; i < 40 && bad.status !== "Failed" && bad.status !== "Success"; i++) {
    await sleep(250);
    bad = await H.getPayment(badHash as never);
  }
  result.errors.refused = bad.failed_error ?? null;
  check("the streamer refused a payment of half what its invoice asks", bad.status === "Failed", { status: bad.status, error: bad.failed_error });

  // 3. Written off: the same channel, ready and funded, but no route.
  let dry: string | null = null;
  try {
    await H.sendPayment({ invoice: probe, dry_run: true } as never);
  } catch (e) {
    dry = message(e);
  }
  result.errors.dryRunAfter = dry;
  const still = await channels();
  check("after it, the hub's dry run to the streamer finds no route, though its channel is ready and funded", !!dry && /no path found|failed to build route/i.test(dry) && still.some((c) => fromHex(c.local_balance) >= PROBE), { error: dry, hubSide: still.map((c) => fromHex(c.local_balance).toString()) });

  // 4. The relay's check: two dry runs in a row, then it drops S's node.
  const first = await ask();
  const second = await ask();
  check("the relay's check found it twice and dropped the streamer's node", first === "failing" && second === "reset" && !(await connected()), { first, second, stats: { routeFailures: hub.stats().routeFailures, routeResets: hub.stats().routeResets } });

  const dropped = Date.now();
  // What HubLink does on S's side once it sees the hub gone.
  for (let i = 0; i < 40 && !(await connected()); i++) {
    await S.connectPeer({ address: hubAddress }).catch(() => undefined);
    await sleep(500);
  }
  for (let i = 0; i < 40 && !(await channels()).length; i++) await sleep(250);
  result.timings.backMs = Date.now() - dropped;
  check(`the streamer's node dialled back and the channel is ready again (${result.timings.backMs} ms)`, (await connected()) && (await channels()).length > 0);

  // 5. Routable again, and a real payment over the same channel.
  let after: string = "unknown";
  for (let i = 0; i < 20; i++) {
    after = await ask();
    if (after === "ok") break;
    await sleep(500);
  }
  check("the hub can route to the streamer again: fnn forgot the channel's history when it came back up", after === "ok", { after });
  const preimage = randomHash();
  const real = await S.newInvoice({ amount: toHex(CKB / 100n), currency: "Fibd", payment_preimage: preimage as never, expiry: toHex(600) });
  const paidHash = real.invoice.data.payment_hash as Hash;
  const sentAt = Date.now();
  await H.sendPayment({ invoice: real.invoice_address } as never);
  let paid = await H.getPayment(paidHash as never);
  for (let i = 0; i < 40 && paid.status !== "Success" && paid.status !== "Failed"; i++) {
    await sleep(250);
    paid = await H.getPayment(paidHash as never);
  }
  result.timings.paymentMs = Date.now() - sentAt;
  check("and a real payment from the hub to the streamer went through", paid.status === "Success", { status: paid.status, error: paid.failed_error, ms: result.timings.paymentMs });

  await S.cancelInvoice(probeHash as never).catch(() => undefined);
  await S.cancelInvoice(badHash as never).catch(() => undefined);
  result.durationMs = Date.now() - t0;
}

try {
  await main();
} catch (e) {
  result.error = message(e);
  console.error(result.error);
}
result.pass = !result.error && result.checks.length > 0 && result.checks.every((c) => c.ok);
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "hub-route.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(`${result.pass ? "PASS" : "FAIL"} ${result.checks.filter((c) => c.ok).length}/${result.checks.length}  docs/m4/hub-route.json`);
process.exit(result.pass ? 0 : 1);
