import { render } from "preact";
import { browserPasskeys } from "./passkey.js";
import { StudioSession } from "./session.js";
import "./styles.css";
import { App } from "./ui/app.js";

// The OBS dock opens /studio/#dock=<key>. The key leaves the address bar but stays for this tab,
// so the dock's own Refresh still works.
const DOCK = "crowdcue.studio.dock.v1";
const fromLink = new URLSearchParams(location.hash.slice(1)).get("dock");
if (fromLink) {
  sessionStorage.setItem(DOCK, fromLink);
  history.replaceState(null, "", location.pathname + location.search);
}
const dockKey = fromLink ?? sessionStorage.getItem(DOCK);

const session = new StudioSession({
  fetch: (url, init) => fetch(url, init),
  store: localStorage,
  passkeys: browserPasskeys(),
  origin: location.origin,
  rpId: location.hostname,
  dockKey,
});
// For the browser tests and for poking at from the console.
(window as unknown as { studio: StudioSession }).studio = session;
render(<App session={session} />, document.getElementById("app")!);
void session.start();
