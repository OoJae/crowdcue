/**
 * Chat names end to end, on the local devnet:
 *
 *   pnpm e2e:chat            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:chat --headed   watch it
 *
 * The streamer signs the chat bot in to Twitch and YouTube from the real studio page (the device
 * flow, against stand-ins that speak the platforms' APIs: id.twitch.tv, Helix and the EventSub
 * WebSocket; Google's OAuth and the YouTube Data API), and to Kick through the relay (Kick's
 * sign-in with PKCE, in a real browser tab, and its RSA-signed webhook; a stand-in for id.kick.com
 * and api.kick.com). A viewer on the real pay page gets a claim code, types it in the Twitch chat,
 * and their next tap fires on the overlay under their chat name; they switch to their YouTube name,
 * then their Kick name, the same way; after unlinking, taps fire as "a viewer".
 * The relay, the agent, the overlay and the taps are real; the taps are free ones, paid by the hub
 * through the streamer's node with real Fiber payments.
 * Writes docs/m5/chat-e2e.json and screenshots to docs/m5/.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FireMessage } from "@crowdcue/protocol";
import { type Page, chromium } from "playwright";
import { LINES } from "../../../services/agent/src/chat/core.ts";
import { FakeTwitch, FakeYouTube } from "../../../services/agent/test/fake-chat.ts";
import { FakeKick } from "../../../services/relay/test/fake-kick.ts";
import { ROOT, type Stack, devKeys, startStack, until } from "./stack.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
// CROWDCUE_SHOT_DIR and CROWDCUE_SHOT_SCALE: sharper screenshots elsewhere, e.g. for the demo film.
const OUT = process.env.CROWDCUE_SHOT_DIR ?? join(ROOT, "docs/m5");
const SHOT_SCALE = Number(process.env.CROWDCUE_SHOT_SCALE ?? 1);
mkdirSync(OUT, { recursive: true });
const viewerKey = devKeys().browser1?.privateKey;
if (!viewerKey) {
  console.error("This devnet has no browser1 key. Run  pnpm devnet:b:init  again.");
  process.exit(2);
}

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);
const shot = (page: Page, name: string, selector?: string) => (selector ? page.locator(selector).first().screenshot({ path: join(OUT, `${name}.png`) }) : page.screenshot({ path: join(OUT, `${name}.png`) }));

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: "devnet" };
const twitch = await new FakeTwitch().start();
const youtube = await new FakeYouTube().start();
const kick = await new FakeKick().start();
const s: Stack = await startStack({
  verbose,
  pay: true,
  sponsor: { tapsPerViewer: 8 }, // six cheers in all; each is a sponsored tap
  agentChat: { twitch: { clientId: "client" }, youtube: { clientId: "g-client", clientSecret: "secret" }, urls: { ...twitch.urls, ...youtube.urls } },
  // Replies go straight out, and YouTube is read quickly; the real gap (1.1 s) and floor (10 s) have their own tests.
  agentChatTiming: { gapMs: 0, minPollMs: 200, detectMs: 200 },
  relayKick: { clientId: kick.clientId, clientSecret: kick.clientSecret, authUrl: kick.url, apiUrl: `${kick.url}/public/v1` },
});
kick.webhookUrl = `${s.relay.url}/kick/webhook`;
const browser = await chromium.launch({ headless: !headed });
const fires: FireMessage[] = s.overlay!.alerts;

/** The relay's public page for the streamer: chatNames is set once a chat bot reads chat. */
const streamerInfo = async () => (await (await fetch(`${s.relay.url}/api/s/${s.slug}`)).json()) as { chatNames?: boolean };

