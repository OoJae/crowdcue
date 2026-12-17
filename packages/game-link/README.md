# @crowdcue/game-link

Crowdcue lets a stream's viewers pay, over Fiber, for effects that happen on stream. Game Link lets one of those effects happen **in the streamer's game**: a viewer taps "Slime drop", and three slimes hop onto the lawn.

The viewer is charged only when the game says the action happened. Their payment is held until then. If the game can't do it right now, the payment is released and the viewer pays nothing. Reasons include:

- a menu is open;
- the boss is already out;
- the game isn't running.

The game listens on the streaming machine. The streamer's Crowdcue overlay, a browser source in OBS, connects to it. The game never touches money, wallets or the internet.

```
viewer's tap ──Fiber──▶ streamer's node ──▶ cue agent ──▶ overlay (in OBS) ──Game Link──▶ your game
                        payment held                                                    "done"
viewer charged ◀────────── settled ◀────────────── ack ◀──────────────────────────────────┘
```

## In Node

```ts
import { GameBusy, GameLink } from "@crowdcue/game-link";

const link = new GameLink({
  game: "Slime Garden",
  key: process.env.CROWDCUE_GAME_KEY, // give the streamer this once; see "The key" below
  actions: {
    "spawn-slime": {
      name: "Drop slimes",
      run: ({ count = 3 }, tap) => {
        if (world.slimes.length > 12) throw new GameBusy("the lawn is full");
        world.spawnSlimes(Number(count), tap.viewer ?? "a viewer");
      },
    },
    rain: {
      name: "Make it rain",
      run: ({ seconds = 12 }) => {
        if (world.raining) throw new GameBusy("it is already raining");
        world.startRain(Number(seconds));
      },
    },
  },
});
await link.start(); // listens on ws://127.0.0.1:7400
```

Each action's `run` function decides the outcome:

| What `run` does | Result |
|---|---|
| Returns (or resolves) | The action happened, and the viewer is charged. |
| Throws `GameBusy` | The viewer isn't charged and is told "The streamer's game is busy right now". |
| Throws any other error | The viewer isn't charged and is told "The game refused the effect". |

`run` receives:
- the params the streamer set on the effect;
- `tap`, which carries:
  - `id`: unique per tap;
  - `effect`: the effect's name;
  - `viewer`: the viewer's name, when they have linked one.

**Offer only what the game can do now.**
- `link.setAvailable("rain", false)` stops offering an action. Use it while a menu is open, on a level without that thing, or while paused.
- Connected overlays are told at once. Viewers see the effect greyed out and can't pay for it.
- `link.setAvailable("rain", true)` offers it again.

**Other API:**
- `link.connected` is how many overlays are signed in.
- `link.runs` lists every run and its result.
- `link.close()` stops listening.
- `GameLink.newKey()` makes a key.

Options:

| Option | Default | |
|---|---|---|
| `game` | required | The name the streamer sees |
| `actions` | required | Action ids: lowercase letters, digits, `_`, `.` and `-`, at most 40 characters |
| `port` | 7400 | `0` picks a free port |
| `host` | `127.0.0.1` | Keep it on this machine |
| `key` | none | The secret the overlay must say hello with. Without one, any web page open on the machine could run your actions for free. |
| `log` | none | `(msg) => void` for listening and wrong-key lines |

## Setting it up as a streamer

1. Start the game. It tells you its Game Link address, `ws://127.0.0.1:7400` by default, and its key.
2. Add both to the overlay's URL in OBS. The key goes in the fragment, after `#`, so it is never sent to any server:
   ```
   https://<agent>/overlay/?token=…&game=ws://127.0.0.1:7400#gameKey=<key>
   ```
   With an OBS password as well, join them: `#gameKey=<key>&obsPassword=<password>`.
