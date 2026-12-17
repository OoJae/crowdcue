/**
 * A goal's public proof page (/s/<slug>/goal/<id>): anyone can open it, with no wallet, and see the
 * streamer node's signed outcome checked against the hub's own signed count, in their browser.
 * Pledgers' receipts link here with their payment hashes in the #fragment (never sent to a server),
 * so their own pledges are picked out.
 */
import type { StreamerInfo } from "@crowdcue/protocol";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { money, shortHash } from "../format.js";
import { Wordmark } from "../ui/bits.js";
import { type Proof, hashesFromFragment, proveGoal } from "./check.js";
import "./proof.css";

const m = /^\/s\/([a-z0-9][a-z0-9-]{1,30}[a-z0-9])\/goal\/([a-z0-9][a-z0-9_-]{0,31})\/?$/.exec(location.pathname);
const slug = m?.[1] ?? null;
const goalId = m?.[2] ?? null;
const logUrl = slug && goalId ? `/api/s/${slug}/goals/${goalId}/log` : null;

type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "ok"; info: StreamerInfo; proof: Proof; chain: string | null };

const RESULT: Record<string, string> = { hit: "Reached", missed: "Missed", cancelled: "Cancelled" };
const when = (ms: number) => `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" }).format(ms)} UTC`;

async function load(): Promise<Loaded> {
  if (!slug || !goalId || !logUrl) return { state: "error", message: "This link doesn't name a streamer and a goal." };
  const [infoRes, logRes, statusRes] = await Promise.all([fetch(`/api/s/${slug}`), fetch(logUrl), fetch("/api/status").catch(() => null)]);
  if (infoRes.status === 404) return { state: "error", message: `There's no streamer called "${slug}" on this hub.` };
  if (logRes.status === 404) return { state: "error", message: "This goal's signed record isn't here. It may not have ended yet, or it is older than the 200 most recent goals the hub keeps for each streamer." };
  if (!infoRes.ok || !logRes.ok) return { state: "error", message: "The hub didn't answer properly. Try again in a moment." };
  const info = (await infoRes.json()) as StreamerInfo;
  const proof = proveGoal(await logRes.json(), info, hashesFromFragment(location.hash));
  if ("error" in proof) return { state: "error", message: proof.error };
  const chain = statusRes?.ok ? ((await statusRes.json()) as { chain?: string }).chain ?? null : null;
  return { state: "ok", info, proof, chain };
}

function Mark({ ok }: { ok: boolean | null }) {
  return (
    <span class={`mark ${ok === true ? "mark-ok" : ok === false ? "mark-bad" : "mark-none"}`} aria-label={ok === true ? "passed" : ok === false ? "failed" : "not available"}>
      {ok === true ? "✓" : ok === false ? "✗" : "–"}
    </span>
  );
}

