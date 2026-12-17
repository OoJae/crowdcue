#!/usr/bin/env node
// Writes the relay's config file, and the config browser wallets start with, from the service's
// variables. The entrypoint runs it at every start, so a change of variables needs only a restart.
//
// Only shape goes into the files. Secrets stay in the environment, where the relay reads them
// itself (services/relay/src/config.ts loadConfig): CROWDCUE_RELAY_SECRET, CROWDCUE_STREAMERS,
// CROWDCUE_TREASURY_KEY, CROWDCUE_WATCH_SECRET, CROWDCUE_KICK_CLIENT_SECRET, CROWDCUE_ALERT_WEBHOOK, CROWDCUE_PILOT_TOKEN, CROWDCUE_INVITE_TOKEN. Every CROWDCUE_* the
// relay reads there also wins over what is written here.
//
// On Railway the public addresses come from the platform: the service's domain
// (RAILWAY_PUBLIC_DOMAIN) for the pay page, the API and browser wallets' WebSocket to H, and its TCP
// proxy (RAILWAY_TCP_PROXY_DOMAIN, RAILWAY_TCP_PROXY_PORT) for streamers' nodes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const dir = env.CROWDCUE_DATA_DIR || "/data/relay";
const share = env.CROWDCUE_SHARE_DIR || "/usr/local/share/crowdcue";
const flag = (v) => v === "1" || v === "true";
const shannons = (name) => {
  const v = env[name];
  if (!v) return undefined;
  if (!/^\d+(\.\d{1,8})?$/.test(v)) throw new Error(`${name} must be an amount of CKB, like 500 or 0.5`);
  const [whole, frac = ""] = v.split(".");
  return (BigInt(whole) * 100_000_000n + BigInt(frac.padEnd(8, "0"))).toString();
};
/** Objects merge key by key; anything else replaces. */
const merge = (a, b) => {
  if (typeof a !== "object" || a === null || Array.isArray(a) || typeof b !== "object" || b === null || Array.isArray(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : v;
  return out;
};

const network = env.CROWDCUE_NETWORK || "testnet";
if (network !== "testnet" && network !== "mainnet") throw new Error(`CROWDCUE_NETWORK is testnet or mainnet, not ${network}`);
const ckb = env.CKB_RPC_URL || "https://testnet.ckbapp.dev/";
const viewerCkb = env.CROWDCUE_VIEWER_CKB_RPC || ckb;
const domain = env.CROWDCUE_PUBLIC_DOMAIN || env.RAILWAY_PUBLIC_DOMAIN;
const tcpHost = env.CROWDCUE_HUB_TCP_HOST || env.RAILWAY_TCP_PROXY_DOMAIN;
const tcpPort = env.CROWDCUE_HUB_TCP_PORT || env.RAILWAY_TCP_PROXY_PORT;
// Fiber's FundingLock on each chain (fnn-testnet.yml, fnn-mainnet.yml).
const FUNDING_LOCK = { testnet: "0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c", mainnet: "0xe45b1f8f21bff23137035a3ab751d75b36a981deec3e7820194b9c042967f4f1" }[network];
// Real money (mainnet, or CROWDCUE_REAL_MONEY=1 to try it on testnet): capped, and nobody is given any.
const realMoney = network === "mainnet" || flag(env.CROWDCUE_REAL_MONEY);
if (realMoney && env.CROWDCUE_TREASURY_KEY) throw new Error("a hub under real-money caps funds nobody's channel: unset CROWDCUE_TREASURY_KEY");
if (realMoney && flag(env.CROWDCUE_FREE_TAPS)) throw new Error("a hub under real-money caps gives no free taps: unset CROWDCUE_FREE_TAPS");
const watchtower = !!(env.CROWDCUE_WATCH_URL && env.CROWDCUE_WATCH_SECRET);

mkdirSync(dir, { recursive: true });
const viewerNode = readFileSync(join(share, `viewer-node-${network}.yml`), "utf8")
  .replaceAll("__CKB_RPC_URL__", viewerCkb)
  .replace(
    "__WATCHTOWER__",
    watchtower
      ? '  standalone_watchtower_rpc_url: "${WATCHTOWER_URL}"\n  disable_built_in_watchtower: true'
      : "  # No operator watchtower (CROWDCUE_WATCH_URL): each wallet watches its own channel while its page is open.",
  );
writeFileSync(join(dir, "viewer-node.yml"), viewerNode);

const streamerChannelAmount = shannons("CROWDCUE_STREAMER_CHANNEL_CKB");
const streamerGrant = shannons("CROWDCUE_STREAMER_GRANT_CKB");
const viewerFunding = shannons("CROWDCUE_VIEWER_FUNDING_CKB");
// The caps, in CKB; each left out keeps the relay's default (services/relay/src/config.ts realMoney).
const caps = Object.fromEntries(
  Object.entries({ maxChannel: "CROWDCUE_CAP_CHANNEL_CKB", maxPrice: "CROWDCUE_CAP_PRICE_CKB", perViewerPerDay: "CROWDCUE_CAP_VIEWER_DAY_CKB", perStreamerPerDay: "CROWDCUE_CAP_STREAMER_DAY_CKB" })
    .map(([k, name]) => [k, shannons(name)])
    .filter(([, v]) => v),
);
const whole = (name, min) => {
  const v = env[name];
  if (!v) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`${name} must be a whole number, at least ${min}`);
  return Number(v);
};
// The treasury keeps H's wallet in this many cells it can accept channels from (treasury.hubFloat).
const hubFloatCells = whole("CROWDCUE_HUB_FLOAT_CELLS", 0);
const hubFloatCellCkb = whole("CROWDCUE_HUB_FLOAT_CELL_CKB", 200);
const hubFloat = hubFloatCells ? { cells: hubFloatCells, ...(hubFloatCellCkb ? { cellCkb: hubFloatCellCkb } : {}) } : undefined;
let config = {
  host: "0.0.0.0",
  dataDir: dir,
  payDir: "/app/pay",
  ...(domain ? { publicUrl: `https://${domain}` } : {}),
  // Railway's edge writes the client's address into X-Real-IP; a client can't set it.
  ...(env.CROWDCUE_CLIENT_IP_HEADER || env.RAILWAY_ENVIRONMENT ? { clientIpHeader: (env.CROWDCUE_CLIENT_IP_HEADER || "x-real-ip").toLowerCase() } : {}),
  hub: {
    rpcUrl: "http://127.0.0.1:8227",
    // Browser wallets reach H's p2p port through this server's own domain.
    wsForward: "127.0.0.1:8228",
    ckbRpcUrl: ckb,
    ...(domain ? { address: `/dns4/${domain}/tcp/443/wss/p2p/{peerId}` } : {}),
    ...(tcpHost && tcpPort ? { p2pAddress: `/dns4/${tcpHost}/tcp/${tcpPort}/p2p/{peerId}` } : {}),
    streamerChannel: { open: flag(env.CROWDCUE_OPEN_STREAMER_CHANNELS), ...(streamerChannelAmount ? { fundingAmount: streamerChannelAmount } : {}) },
  },
  viewerNode: { chain: network, configFile: join(dir, "viewer-node.yml"), ckbRpcUrl: viewerCkb },
  ...(realMoney ? { realMoney: caps } : {}),
  sponsor: { enabled: flag(env.CROWDCUE_FREE_TAPS) },
  // The key itself comes from CROWDCUE_TREASURY_KEY, which the relay reads.
  ...(env.CROWDCUE_TREASURY_KEY
    ? { treasury: { chain: network, ckbRpcUrl: ckb, fundingLockCodeHash: FUNDING_LOCK, ...(streamerGrant ? { streamerGrant } : {}), ...(viewerFunding ? { fundingAmount: viewerFunding } : {}), ...(hubFloat ? { hubFloat } : {}) } }
    : {}),
};
// Anything else the operator wants, as JSON on top (limits for a load test, say).
if (env.CROWDCUE_RELAY_JSON) config = merge(config, JSON.parse(env.CROWDCUE_RELAY_JSON));

writeFileSync(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
console.log(
  `crowdcue-hub: relay config written for ${network}${config.realMoney ? " under real-money caps" : ""} (${domain ? `https://${domain}` : "no public domain yet"}; streamers' nodes ${tcpHost && tcpPort ? `dial ${tcpHost}:${tcpPort}` : "have no TCP address yet"}; watchtower ${watchtower ? "on" : "off"}; free taps ${config.sponsor.enabled ? "on" : "off"}; treasury ${config.treasury ? "on" : "off"}${config.treasury?.hubFloat ? `, keeping H's wallet in ${config.treasury.hubFloat.cells} cells` : ""})`,
);
