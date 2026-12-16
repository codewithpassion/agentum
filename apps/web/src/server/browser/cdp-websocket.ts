// The engine's CDP transport over a WebSocket: Browser Run's `connectSession`
// upgrade in the Durable Object, or Chromium's `--remote-debugging-port` in
// the conformance test. Pure: nothing here imports `cloudflare:workers`.
import {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";

/** What the adapter needs of a WebSocket. The Workers and the Bun `WebSocket` both fit. */
export interface CdpSocket {
  addEventListener: {
    (type: "message", listener: (event: { data: unknown }) => void): void;
    (type: "close" | "error", listener: () => void): void;
  };
  close: () => void;
  send: (data: string) => void;
}

interface Reply {
  error?: { message?: string };
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  sessionId?: string;
}

const decoder = new TextDecoder();
const text = (data: unknown): string => {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return decoder.decode(data);
  }
  return "";
};

/**
 * Adapts a socket to `CdpTransport`. Replies resolve by id; every other
 * message is an event. On close or error the transport emits
 * `TRANSPORT_CLOSED` once and rejects every pending and later send.
 */
export function cdpWebSocket(socket: CdpSocket): {
  close: () => void;
  transport: CdpTransport;
} {
  const listeners = new Set<(event: CdpEvent) => void>();
  const pending = new Map<
    number,
    {
      reject: (error: Error) => void;
      resolve: (value: Reply["result"]) => void;
    }
  >();
  let sequence = 0;
  let closed = false;
  const emit = (event: CdpEvent) => {
    for (const listener of [...listeners]) {
      listener(event);
    }
  };
  const shut = () => {
    if (closed) {
      return;
    }
    closed = true;
    for (const { reject } of pending.values()) {
      reject(new Error("CDP connection closed"));
    }
    pending.clear();
    emit({ method: TRANSPORT_CLOSED, params: {} });
  };
  socket.addEventListener("message", ({ data }) => {
    let message: Reply;
    try {
      message = JSON.parse(text(data));
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        waiter?.reject(new Error(message.error.message ?? "CDP error"));
      } else {
        waiter?.resolve(message.result ?? {});
      }
    } else if (message.method) {
      emit({
        method: message.method,
        params: message.params ?? {},
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
      });
    }
  });
  socket.addEventListener("close", shut);
  socket.addEventListener("error", shut);
  const transport: CdpTransport = {
    on(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send(method, params, sessionId) {
      if (closed) {
        return Promise.reject(new Error("CDP connection closed"));
      }
      sequence += 1;
      const id = sequence;
      return new Promise((resolve, reject) => {
        pending.set(id, { reject, resolve: (value) => resolve(value ?? {}) });
        try {
          socket.send(
            JSON.stringify({
              id,
              method,
              params: params ?? {},
              ...(sessionId ? { sessionId } : {}),
            })
          );
        } catch {
          pending.delete(id);
          shut();
          reject(new Error("CDP connection closed"));
        }
      });
    },
  };
  return {
    close() {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      shut();
    },
    transport,
  };
}
