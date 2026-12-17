/**
 * Slime Garden on its own, to try Crowdcue Game Link: `pnpm --filter @crowdcue/e2e garden`.
 * Prints the game's page (open it, or add it to OBS) and what to add to the overlay's URL.
 * CROWDCUE_GAME_KEY keeps the same key across runs; GARDEN_PORT moves the page (default 7401).
 */
import { GAME_LINK_PORT } from "@crowdcue/protocol";
import { startGarden } from "./garden.ts";

const key = process.env.CROWDCUE_GAME_KEY;
const garden = await startGarden({ port: Number(process.env.GARDEN_PORT ?? 7401), gamePort: GAME_LINK_PORT, ...(key ? { key } : {}), log: (m) => console.log(m) });
console.log(`
Slime Garden   ${garden.url}
               Arrow keys or WASD move the gardener; P pauses.
Game Link      ${garden.linkUrl}
               Add to the overlay's URL:  &game=${encodeURIComponent(garden.linkUrl)}#gameKey=${garden.key}
               (with #obsPassword too, join them: #gameKey=…&obsPassword=…)
Actions        spawn-slime {count}, rain {seconds}, night {seconds}, gift
`);
process.on("SIGINT", () => void garden.stop().then(() => process.exit(0)));
