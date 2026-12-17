/** The part of the browser's WebSocket the overlay uses, so tests can pass the `ws` package's client. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: { data: any }) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  onerror: ((ev: any) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;
export const OPEN = 1;
