/**
 * pnpm invite add <slug> [--name "Display name"] --relay <relay URL>
 * pnpm invite list --relay <relay URL>
 * pnpm invite revoke <slug> --relay <relay URL>
 *
 * Adds a pilot streamer to a running relay, lists them, or takes one away, with the relay's invite
 * token in CROWDCUE_INVITE_TOKEN (never on the command line, where it would land in shell history).
 * Nothing restarts: the hub and every other stream carry on. `add` prints the values the streamer
 * puts into the Railway template; their relay token is shown this once.
 */
const TEMPLATE = "https://railway.com/deploy/MxXpWD";

const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const [command, slug] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const relay = (arg("relay") ?? process.env.CROWDCUE_RELAY_PUBLIC_URL ?? "").replace(/\/+$/, "");
const usage = 'usage: pnpm invite add <slug> [--name "Display name"] --relay <url> | pnpm invite list --relay <url> | pnpm invite revoke <slug> --relay <url>   (token in CROWDCUE_INVITE_TOKEN)';
if (!relay || !/^https?:\/\//.test(relay) || !["add", "list", "revoke"].includes(command ?? "") || (command !== "list" && !slug)) {
  console.error(usage);
  process.exit(2);
}
const token = process.env.CROWDCUE_INVITE_TOKEN;
if (!token) {
  console.error("set CROWDCUE_INVITE_TOKEN to the relay's invite token (its CROWDCUE_INVITE_TOKEN)");
  process.exit(2);
}
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${relay}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) {
    const why = res.status === 404 && path === "/api/invites" ? "this relay has no invite token set (CROWDCUE_INVITE_TOKEN)" : (data.message ?? data.error ?? `HTTP ${res.status}`);
    console.error(`${method} ${path}: ${why}`);
    process.exit(1);
  }
  return data;
}

if (command === "add") {
  const name = arg("name");
  const r = await call("POST", "/api/invites", { slug, ...(name ? { name } : {}) });
  console.log(`Invited ${r.slug}. Nothing restarted.\n`);
  console.log(`Send the streamer these, with the template (${TEMPLATE}):`);
  console.log(`  CROWDCUE_SLUG         ${r.slug}`);
  console.log(`  CROWDCUE_NAME         ${r.name ?? "(their display name)"}`);
  console.log(`  CROWDCUE_RELAY_TOKEN  ${r.token}`);
  console.log(`\nThe template already has this relay's address and hub key. For a Compose setup or another template, also:`);
  console.log(`  CROWDCUE_RELAY_URL    ${r.agentUrl}`);
  console.log(`  CROWDCUE_HUB_PUBKEY   ${r.hubPubkey}`);
  console.log(`\nTheir pay page will be ${r.payUrl}`);
  console.log("The relay keeps only a hash of the token: this is the one time it is shown. Send it privately, never on stream.");
  if (!r.persisted) console.log("\nThis relay has no data directory: the invite ends when it restarts.");
} else if (command === "list") {
  const r = await call("GET", "/api/invites");
  console.log(`From the config: ${r.configured.join(", ") || "none"}`);
  if (!r.invited.length) console.log("Invited: none");
  for (const i of r.invited) console.log(`  ${i.slug.padEnd(20)} ${(i.name ?? "").padEnd(24)} invited ${new Date(i.createdAt).toISOString().slice(0, 16)}Z  ${i.revokedAt ? `revoked ${new Date(i.revokedAt).toISOString().slice(0, 16)}Z` : i.online ? "online" : "offline"}`);
  if (!r.persisted) console.log("This relay has no data directory: invites end when it restarts.");
} else {
  await call("DELETE", `/api/invites/${slug}`);
  console.log(`Revoked ${slug}: its node is disconnected and can't connect again. The slug won't be given to anyone else.`);
}
