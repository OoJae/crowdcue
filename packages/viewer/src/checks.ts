import { type CkbInvoice, type Script, fromHex, invoiceAllowsTrampoline, invoiceAttr, invoiceExpiresAt, invoicePayee, invoiceUdtScript, scriptToMolecule } from "@crowdcue/fiber-rpc";
import type { GoalView, PledgeGrant, PublicEffect, StreamerInfo, TapGrant } from "@crowdcue/protocol";

/** The most the hub may take, whatever the relay says: 10%. The agreed fee is 5%. */
export const MAX_HUB_FEE_MILLIONTHS = 100_000;
/** Don't start paying an invoice that expires sooner than this. */
export const MIN_INVOICE_LIFE_MS = 30_000;

/** The hub's fee on `amount`, rounded up. Equal to `trampolineHubFee` when the rate is 5%. */
export function hubFee(amount: bigint, feeMillionths: number): bigint {
  return (amount * BigInt(feeMillionths) + 999_999n) / 1_000_000n;
}

/**
 * Everything the viewer checks before paying, using only its own node's reading of the invoice.
 * The relay and the hub are not trusted here: a wrong payee, price, fee or hash is refused.
 *
 * `streamerKey` is the node key this viewer pinned for the streamer, `effect` is what the page
 * showed when the viewer tapped. Returns the problems found; an empty list means pay.
 */
export function checkGrant(a: { grant: TapGrant; invoice: CkbInvoice; streamerKey: string; effect: PublicEffect; info: Pick<StreamerInfo, "asset" | "hubFeeMillionths">; now: number }): string[] {
  const problems = checkInvoice({ hash: a.grant.hash, fee: a.grant.fee, shown: BigInt(a.effect.price), relayAmount: a.grant.amount, invoice: a.invoice, streamerKey: a.streamerKey, info: a.info, now: a.now });
  if (a.grant.effectId !== a.effect.id) problems.push("the relay answered for a different effect");
  return problems;
}

/** A pledge invoice may stay payable this long after its goal ends, and no longer (the agent asks for 2 min). */
export const MAX_PLEDGE_INVOICE_AFTER_END_MS = 10 * 60_000;

/**
 * The same checks for a pledge, plus: it is for the goal and option the viewer picked, for the
 * amount they chose, and the invoice stops being payable soon after the goal ends. An invoice
 * that stayed payable for longer wouldn't be this goal's pledge.
 */
export function checkPledgeGrant(a: { grant: PledgeGrant; invoice: CkbInvoice; streamerKey: string; goal: Pick<GoalView, "id" | "endsAt" | "options">; optionId: string; amount: bigint; info: Pick<StreamerInfo, "asset" | "hubFeeMillionths">; now: number }): string[] {
  const { grant, goal } = a;
  // A pledge made in a goal's last seconds is still worth sending; its invoice outlives the goal by 2 min.
  const problems = checkInvoice({ hash: grant.hash, fee: grant.fee, shown: a.amount, relayAmount: grant.amount, invoice: a.invoice, streamerKey: a.streamerKey, info: a.info, now: a.now, minLifeMs: 10_000 });
  if (grant.goalId !== goal.id) problems.push("the relay answered for a different goal");
  if (grant.optionId !== a.optionId || !goal.options.some((o) => o.id === a.optionId)) problems.push("the relay answered for a different option");
  if (invoiceExpiresAt(a.invoice) > goal.endsAt + MAX_PLEDGE_INVOICE_AFTER_END_MS) problems.push("the invoice stays payable long after the goal ends");
  return problems;
}

function checkInvoice(a: { hash: string; fee: string; shown: bigint; relayAmount: string; invoice: CkbInvoice; streamerKey: string; info: Pick<StreamerInfo, "asset" | "hubFeeMillionths">; now: number; minLifeMs?: number }): string[] {
  const problems: string[] = [];
  const { invoice, info, shown } = a;

  if (invoice.data.payment_hash !== a.hash) problems.push("the invoice's hash isn't the one the relay named");
  if (invoicePayee(invoice) !== a.streamerKey) problems.push("the invoice doesn't pay this streamer's node");
  if (invoice.amount === null || invoice.amount === undefined) problems.push("the invoice has no amount");
  else if (fromHex(invoice.amount) !== shown) problems.push(`the invoice asks for ${fromHex(invoice.amount)}, the page showed ${shown}`);
  if (BigInt(a.relayAmount) !== shown) problems.push("the relay's amount isn't the price shown");

  if (info.hubFeeMillionths > MAX_HUB_FEE_MILLIONTHS) problems.push(`the hub's fee (${info.hubFeeMillionths / 10_000}%) is above the ${MAX_HUB_FEE_MILLIONTHS / 10_000}% this page allows`);
  if (BigInt(a.fee) !== hubFee(shown, info.hubFeeMillionths)) problems.push("the fee isn't the hub's published rate");

  // A hold invoice's receipt is the sha256 preimage; another algorithm would make the receipt unverifiable here.
  if (invoiceAttr<string>(invoice, "hash_algorithm") !== "sha256") problems.push("the invoice doesn't use sha256");
  if (!invoiceAllowsTrampoline(invoice)) problems.push("the invoice can't be paid through the hub");

  const udt = invoiceUdtScript(invoice);
  if (info.asset.kind === "ckb" && udt) problems.push("the invoice is in a token, the page showed CKB");
  if (info.asset.kind === "udt" && udt !== scriptToMolecule(info.asset.script as Script)) problems.push("the invoice isn't in the token the page showed");

  const expiresAt = invoiceExpiresAt(invoice);
  if (expiresAt - a.now < (a.minLifeMs ?? MIN_INVOICE_LIFE_MS)) problems.push("the invoice has expired or is about to");
  return problems;
}
