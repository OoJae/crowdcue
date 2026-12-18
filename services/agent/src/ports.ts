import type { Channel, GetInvoiceResult, Hash256, InvoiceResult, NewInvoiceParams } from "@crowdcue/fiber-rpc";
import type { FireMessage, GameStatus, MusicStatus, ObsStatus, SpeechStatus, StreamerbotStatus, VtsStatus } from "@crowdcue/protocol";

/** The part of fnn's RPC the agent uses. `FiberRpc` satisfies it; tests pass a fake. */
export interface FnnPort {
  newInvoice(p: NewInvoiceParams): Promise<InvoiceResult>;
  getInvoice(hash: Hash256): Promise<GetInvoiceResult>;
  settleInvoice(hash: Hash256, preimage: Hash256): Promise<null>;
  cancelInvoice(hash: Hash256): Promise<GetInvoiceResult>;
  listChannels(p?: { include_closed?: boolean }): Promise<Channel[]>;
}

export interface OverlayState {
  connected: boolean;
  /** From the overlay's `window.obsstudio`; null when unknown or outside OBS. */
  onAir: boolean | null;
  /** Outside OBS: the overlay's page is hidden (a background tab), so it can't play effects. */
  hidden?: boolean;
  /** Null until the overlay has reported. */
  vts: VtsStatus | null;
  /** Null until the overlay has reported it; an overlay reports it only when an effect uses OBS. */
  obs: ObsStatus | null;
  /** Null until the overlay has reported it; an overlay reports it only when an effect reads messages. */
  speech: SpeechStatus | null;
  /** Null until the overlay has reported it; an overlay reports it only when an effect plays requests. */
  music: MusicStatus | null;
  game: GameStatus | null;
  /** Null until the overlay has reported it; an overlay reports it only when an effect runs a Streamer.bot action. */
  streamerbot?: StreamerbotStatus | null;
}

/** The overlay connection as the engine sees it. */
export interface OverlayPort {
  state(): OverlayState;
  /** False when there is no overlay to send to. */
  fire(msg: FireMessage): boolean;
}
