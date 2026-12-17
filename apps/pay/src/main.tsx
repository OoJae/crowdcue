import { RelayClient } from "@crowdcue/viewer";
import { render } from "preact";
import { detectEnvironment, pageVisibility, persistStorage } from "./env.js";
import { browserTabLink, startNode } from "./node.js";
import { PaySession } from "./session.js";
import "./styles.css";
import { App, Landing } from "./ui/app.js";
import { KeyVault, browserWebAuthn } from "./vault.js";
import { l1Balance, l1Token } from "./wallet.js";

const root = document.getElementById("app")!;
const slug = /^\/s\/([a-z0-9][a-z0-9-]{0,39})\/?$/.exec(location.pathname)?.[1] ?? null;

if (!slug) {
  render(<Landing />, root);
} else {
  // A developer can hand the page a funded CKB key once: /s/<slug>#ckbKey=0x… It is kept in this browser and taken out of the address bar.
  const imported = new URLSearchParams(location.hash.slice(1)).get("ckbKey");
  if (imported) history.replaceState(null, "", location.pathname + location.search);
  // ?relay= points the page at a relay on another origin (a page served by a static host).
  const relayUrl = new URLSearchParams(location.search).get("relay") ?? location.origin;

  const session = new PaySession({
    slug,
    relay: new RelayClient(relayUrl),
    // Keys come from a passkey; a wallet kept in this browser is used only if there already is one
    // here, or the link brings a key (test chains only: the session refuses it on mainnet).
    vault: new KeyVault({ store: localStorage, webauthn: browserWebAuthn(), rpId: location.hostname, importCkbKey: imported }),
    store: localStorage,
    startNode,
    // A second tab can take the wallet over: the first one stops its node and lets go of it.
    tabs: browserTabLink(),
    reload: () => location.reload(),
    l1Balance,
    l1Token,
    persistStorage,
    // Leaves the hub while the page is hidden, so a frozen tab can't be force-closed (fnn #1791).
    visibility: pageVisibility(),
    env: detectEnvironment(navigator.userAgent, { standalone: matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true }),
  });
  // For the browser tests and for poking at from the console.
  (window as unknown as { crowdcue: PaySession }).crowdcue = session;
  render(<App session={session} />, root);
  void session.start();
}
