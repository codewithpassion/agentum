// A minimal Chrome DevTools Protocol client for the B1 probes. It speaks flat
// sessions over any transport that moves whole JSON messages, so the same code
// drives a `--remote-debugging-pipe` browser, a WebSocket endpoint and, inside
// the probe Worker, a Browser Run connection.

export interface CdpTransport {
  close: () => void;
  onClose: (handler: () => void) => void;
  onMessage: (handler: (message: string) => void) => void;
  send: (message: string) => void;
}

type Params = Record<string, unknown>;
type EventHandler = (params: Params, sessionId: string | undefined) => void;

interface Pending {
  method: string;
  reject: (error: Error) => void;
  resolve: (result: Params) => void;
}

export class CdpError extends Error {
  readonly code: number | undefined;
  constructor(method: string, message: string, code?: number) {
    super(`${method}: ${message}`);
    this.code = code;
  }
}

export class Cdp {
  private closedAt: number | undefined;
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly transport: CdpTransport;

  constructor(transport: CdpTransport) {
    this.transport = transport;
    transport.onMessage((raw) => this.receive(raw));
    transport.onClose(() => {
      this.closedAt = Date.now();
      for (const entry of this.pending.values()) {
        entry.reject(new CdpError(entry.method, "connection closed"));
      }
      this.pending.clear();
    });
  }

  send(
    method: string,
    params: Params = {},
    sessionId?: string
  ): Promise<Params> {
    if (this.closedAt !== undefined) {
      return Promise.reject(new CdpError(method, "connection closed"));
    }
    const id = this.nextId;
    this.nextId += 1;
    const message: Params = { id, method, params };
    if (sessionId) {
      message.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, reject, resolve });
      this.transport.send(JSON.stringify(message));
    });
  }

  on(method: string, handler: EventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  waitFor(
    method: string,
    timeoutMs: number,
    match: (params: Params, sessionId: string | undefined) => boolean = () =>
      true
  ): Promise<{ params: Params; sessionId: string | undefined }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(
          new Error(`timed out after ${timeoutMs} ms waiting for ${method}`)
        );
      }, timeoutMs);
      const off = this.on(method, (params, sessionId) => {
        if (match(params, sessionId)) {
          clearTimeout(timer);
          off();
          resolve({ params, sessionId });
        }
      });
    });
  }

  get closed(): boolean {
    return this.closedAt !== undefined;
  }

  close(): void {
    this.transport.close();
  }

  private receive(raw: string): void {
    const message = JSON.parse(raw) as {
      error?: { code?: number; message?: string };
      id?: number;
      method?: string;
      params?: Params;
      result?: Params;
      sessionId?: string;
    };
    if (typeof message.id === "number") {
      const entry = this.pending.get(message.id);
      if (!entry) {
        return;
      }
      this.pending.delete(message.id);
      if (message.error) {
        entry.reject(
          new CdpError(
            entry.method,
            message.error.message ?? "error",
            message.error.code
          )
        );
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) {
      for (const handler of this.handlers.get(message.method) ?? []) {
        handler(message.params ?? {}, message.sessionId);
      }
    }
  }
}

/** A transport over a standard WebSocket (bun, browsers and Workers). */
export function webSocketTransport(socket: WebSocket): CdpTransport {
  return {
    close: () => socket.close(),
    onClose: (handler) => socket.addEventListener("close", handler),
    onMessage: (handler) =>
      socket.addEventListener("message", (event) => {
        handler(
          typeof event.data === "string"
            ? event.data
            : new TextDecoder().decode(event.data)
        );
      }),
    send: (message) => socket.send(message),
  };
}

/** Opens a WebSocket and resolves once it is connected. */
export function openWebSocket(
  url: string,
  timeoutMs = 15_000
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(
      () => reject(new Error(`WebSocket ${url} did not open`)),
      timeoutMs
    );
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebSocket failed to open"));
    });
  });
}

/**
 * Splits a NUL-separated CDP pipe stream into messages. Chromium writes one
 * JSON message per NUL on `--remote-debugging-pipe`.
 */
export function nulSplitter(
  onMessage: (message: string) => void
): (chunk: Uint8Array) => void {
  const decoder = new TextDecoder();
  let buffered = "";
  return (chunk) => {
    buffered += decoder.decode(chunk, { stream: true });
    let end = buffered.indexOf("\0");
    while (end !== -1) {
      onMessage(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      end = buffered.indexOf("\0");
    }
  };
}
