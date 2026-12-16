import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import {
  createEngine,
  type DriverCapabilities,
  type DriverScope,
  type Engine,
  type EngineCommand,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";
import { launch, work } from "./chrome.ts";
import { scopedTransport } from "./context.ts";
import { allowed, listenProxy } from "./proxy.ts";
import {
  type Body,
  type Chunk,
  lost,
  type RequestBody,
  socketPath,
} from "./rpc.ts";

// BC.0 measured 245 MiB base + 144 MiB per loaded context. Budget
// 1.5 GiB of standard-4 for Chromium, leaving headroom for larger sites.
const capacity = Math.floor((1536 - 245) / 144);
const browser = await launch();
let stopping = false;
// A dead Chromium cannot accept a fresh context. Discard this daemon too,
// so a later open can restore from the last durable checkpoint.
browser.transport.on(({ method }) => {
  if (method === TRANSPORT_CLOSED && !stopping) {
    browser.stop();
    process.exit(1);
  }
});
interface Context {
  active: boolean;
  bind: ReturnType<typeof scopedTransport>["bind"];
  close: () => Promise<void>;
  engine: Engine;
  exported: () => void;
  needsExport: () => Promise<boolean>;
  origins: string[];
  restore: DriverCapabilities["restore"];
  saving: boolean;
  scope: DriverScope;
}
const safeExtension = /\.[a-z0-9]{1,12}$/i;
const contexts = new Map<string, Context>();
async function create(scope: DriverScope) {
  const permit = (url: URL) => allowed(url, scope.allowedOrigins);
  const proxy = await listenProxy(permit);
  const { browserContextId } = await browser.transport
    .send("Target.createBrowserContext", {
      proxyBypassList: "<-loopback>",
      proxyServer: proxy.url,
    })
    .catch((error) => {
      proxy.close();
      throw error;
    });
  const scoped = scopedTransport(browser.transport, String(browserContextId));
  const engine = createEngine(scoped.transport, {
    clock: Date,
    destination: (origin) => (permit(new URL(origin)) ? "allow" : "deny"),
    files: {
      remove: (path) => rm(path, { force: true }),
      async stage(bytes, fileName) {
        const extension = safeExtension.exec(fileName)?.[0] ?? "";
        const path = `${work}/${randomUUID()}${extension}`;
        await writeFile(path, bytes, { flag: "wx", mode: 0o644 });
        return path;
      },
    },
    id: randomUUID,
  });
  const close = async () => {
    contexts.delete(scope.conversationId);
    scoped.off();
    proxy.close();
    await engine.close();
    await browser.transport.send("Target.disposeBrowserContext", {
      browserContextId,
    });
  };
  const ctx: Context = {
    active: false,
    bind: scoped.bind,
    close,
    engine,
    exported: scoped.exported,
    needsExport: scoped.needsExport,
    origins: [],
    restore: "fresh",
    saving: false,
    scope,
  };
  try {
    await engine.start();
  } catch (error) {
    await close();
    throw error;
  }
  contexts.set(scope.conversationId, ctx);
  return ctx;
}
function navigation(command: EngineCommand) {
  if (
    command.navigationAuthorized &&
    (command.tool === "browser_navigate" || command.tool === "browser_new_tab")
  ) {
    return command.input.url;
  }
}
type Action = Exclude<RequestBody, { op: "sleep" | "chunk" }>;
async function open(input: Action, live?: Context): Promise<Body> {
  if (
    live &&
    (!live.engine.controlled() ||
      live.scope.generation !== input.scope.generation ||
      JSON.stringify(live.scope.allowedOrigins) !==
        JSON.stringify(input.scope.allowedOrigins))
  ) {
    if (!input.resumeOnly) {
      await live.close();
    }
  } else if (live) {
    if (live.scope.runId !== input.scope.runId) {
      live.bind();
    }
    live.scope = input.scope;
    return { opened: { resumed: true } };
  }
  if (input.resumeOnly) {
    return {};
  }
  if (contexts.size >= capacity) {
    return {
      opened: {
        code: "busy",
        message: "The VM browser is at capacity.",
        ok: false,
      },
    };
  }
  const ctx = await create(input.scope);
  ctx.origins = input.origins ?? [];
  if (input.state) {
    try {
      const { trimmed } = await ctx.engine.restoreState(input.state);
      ctx.restore = trimmed || input.state.trimmed ? "partial" : "restored";
    } catch {
      await ctx.close();
      return { opened: lost };
    }
  }
  return { opened: { resumed: false } };
}
async function dispatch(input: Action): Promise<Body> {
  const { scope } = input;
  const ctx = contexts.get(scope.conversationId);
  if (input.op === "open") {
    return await open(input, ctx);
  }
  if (!ctx || ctx.scope.generation !== scope.generation) {
    return { restore: "failed", result: { newOrigins: [], outcome: lost } };
  }
  if (input.op === "end") {
    await ctx.close();
    return {};
  }
  if (input.op === "release") {
    if (ctx.scope.runId === scope.runId) {
      ctx.bind();
    }
    return {};
  }
  if (input.op === "capabilities") {
    return { recording: ctx.engine.recording?.(), restore: ctx.restore };
  }
  if (ctx.active || ctx.saving) {
    return {
      result: {
        newOrigins: [],
        outcome: { code: "busy", message: "Browser is busy.", ok: false },
      },
      saved: { reason: "unchanged", saved: false },
    };
  }
  if (input.op === "save") {
    ctx.saving = true;
    try {
      await ctx.engine.dismissIdleDialogs();
      if (input.periodic && !(await ctx.needsExport())) {
        return { saved: { reason: "unchanged", saved: false } };
      }
      const { state } = await ctx.engine.exportState(ctx.origins);
      ctx.exported();
      return { state };
    } finally {
      ctx.saving = false;
    }
  }
  if (input.op !== "execute" || scope.runId !== ctx.scope.runId) {
    return { result: { newOrigins: [], outcome: lost } };
  }
  const cmd = input.command;
  if (cmd.upload) {
    cmd.upload.bytes = Buffer.from(String(cmd.upload.bytes), "base64");
  }
  ctx.active = true;
  ctx.bind(input.claim, navigation(cmd));
  try {
    const result = await ctx.engine.execute(cmd, input.policy);
    if (!ctx.engine.controlled()) {
      await ctx.close();
    }
    return { result };
  } finally {
    ctx.bind();
    ctx.active = false;
  }
}

const chunks = new Map<string, string>();
function chunk(data: string): Chunk {
  const limit = 240 * 1024;
  if (data.length <= limit) {
    return { data };
  }
  const next = randomUUID();
  chunks.set(next, data.slice(limit));
  setTimeout(() => chunks.delete(next), 60_000).unref();
  return { data: data.slice(0, limit), next };
}
async function reply(input: RequestBody): Promise<Chunk> {
  if (input.op === "chunk") {
    const data = chunks.get(input.id);
    chunks.delete(input.id);
    if (!data) {
      throw new Error("Chunk expired");
    }
    return chunk(data);
  }
  if (input.op === "sleep") {
    stopping = true;
    await Promise.allSettled([...contexts.values()].map((ctx) => ctx.close()));
    browser.stop();
    server.close();
    return chunk("{}");
  }
  const body = await dispatch(input);
  return chunk(
    JSON.stringify(body, (_key, value) =>
      value instanceof Uint8Array
        ? Buffer.from(value).toString("base64")
        : value
    )
  );
}
const server = createServer((req, res) => {
  text(req)
    .then((raw) => reply(JSON.parse(raw)))
    .then((output) => res.end(JSON.stringify(output)))
    .catch(() => res.writeHead(500).end());
});
server.listen(socketPath, () => process.send?.("ready"));
