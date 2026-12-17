/**
 * Restart reconciliation prototype for the cue agent (S side).
 * fnn v0.10.1 has no list_invoices RPC, so the agent discovers held payments from the
 * pending TLCs on its own channels, then resolves each invoice: anything Received that the
 * agent has no live decision for is cancelled (released). This is what the agent must run on
 * every start, because S auto-fails a held TLC only ~60 s before H force-closes the channel.
 * Only inbound TLCs that are not already removed count: pending_tlcs also lists settled or
 * failed TLCs (RemoveAckConfirmed) until the channel's next commitment round.
 */
import { invoiceTerminal, tlcPhase, type Hex } from "@crowdcue/fiber-rpc";
import { loadNode } from "./devnet.js";

export async function reconcileStreamer(keep: (hash: Hex) => boolean = () => false) {
  const S = await loadNode("streamer");
  const channels = await S.rpc.listChannels();
  const hashes = new Set<Hex>();
  let removedLeftovers = 0;
  for (const c of channels)
    for (const t of c.pending_tlcs) {
      if (!("Inbound" in t.status)) continue;
      if (tlcPhase(t) === "removed") removedLeftovers++;
      else hashes.add(t.payment_hash);
    }
  const out = { pendingTlcHashes: hashes.size, removedLeftovers, cancelled: 0, alreadyFinal: 0, kept: 0, errors: [] as string[] };
  for (const h of hashes) {
    if (keep(h)) {
      out.kept++;
      continue;
    }
    try {
      const inv = await S.rpc.getInvoice(h);
      if (inv.status === "Received" || inv.status === "Open") {
        await S.rpc.cancelInvoice(h);
        out.cancelled++;
      } else out.alreadyFinal++;
    } catch (e) {
      if (invoiceTerminal(e)) out.alreadyFinal++;
      else out.errors.push(`${h}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(await reconcileStreamer(), null, 2));
}
