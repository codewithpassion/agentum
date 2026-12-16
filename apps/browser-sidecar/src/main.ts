import { unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createEngine, type EngineCommand } from "@repo/browser-engine";
import { BrowserCommandRequestSchema } from "@repo/protocol/computer";
import { pipe, verify } from "./pipe.ts";
import { allowed, listenProxy } from "./proxy.ts";

const safeExtension = /\.[a-z0-9]{1,12}$/i;
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { owner, policy } = JSON.parse((await lines.next()).value) as {
  owner: string[];
  policy: string[];
};
const permit = (url: URL) => allowed(url, owner) && allowed(url, policy);
const proxy = await listenProxy(permit);
const transport = pipe();
const output = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
output({ proxy: proxy.url });
const engine = createEngine(transport, {
  clock: Date,
  destination: (origin) => (permit(new URL(origin)) ? "allow" : "deny"),
  files: {
    remove: unlink,
    async stage(bytes, fileName) {
      const extension = safeExtension.exec(fileName)?.[0] ?? "";
      const path = `${process.cwd()}/upload-${crypto.randomUUID()}${extension}`;
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      return path;
    },
  },
  id: () => crypto.randomUUID(),
  onUncontrolled: () => setTimeout(() => process.exit(1), 100),
});
async function dispatch(line: string) {
  const frame = JSON.parse(line);
  if (frame.op === "close") {
    await engine.close();
    await transport.send("Browser.close");
    process.exit(0);
  }
  if (frame.op === "verify") {
    await verify(transport);
    return { ok: true };
  }
  if (frame.op === "start") {
    await engine.start();
    return { ok: true };
  }
  const request = BrowserCommandRequestSchema.parse(frame);
  const {
    conversation_id: conversationId,
    deadline_ms: deadlineMs,
    generation,
    grant_epoch: grantEpoch,
    operation_id: operationId,
    run_id: runId,
    payload,
  } = request;
  if (payload.tool === "browser_capabilities") {
    throw new Error("unexpected command");
  }
  const command = {
    deadlineMs,
    input: payload.input,
    operationId,
    scope: {
      backend: "machine",
      conversationId,
      generation,
      grantEpoch,
      runId,
    },
    secret: payload.secret,
    tool: payload.tool,
    upload: payload.upload && {
      ...payload.upload,
      bytes: Buffer.from(frame.bytes, "base64"),
    },
  } as EngineCommand;
  const { capture, newOrigins, outcome } = await engine.execute(
    command,
    payload.navigation_policy
  );
  return {
    capture: capture && {
      ...capture,
      bytes: Buffer.from(capture.bytes).toString("base64"),
    },
    new_origins: newOrigins,
    outcome,
  };
}
for await (const line of lines) {
  try {
    output(await dispatch(line));
  } catch {
    output({ error: true });
  }
}
process.exit(0);
