// The engine's only way to reach a browser: one browser-level CDP connection
// in flat session mode (docs/v4/browser-control.md, "One service, one engine,
// four hosts", rule 2). Each host adapts its own channel to it: Browser Run's
// `connectSession` WebSocket, a `--remote-debugging-pipe`, or
// `chrome.debugger` in the extension.

/** A CDP event, or the transport's own close notice. */
export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  /** The flat-mode target session the event came from; absent for browser-level events. */
  sessionId?: string;
}

/**
 * The method of the event a transport emits once when its connection is gone.
 * The engine then treats the browser as uncontrolled (rule 3).
 */
export const TRANSPORT_CLOSED = "Transport.closed";

export interface CdpTransport {
  /**
   * Subscribes to every event on the connection, all sessions included.
   * Returns the unsubscribe.
   */
  on: (listener: (event: CdpEvent) => void) => () => void;
  /**
   * Sends one CDP command and resolves with its result, or rejects with the
   * protocol error. `sessionId` addresses an attached target; omit it for the
   * browser itself.
   */
  send: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ) => Promise<Record<string, unknown>>;
}
