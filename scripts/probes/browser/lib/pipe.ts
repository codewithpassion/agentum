// The CDP pipe transport over two raw descriptors. Kept apart from probe.ts
// so the compiled sidecar pulls in node:fs only.
import { closeSync, createReadStream, writeSync } from "node:fs";
import { type CdpTransport, nulSplitter } from "./cdp.ts";

/** A CDP transport over two raw descriptors with NUL framing. */
export function pipeTransport(writeFd: number, readFd: number): CdpTransport {
  const stream = createReadStream("", { fd: readFd, highWaterMark: 1_048_576 });
  const closeHandlers: (() => void)[] = [];
  let onMessage: (message: string) => void = () => undefined;
  stream.on(
    "data",
    nulSplitter((message) => onMessage(message)) as (chunk: unknown) => void
  );
  stream.on("close", () => {
    for (const handler of closeHandlers) {
      handler();
    }
  });
  return {
    close: () => {
      try {
        closeSync(writeFd);
      } catch {
        // already closed
      }
      stream.destroy();
    },
    onClose: (handler) => closeHandlers.push(handler),
    onMessage: (handler) => {
      onMessage = handler;
    },
    send: (message) => {
      const bytes = Buffer.from(`${message}\0`);
      let offset = 0;
      while (offset < bytes.length) {
        offset += writeSync(writeFd, bytes, offset);
      }
    },
  };
}