function ProofView({ info, proof, chain }: { info: StreamerInfo; proof: Proof; chain: string | null }) {
  const { record } = proof.log;
  const unit = info.asset;
  const label = (option: string) => record.goal.options.find((o) => o.id === option)?.label ?? option;
  const charged = record.pledges.filter((p) => p.outcome === "settled").reduce((s, p) => s + BigInt(p.amount), 0n);
  const mine = new Set(proof.mine.map((p) => p.hash));
  return (
    <>
      <h1>{record.goal.title}</h1>
      <p class="lede">
        {info.name}'s {record.goal.kind === "vote" ? "vote" : record.goal.mode === "all_pay" ? "all-pay goal" : "refundable goal"}
        {record.goal.target ? `, target ${money(record.goal.target, unit)}` : ""}. <strong>{RESULT[record.result] ?? record.result}</strong>
        {record.winner ? ` (picked: ${label(record.winner)})` : ""}, closed {when(record.closedAt)}.{" "}
        {chain && chain !== "mainnet" && <span class="faint">Test money: {chain === "testnet" ? "testnet CKB" : "the CKB on a local test chain"} has no value.</span>}
      </p>

      <section aria-labelledby="verdict">
        <div class={`tile verdict ${proof.verdict === "fails" ? "tile-bad" : "tile-good"}`} data-verdict={proof.verdict}>
          <h2 id="verdict" class="verdict-head">
            <Mark ok={proof.verdict === "fails" ? false : true} />
            {proof.verdict === "holds" ? "This record holds up" : proof.verdict === "no_count" ? "This record holds up, without the hub's count" : "This record doesn't hold up"}
          </h2>
          <p class="tile-note">
            {proof.verdict === "fails"
              ? `What didn't check out: ${proof.problems.join("; ")}.`
              : `Checked just now, in this browser. ${charged > 0n ? `${money(charged, unit)} was charged` : "Nothing was charged"} across ${record.pledges.length} pledge${record.pledges.length === 1 ? "" : "s"}.`}
          </p>
        </div>
        <ul class="checks">
          {proof.checks.map((c) => (
            <li key={c.id} data-check={c.id} data-ok={String(c.ok)}>
              <Mark ok={c.ok} />
              <div>
                <strong>{c.label}</strong>
                <p>{c.detail}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {proof.mine.length > 0 && (
        <section aria-labelledby="mine">
          <h2 id="mine">Your pledges</h2>
          <ul class="checks">
            {proof.mine.map((p) => (
              <li key={p.hash} data-mine={p.outcome ?? "absent"}>
                <Mark ok={p.outcome !== null} />
                <div>
                  <strong class="mono">{shortHash(p.hash, 10, 6)}</strong>
                  <p>{p.outcome === "settled" ? "In the record: charged." : p.outcome === "released" ? "In the record: released, not charged." : "Not in this record."}</p>
                </div>
              </li>
            ))}
          </ul>
          <p class="faint small">These come from your own receipts, through this link's #fragment, which browsers don't send to the hub.</p>
        </section>
      )}

      <section aria-labelledby="pledges">
        <h2 id="pledges">Every pledge</h2>
        {record.pledges.length ? (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Payment hash</th>
                  {record.goal.kind === "vote" && <th scope="col">Option</th>}
                  <th scope="col" class="num">
                    Amount
                  </th>
                  <th scope="col">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {record.pledges.map((p) => (
                  <tr key={p.hash} class={mine.has(p.hash) ? "is-mine" : undefined}>
                    <td class="mono" title={p.hash}>
                      {shortHash(p.hash, 10, 6)}
                      {mine.has(p.hash) ? " · yours" : ""}
                    </td>
                    {record.goal.kind === "vote" && <td>{label(p.option)}</td>}
                    <td class="num">{money(p.amount, unit)}</td>
                    <td>{p.outcome === "settled" ? "Charged" : "Released"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="empty">Nobody pledged.</p>
        )}
      </section>

      <section aria-labelledby="how">
        <h2 id="how">How this works</h2>
        <p class="lede small">
          Each pledge was a Fiber hold invoice from the streamer's own node, held in the viewer's channel until the goal closed. When it closed, the hub counted the pledges held in its channels to the streamer and signed that count, before the streamer's node settled or released anything. The streamer's node then signed this record, naming the hub's count. This page checks both signatures, that the record names that exact count, that every pledge the hub saw is in the record, and that pledges were charged only if the goal was reached.
        </p>
        <p class="faint small">
          What it can't check by itself: the streamer's key and outcome key come from this hub. A pledger's wallet pinned the streamer's key on its first visit, and its own receipts (the preimage of each charged pledge) prove what it paid.
        </p>
      </section>
    </>
  );
}

function ProofPage() {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  useEffect(() => {
    load().then(setLoaded, () => setLoaded({ state: "error", message: "Couldn't reach the hub. Try again in a moment." }));
  }, []);
  return (
    <div class="page">
      <header class="top">
        <a href="/" class="home">
          <Wordmark />
        </a>
        <span class="tagline">Goal record</span>
      </header>
      <main>
        {loaded.state === "loading" && <p class="faint">Checking the signed record…</p>}
        {loaded.state === "error" && (
          <>
            <h1>Goal record</h1>
            <p class="lede" role="alert">
              {loaded.message}
            </p>
          </>
        )}
        {loaded.state === "ok" && <ProofView info={loaded.info} proof={loaded.proof} chain={loaded.chain} />}
      </main>
      <footer class="foot">
        {logUrl && <a href={logUrl}>The record as JSON</a>}
        {slug && (
          <>
            {" "}
            · <a href={`/s/${slug}`}>{slug}'s pay page</a>
          </>
        )}{" "}
        · <a href="/status">Status</a> · <a href="/privacy">Privacy</a>
      </footer>
    </div>
  );
}

render(<ProofPage />, document.getElementById("app")!);