try {
  // ---- 1. The streamer connects the bot ---------------------------------------------------------
  step("1. The streamer signs the chat bot in to Twitch from the studio");
  const studio = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: SHOT_SCALE });
  await studio.goto(`${s.agent.url}/studio/`);
  await until("the studio", () => studio.evaluate(() => !!(window as any).studio?.state?.hello), 20_000, 50);
  await studio.evaluate((code) => (window as any).studio.signInWithCode(code), s.overlayToken);
  await until("the chat panel", () => studio.evaluate(() => !!(window as any).studio.state.chat), 20_000, 50);
  const panel = '[data-panel="chat"]';
  const platformState = (p: string) => studio.locator(`${panel} [data-platform="${p}"]`).getAttribute("data-state");
  await until("the relay to say how Kick stands", async () => (await platformState("kick")) === "off", 10_000, 50);
  check("the studio shows a chat bot panel: Twitch, YouTube and Kick (through the relay) not connected", (await platformState("twitch")) === "off" && (await platformState("youtube")) === "off" && (await platformState("kick")) === "off");
  check("the relay doesn't offer claim codes while no chat is read", (await streamerInfo()).chatNames !== true);
  await shot(studio, "chat-studio-off", panel);

  await studio.click('[data-action="chat-connect-twitch"]');
  await until("the device code", () => studio.locator(`${panel} [data-code]`).count(), 10_000, 50);
  const shownCode = await studio.locator(`${panel} [data-code]`).getAttribute("data-code");
  const activate = await studio.locator(`${panel} .chat-device a`).getAttribute("href");
  check("Connect shows Twitch's code to type, and links Twitch's activate page", shownCode === "ABCDEFGH" && activate === "https://www.twitch.tv/activate?device-code=ABCDEFGH", { shownCode, activate });
  await shot(studio, "chat-studio-code", panel);
  // With stream-safe on, the code is hidden: whoever types it first connects their own account.
  await studio.click('[data-input="stream-safe"]');
  check("stream-safe hides the code", (await studio.locator(`${panel} [data-code]`).getAttribute("data-code")) === "hidden");
  await studio.click('[data-input="stream-safe"]');

  const approvedAt = Date.now();
  twitch.approved = true;
  await until("the bot to read chat", () => studio.evaluate(() => (window as any).studio.state.chat?.listening === true), 20_000, 50);
  result.connectMs = Date.now() - approvedAt;
  check("once the code is typed, the studio shows the bot reading chat as the streamer's account", (await studio.locator(`${panel} [data-platform="twitch"]`).getAttribute("data-state")) === "listening" && (await studio.locator(`${panel} [data-platform="twitch"]`).innerText()).includes("streamer"));
  check("the bot subscribed to the streamer's own chat, as the streamer", twitch.subscriptions.length === 1 && JSON.stringify(twitch.subscriptions[0]!.condition) === JSON.stringify({ broadcaster_user_id: "1001", user_id: "1001" }), twitch.subscriptions);
  await until("the relay to offer claim codes", async () => (await streamerInfo()).chatNames === true, 10_000, 100);
  check("the relay now offers claim codes on the pay page", true);
  const panelView = JSON.stringify(await studio.evaluate(() => (window as any).studio.state.chat));
  check("the studio is never sent a token", !/at-\d|rt-\d/.test(panelView), panelView);
  check("the tokens are kept in the agent's data folder, readable by the agent alone", (statSync(join(s.dataDir, "chat.json")).mode & 0o777) === 0o600);

  // YouTube: the same flow; its chat is read once the streamer is live there.
  await studio.click('[data-action="chat-connect-youtube"]');
  await until("Google's code", () => studio.locator(`${panel} [data-platform="youtube"] [data-code]`).count(), 10_000, 50);
  check("YouTube's Connect shows Google's code and device page", (await studio.locator(`${panel} [data-platform="youtube"] [data-code]`).getAttribute("data-code")) === "GQVQ-JKEC");
  youtube.approved = true;
  await until("YouTube connected", async () => (await platformState("youtube")) === "waiting", 20_000, 50);
  check("connected to YouTube, the bot waits for a live stream there", (await studio.locator(`${panel} [data-platform="youtube"]`).innerText()).includes("Connected as Streamer"));
  youtube.broadcasts = [{ id: "b1", snippet: { liveChatId: "live-chat-1", title: "Live" }, status: { lifeCycleStatus: "live" } }];
  await until("YouTube chat read", async () => (await platformState("youtube")) === "listening", 20_000, 50);
  check("once live there, it reads the YouTube chat too", true);

  // Kick: the relay holds the Kick app (Kick sends chat to one public webhook per app). Connect
  // gives a link to Kick's page; the streamer allows Crowdcue there and lands on the relay's page.
  await studio.click('[data-action="chat-connect-kick"]');
  const kickLink = `${panel} [data-platform="kick"] [data-action="chat-open-authorize"]`;
  await until("Kick's link", () => studio.locator(kickLink).count(), 10_000, 50);
  const kickHref = (await studio.locator(kickLink).getAttribute("href")) ?? "";
  const kickUrl = new URL(kickHref);
  check("Kick's Connect links Kick's sign-in page, asking for chat with PKCE", kickHref.startsWith(`${kick.url}/oauth/authorize?`) && kickUrl.searchParams.get("code_challenge_method") === "S256" && kickUrl.searchParams.get("scope") === "user:read chat:write events:subscribe" && kickUrl.searchParams.get("redirect_uri") === `${s.relay.publicUrl}/kick/callback`, kickHref);
  await shot(studio, "chat-studio-kick-link", `${panel} [data-platform="kick"]`);
  await studio.click('[data-input="stream-safe"]');
  check("stream-safe hides Kick's link too", (await studio.locator(`${panel} [data-platform="kick"] [data-authorize]`).getAttribute("data-authorize")) === "hidden" && (await studio.locator(kickLink).count()) === 0);
  await studio.click('[data-input="stream-safe"]');
  const [kickTab] = await Promise.all([studio.context().waitForEvent("page"), studio.click(kickLink)]);
  await kickTab.waitForLoadState();
  await until("the relay's page after Kick's", async () => (await kickTab.locator("h1").count()) > 0, 15_000, 50);
  check("the streamer lands on the relay's page: Kick is connected", (await kickTab.locator("h1").innerText()) === "Kick is connected" && (await kickTab.locator("p").innerText()).includes("NovaOnKick"), await kickTab.locator("body").innerText());
  await shot(kickTab, "chat-kick-connected");
  await kickTab.close();
  await until("Kick chat read", async () => (await platformState("kick")) === "listening", 15_000, 50);
  check("the studio shows the bot reading Kick chat as the streamer's Kick account", (await studio.locator(`${panel} [data-platform="kick"]`).innerText()).includes("Reading chat as NovaOnKick"));
  check("the relay subscribed to the streamer's own Kick chat, and nothing else", kick.subscriptions.size === 1 && [...kick.subscriptions.values()][0]!.broadcaster_user_id === kick.user.user_id, [...kick.subscriptions.values()]);
  const kickPanel = JSON.stringify(await studio.evaluate(() => (window as any).studio.state.chat));
  check("the studio is never sent Kick's token either", ![...kick.tokens.keys(), ...kick.refreshes.keys()].some((t) => kickPanel.includes(t)));
  await shot(studio, "chat-studio-listening", panel);

  // ---- 2. A viewer links their chat name --------------------------------------------------------
  step("2. A viewer gets a claim code on the pay page and types it in chat");
  const pay = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOT_SCALE });
  pay.on("pageerror", (e) => check(`the pay page threw no error (${e.message.slice(0, 80)})`, false));
  await pay.goto(`${s.payUrl()}#ckbKey=${viewerKey}`);
  const chatName = () => pay.evaluate(() => (window as any).crowdcue?.state?.chatName ?? null) as Promise<{ state: string; command?: string; name?: string; error?: string } | null>;
  await until("the viewer to sign in", () => pay.evaluate(() => ((window as any).crowdcue?.state?.account?.sponsored?.left ?? 0) > 0), 60_000, 100);
  await until("the chat-name card", async () => (await chatName())?.state === "unlinked", 15_000, 100);
  const card = ".chat-name";
  check("the pay page shows the card: taps show as “a viewer” until a name is linked", (await pay.locator(card).innerText()).includes("Your taps show as a viewer"));
  check("the card names no platform", !/twitch|youtube|kick/i.test(await pay.locator(card).innerText()), await pay.locator(card).innerText());
  await shot(pay, "chat-pay-unlinked", card);

  await pay.click('[data-action="chat-code"]');
  await until("a code", async () => (await chatName())?.state === "code", 10_000, 50);
  const command = (await chatName())!.command!;
  check("Get a code shows a message to type: !cue and four characters", /^!cue [2-9A-HJKMNP-Z]{4}$/.test(command) && (await pay.locator(`${card} .copyable`).innerText()).includes(command), command);
  await shot(pay, "chat-pay-code", card);

  // Someone else types a wrong code first: answered, and the viewer's code still works.
  twitch.chat("!cue 2222", { id: "3003", name: "Bo" });
  await until("Bo's answer", () => twitch.sent.length >= 1, 10_000, 50);
  check("a wrong code is answered in chat, in plain words", twitch.sent[0]?.message === LINES.unknown("Bo"), twitch.sent[0]);

  const typedAt = Date.now();
  // Typed in lower case, as people do.
  twitch.chat(command.toLowerCase(), { id: "2002", name: "Ann" });
  await until("the link", async () => (await chatName())?.state === "linked", 15_000, 50);
  result.linkMs = Date.now() - typedAt;
  check("the code links the chatter's name: the page says taps now show as Ann", (await chatName())?.name === "Ann" && (await pay.locator(card).innerText()).includes("Your taps show as Ann"), await chatName());
  await until("the bot's answer", () => twitch.sent.some((m) => m.message === LINES.linked("Ann")), 10_000, 50);
  const linkedReply = twitch.sent.find((m) => m.message === LINES.linked("Ann"))!;
  check("the bot answers Ann in chat, as a reply to her message", !!linkedReply.reply_parent_message_id, linkedReply);
  check(`linked in ${result.linkMs} ms from the chat message (the page checks every 3 s)`, (result.linkMs as number) < 6000);
  await shot(pay, "chat-pay-linked", card);

  twitch.chat("!cue", { id: "4004", name: "Cy" });
  await until("the link reply", () => twitch.sent.some((m) => m.message.startsWith("@Cy ")), 10_000, 50);
  const linkReply = twitch.sent.find((m) => m.message.startsWith("@Cy "))!.message;
  check("!cue alone is answered with the streamer's pay page", linkReply === LINES.link("Cy", s.publicPayUrl()) || linkReply === LINES.link("Cy", s.payUrl()), linkReply);

  // ---- 3. Taps carry the name -------------------------------------------------------------------
  step("3. The viewer's taps fire under their chat name, until they unlink");
  const before = fires.length;
  await pay.evaluate(() => (window as any).crowdcue.tap("cheer"));
  await until("the cheer on the overlay", () => fires.length > before, 60_000, 50);
  const named = fires.at(-1)!;
  check("the tap fires on the overlay under the viewer's chat name", named.effectId === "cheer" && named.viewerName === "Ann", { effectId: named.effectId, viewerName: named.viewerName });

  await pay.click('[data-action="chat-unlink"]');
  await until("unlinked", async () => (await chatName())?.state === "unlinked", 10_000, 50);
  check("Unlink puts the card back to “a viewer”", (await pay.locator(card).innerText()).includes("Your taps show as a viewer"));
  const beforeUnlinked = fires.length;
  await pay.evaluate(() => (window as any).crowdcue.tap("cheer"));
  await until("the second cheer", () => fires.length > beforeUnlinked, 60_000, 50);
  check("after unlinking, the next tap fires with no name", fires.at(-1)!.viewerName === undefined, fires.at(-1)!.viewerName);

  // ---- 4. Another platform's name --------------------------------------------------------------
  step("4. The viewer links their YouTube name instead: on stream, just the name");
  await pay.click('[data-action="chat-code"]');
  await until("a new code", async () => (await chatName())?.state === "code", 10_000, 50);
  const second = (await chatName())!.command!;
  youtube.say("live-chat-1", second, { channelId: "UCann", displayName: "@ann_yt" });
  await until("the YouTube link", async () => (await chatName())?.state === "linked", 15_000, 50);
  check("the code typed in YouTube chat links the YouTube name, without its @", (await chatName())?.name === "ann_yt", await chatName());
  await until("the bot's YouTube answer", () => youtube.inserted.some((m) => m.text === LINES.linked("ann_yt")), 15_000, 50);
  check("the bot answers in YouTube chat", youtube.inserted.at(-1)?.liveChatId === "live-chat-1");
  const beforeYt = fires.length;
  await pay.evaluate(() => (window as any).crowdcue.tap("cheer"));
  await until("the third cheer", () => fires.length > beforeYt, 60_000, 50);
  const ytFire = fires.at(-1)! as FireMessage & Record<string, unknown>;
  check("the tap fires under the YouTube name, with nothing saying which platform", ytFire.viewerName === "ann_yt" && !JSON.stringify(ytFire).match(/youtube|twitch|platform/i), ytFire);

  step("4b. ...and then their Kick name, through the relay");
  await pay.click('[data-action="chat-code"]');
  await until("a third code", async () => (await chatName())?.state === "code", 10_000, 50);
  const third = (await chatName())!.command!;
  const forged = await kick.chat(third, { sender: { user_id: 666, username: "Mallory" }, signWith: (await import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey });
  check("the relay refuses a webhook Kick didn't sign", forged === 403 && (await chatName())?.state === "code", forged);
  const kickTypedAt = Date.now();
  const kickStatus = await kick.chat(third, { sender: { user_id: 555, username: "AnnOnKick" }, chatMessageId: "8c2d0e7a-5b1f-4c3e-9a6d-2f4b8e1c7d90" });
  await until("the Kick link", async () => (await chatName())?.state === "linked", 15_000, 50);
  result.kickLinkMs = Date.now() - kickTypedAt;
  check("the code typed in Kick chat links the Kick name", kickStatus === 200 && (await chatName())?.name === "AnnOnKick", await chatName());
  await until("the bot's Kick answer", () => kick.posted.some((p) => p.content === LINES.linked("AnnOnKick")), 15_000, 50);
  const kickReply = kick.posted.find((p) => p.content === LINES.linked("AnnOnKick"))!;
  check("the bot answers in Kick chat as the streamer, replying to that message", kickReply.type === "user" && kickReply.broadcaster_user_id === kick.user.user_id && kickReply.reply_to_message_id === "8c2d0e7a-5b1f-4c3e-9a6d-2f4b8e1c7d90", { ...kickReply, token: undefined });
  const beforeKick = fires.length;
  await pay.evaluate(() => (window as any).crowdcue.tap("cheer"));
  await until("the fourth cheer", () => fires.length > beforeKick, 60_000, 50);
  const kickFire = fires.at(-1)! as FireMessage & Record<string, unknown>;
  check("the tap fires under the Kick name, with nothing saying which platform", kickFire.viewerName === "AnnOnKick" && !JSON.stringify({ ...kickFire, viewerName: undefined }).match(/kick|youtube|twitch|platform/i), kickFire);

  // Twitch's Terms of Service (§11, last modified 08/12/2026, read 17 Dec 2026): no third-party
  // service may bring other platforms' chat activity onto a Twitch stream that also goes elsewhere.
  step("4c. The streamer simulcasts to Twitch and elsewhere: only Twitch names on stream");
  const simulcastBox = studio.locator(`${panel} [data-input="chat-simulcast"]`);
  check("the chat panel asks whether the stream goes to Twitch and elsewhere at once, unticked", (await simulcastBox.count()) === 1 && !(await simulcastBox.isChecked()));
  await simulcastBox.click(); // the box follows the agent: it changes once the agent has kept the setting
  await until("the agent to keep it", () => studio.evaluate(() => (window as any).studio.state.chat?.simulcast === true), 10_000, 50);
  check("ticked, the studio says only names linked from Twitch show on stream", (await simulcastBox.isChecked()) && (await studio.locator(`${panel} .chat-simulcast`).innerText()).includes("only names linked from Twitch show"));
  await shot(studio, "chat-studio-simulcast", panel);
  const beforeSim = fires.length;
  await pay.evaluate(() => (window as any).crowdcue.tap("cheer"));
  await until("a cheer on the simulcast", () => fires.length > beforeSim, 60_000, 50);
  check("on the simulcast, the viewer linked on Kick fires as “a viewer”", fires.at(-1)!.viewerName === undefined, fires.at(-1)!.viewerName);
  await pay.click('[data-action="chat-code"]');
  await until("a fourth code", async () => (await chatName())?.state === "code", 10_000, 50);
  twitch.chat((await chatName())!.command!, { id: "2002", name: "Ann" });
  await until("the Twitch link again", async () => (await chatName())?.state === "linked" && (await chatName())?.name === "Ann", 15_000, 50);
  const beforeTw = fires.length;
  await pay.evaluate(() => (window as any).crowdcue.tap("cheer"));
  await until("a cheer from the Twitch name", () => fires.length > beforeTw, 60_000, 50);
  check("a name linked from Twitch still shows on the simulcast", fires.at(-1)!.viewerName === "Ann", fires.at(-1)!.viewerName);
  await simulcastBox.click();
  await until("simulcast off", () => studio.evaluate(() => (window as any).studio.state.chat?.simulcast === false), 10_000, 50);
  check("unticked, the setting is off again on the agent", JSON.parse(readFileSync(join(s.dataDir, "chat.json"), "utf8")).simulcast === undefined);

  // ---- 5. The streamer disconnects --------------------------------------------------------------
  step("5. The streamer disconnects the bot");
  await studio.click('[data-action="chat-disconnect-twitch"]');
  await until("Twitch off", async () => (await platformState("twitch")) === "off", 10_000, 50);
  check("Disconnect revokes the token at Twitch and forgets it", twitch.revoked.length === 1);
  check("with YouTube still read, claim codes are still offered", (await streamerInfo()).chatNames === true);
  const kickAccount = s.relay.store.kickAccount(s.slug);
  await studio.click('[data-action="chat-disconnect-kick"]');
  await until("Kick off", async () => (await platformState("kick")) === "off", 10_000, 50);
  await until("Kick's tokens back", () => kick.revoked.length === 2, 10_000, 50);
  check("Kick's Disconnect ends the relay's subscription and gives both tokens back", kick.subscriptions.size === 0 && !!kickAccount && kick.revoked.includes(kickAccount.access) && kick.revoked.includes(kickAccount.refresh) && s.relay.store.kickAccount(s.slug) === null);
  await studio.click('[data-action="chat-disconnect-youtube"]');
  await until("the panel to say so", () => studio.evaluate(() => (window as any).studio.state.chat?.listening === false), 10_000, 50);
  check("Disconnect revokes YouTube's token too", youtube.revoked.length === 1);
  result.youtubeUnitsUsed = youtube.calls.filter((c) => c.includes("liveChat/messages") && c.startsWith("GET")).length * 5 + youtube.calls.filter((c) => c.includes("liveBroadcasts")).length + youtube.inserted.length * 20 + 1;
  await until("the relay to stop offering codes", async () => (await streamerInfo()).chatNames !== true, 10_000, 100);
  await until("the card to go", async () => (await chatName()) === null, 15_000, 100);
  check("the relay stops offering claim codes, and the pay page's card goes away", (await pay.locator(card).count()) === 0);

  const anomalies = s.agentLog.lines.filter((l) => l.level === "anomaly");
  check("the agent logged no anomaly", anomalies.length === 0, anomalies);
} catch (e) {
  check(`the run finished (${e instanceof Error ? e.message : String(e)})`, false);
} finally {
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
  await twitch.stop().catch(() => undefined);
  await youtube.stop().catch(() => undefined);
  await kick.stop().catch(() => undefined);
}

const passed = checks.filter((c) => c.ok).length;
result.finishedAt = new Date().toISOString();
result.ms = Date.now() - t0;
result.checks = checks;
result.passed = passed;
result.total = checks.length;
writeFileSync(join(OUT, "chat-e2e.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(`\n${passed}/${checks.length} checks passed in ${Math.round((Date.now() - t0) / 1000)} s. Wrote docs/m5/chat-e2e.json`);
process.exit(passed === checks.length ? 0 : 1);