3. Make effects that use the game's actions, in the agent's config:
   ```json
   { "id": "slimes", "name": "Slime drop", "emoji": "🟢", "price": "10000000",
     "target": { "kind": "game.action", "action": "spawn-slime", "params": { "count": 3 } } }
   ```
   Params are the game's own:
   - at most 10;
   - each a string of up to 200 characters, a number or a boolean;
   - names are letters, digits and `_`.

The overlay's setup text, shown only while it's off air, says what it found. Possible lines:
- "Game ready · Slime Garden · 4 actions";
- "Slime Garden doesn't offer these right now: …";
- a missing or wrong key;
- "Looking for the game on …" while the game isn't running.

The overlay reconnects by itself when the game restarts.

When the game can't take a tap, the effect greys out or the tap is released, not charged. The reason the viewer sees:

| Situation | Reason (release copy) |
|---|---|
| Game not running, or the overlay can't reach it | `game_offline`: "The streamer's game isn't connected" |
| Wrong or missing key | `game_unauthenticated`: "The overlay can't sign in to the streamer's game" |
| Action not on offer right now | `game_not_found`: "The streamer's game can't do that right now" |
| `run` threw `GameBusy` | `game_busy`: "The streamer's game is busy right now" |
| `run` threw another error, or didn't answer in time | `game_error`: "The game refused the effect" |

## From any language: the wire protocol (v1)

Game Link is JSON text messages over a WebSocket. **The game is the server**: listen on `127.0.0.1`, default port 7400. The schemas are `GameLinkToGame` and `GameLinkToOverlay` in [`@crowdcue/protocol`](../protocol/src/index.ts).

### 1. Sign-in

The overlay connects and must say hello within 5 seconds:

```json
{ "type": "hello", "v": 1, "key": "…", "client": "Crowdcue overlay" }
```

If the key matches, answer with your name and what you offer now:

```json
{ "type": "welcome", "v": 1, "game": "Slime Garden",
  "actions": [{ "id": "spawn-slime", "name": "Drop slimes" }, { "id": "rain", "name": "Make it rain" }] }
```

Otherwise refuse and close. Use `"reason": "version"` for a `v` you don't speak.

```json
{ "type": "denied", "reason": "bad_key", "detail": "the key doesn't match" }
```

Compare keys in constant time.

### 2. Offer updates

Whenever what you offer changes, send the full list:

```json
{ "type": "actions", "actions": [{ "id": "spawn-slime" }] }
```

### 3. Runs

A viewer's tap arrives as a `run`:

```json
{ "type": "run", "id": "0x9f…", "action": "spawn-slime", "params": { "count": 3 },
  "effect": "Slime drop", "viewer": "mira", "timeoutMs": 3250 }
```

Do the action, then answer with the same `id`:

```json
{ "type": "result", "id": "0x9f…", "ok": true }
{ "type": "result", "id": "0x9f…", "ok": false, "reason": "busy", "detail": "it is already raining" }
```

`reason` is one of:
- `busy`: can't do it right now;
- `not_found`: no such action, or not on offer;
- `error`: it failed.

### Rules

- **Answer within `timeoutMs`** (at most 4 seconds).
  - A late answer counts as not done, and the viewer isn't charged.
  - So answer as soon as the action has visibly started, not when it ends.
  - Don't start an action you can't answer for in time.
- **Run each `id` once.**
  - The overlay may ask about the same tap again after a reconnect.
  - Answer it exactly as you did the first time, without running it again.
  - The SDK remembers the last 2,000 taps.
- **Close a connection that sends anything invalid**, or a run before hello.

## Try it

`tools/e2e` has Slime Garden, a small game made for Crowdcue's demo. It speaks Game Link through this package.

```bash
pnpm --filter @crowdcue/e2e garden
```

It prints:
- the game's page: open it, or add it as an OBS browser source;
- the overlay URL parameters;
- its actions: `spawn-slime {count}`, `rain {seconds}`, `night {seconds}` and `gift`.

Set `CROWDCUE_GAME_KEY` to keep the same key across runs. `pnpm demo` starts it too: see the main README.
