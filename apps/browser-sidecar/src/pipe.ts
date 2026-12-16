import { createReadStream, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";

type Json = Record<string, unknown>;
export function pipe(writeFd = 3, readFd = 4) {
  const output = createReadStream("", { fd: readFd, highWaterMark: 1_048_576 });
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: Json) => void; reject: (error: Error) => void }
  >();
  const listeners = new Set<(event: CdpEvent) => void>();
  let closed = false;
  function close() {
    if (closed) {
      return;
    }
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(new Error("Browser closed"));
    }
    pending.clear();
    for (const listener of listeners) {
      listener({ method: TRANSPORT_CLOSED, params: {} });
    }
  }
  output.on("error", close);
  output.on("close", close);
  let rest = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    const messages = (rest + chunk).split("\0");
    rest = messages.pop() ?? "";
    for (const line of messages) {
      const msg = JSON.parse(line);
      if (msg.id) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          waiter?.reject(new Error(msg.error.message));
        } else {
          waiter?.resolve(msg.result);
        }
      } else {
        for (const listener of listeners) {
          listener(msg);
        }
      }
    }
  });
  const transport: CdpTransport = {
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    send(method, params, sessionId) {
      return new Promise((resolve, reject) => {
        if (closed) {
          throw new Error("Browser closed");
        }
        sequence += 1;
        const id = sequence;
        pending.set(id, { reject, resolve });
        const bytes = Buffer.from(
          `${JSON.stringify({ id, method, params, sessionId })}\0`
        );
        let offset = 0;
        while (offset < bytes.length) {
          offset += writeSync(writeFd, bytes, offset);
        }
      });
    },
  };
  return transport;
}

export async function verify({ send }: CdpTransport) {
  const { targetId } = await send("Target.createTarget", {
    url: "chrome://sandbox",
  });
  const { sessionId } = await send("Target.attachToTarget", {
    flatten: true,
    targetId,
  });
  for (let i = 0; i < 60; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: wait for the Chrome diagnostics page to load
    const { result } = await send(
      "Runtime.evaluate",
      { expression: "document.body?.innerText", returnByValue: true },
      String(sessionId)
    );
    if (
      String((result as Json).value).includes("You are adequately sandboxed")
    ) {
      await send("Target.closeTarget", { targetId });
      return;
    }
    await delay(100);
  }
  throw new Error("Chromium sandbox unavailable");
}
