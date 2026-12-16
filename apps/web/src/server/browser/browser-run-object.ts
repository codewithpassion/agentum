// The Browser Run conversation Durable Object, named by
// `browserRunObjectName` (`workspace:agent:conversation:browser_run`). It owns
// one conversation's Browser Run browser (docs/v4/browser-control.md, "Browser
// Run driver"). The logic is in `browser-run-core.ts`; this class wires the
// native binding, storage, the alarm and the services into it.
import { DurableObject } from "cloudflare:workers";
import { createEngine, type EngineUpload } from "@repo/browser-engine";
import { BROWSER_LIMITS } from "@repo/protocol/browser";
import type { BrowserRunHost } from "@repo/services/browser/ports";
import { compose } from "../compose.ts";
import { createBrowserRunCore } from "./browser-run-core.ts";
import type { CdpSocket } from "./cdp-websocket.ts";

type Args<K extends keyof BrowserRunHost> = Parameters<BrowserRunHost[K]>;

export class BrowserRunConversation extends DurableObject<Env> {
  readonly #core: ReturnType<typeof createBrowserRunCore>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    let services: ReturnType<typeof compose>["services"] | undefined;
    const composed = () => {
      services ??= compose(
        env,
        import.meta.env.DEV,
        (work) => ctx.waitUntil(work),
        ctx.exports
      ).services;
      return services;
    };
    this.#core = createBrowserRunCore({
      audit: (entry) => composed().browserSessions.auditLifecycle(entry),
      binding: {
        acquire: (options) => env.BROWSER.acquire(options),
        closeSession: (sessionId) => env.BROWSER.closeSession(sessionId),
        async connectSession(sessionId): Promise<CdpSocket> {
          const connection = await env.BROWSER.connectSession(sessionId);
          const response = await connection.webSocket.fetch(
            "https://browser-binding.invalid",
            { headers: { Upgrade: "websocket" } }
          );
          const socket = response.webSocket;
          if (!socket) {
            throw new Error("Browser Run did not return a WebSocket");
          }
          socket.accept();
          return socket;
        },
        getLiveView: (sessionId, options) =>
          env.BROWSER.getLiveView(sessionId, options),
      },
      clock: Date,
      createEngine,
      deleteAlarm: () => ctx.storage.deleteAlarm(),
      id: () => crypto.randomUUID(),
      loseSession: (key) => composed().browserGate.loseSession(key),
      setAlarm: (at) => ctx.storage.setAlarm(at),
      states: () => composed().browserStates,
      storage: ctx.storage,
      waitsPending: (key) => composed().browserSessions.waitsPending(key),
    });
  }

  override alarm(): Promise<void> {
    return this.#core.alarm();
  }

  // RPC from `browser-run-host.ts`.

  capabilities(...args: Args<"capabilities">) {
    return this.#core.capabilities(...args);
  }

  claim(...args: Args<"claim">) {
    return this.#core.claim(...args);
  }

  claimant(...args: Args<"claimant">) {
    return this.#core.claimant(...args);
  }

  end(...args: Args<"end">) {
    return this.#core.end(...args);
  }

  execute(...args: Args<"execute">) {
    return this.#core.execute(...args);
  }

  // Keep file bytes out of the serialized command. RPC carries a byte
  // stream and the engine rechecks its digest before touching the input.
  async upload(
    scope: Args<"execute">[0],
    policy: Args<"execute">[1],
    command: Extract<Args<"execute">[2], { tool: "browser_upload" }>,
    { size, ...metadata }: Omit<EngineUpload, "bytes"> & { size: number },
    body: ReadableStream<Uint8Array>
  ) {
    if (size > BROWSER_LIMITS.maxUploadBytes) {
      throw new Error("Upload too large");
    }
    const bytes = new Uint8Array(size);
    const reader = body.getReader();
    let offset = 0;
    try {
      for (;;) {
        // biome-ignore lint/performance/noAwaitInLoops: ordered byte stream
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        bytes.set(value, offset);
        offset += value.length;
      }
    } finally {
      reader.releaseLock();
    }
    if (offset !== size) {
      throw new Error("Incomplete upload");
    }
    return this.#core.execute(scope, policy, {
      ...command,
      upload: { ...metadata, bytes },
    });
  }

  handBack(...args: Args<"handBack">) {
    return this.#core.handBack(...args);
  }

  liveView(...args: Args<"liveView">) {
    return this.#core.liveView(...args);
  }

  open(...args: Args<"open">) {
    return this.#core.open(...args);
  }

  release(...args: Args<"release">) {
    return this.#core.release(...args);
  }

  save(...args: Args<"save">) {
    return this.#core.save(...args);
  }
}
