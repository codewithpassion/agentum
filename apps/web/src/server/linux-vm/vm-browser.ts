import type { DriverScope } from "@repo/browser-engine";
import type { BrowserStateStore } from "@repo/services/browser/browser-state";
import type { Claim } from "../../../container/browser/policy.ts";
import {
  type Body,
  type BrowserCall,
  type Chunk,
  lost,
  type Reply,
  type RequestBody,
} from "../../../container/browser/rpc.ts";
import type { VmContainer, VmStorage } from "./vm-core.ts";

const key = "browser-contexts";
const failed: Reply = { saved: { reason: "failed", saved: false } };
async function invoke(
  container: VmContainer,
  input: RequestBody
): Promise<Body> {
  const parts: string[] = [];
  let body: RequestBody = input;
  const signal = AbortSignal.timeout(60_000);
  for (let count = 0; count < 128; count += 1) {
    const encoded = JSON.stringify(body, (_, value) =>
      value instanceof Uint8Array ? encode(value) : value
    );
    // biome-ignore lint/performance/noAwaitInLoops: each reply carries the next chunk handle
    const child = await container.exec(
      ["/usr/local/bin/node", "/opt/agentum-browser/helper.js"],
      { signal, stdin: new Response(encoded).body ?? undefined }
    );
    const [code, output] = await Promise.all([
      child.exitCode,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) {
      throw new Error("VM browser helper failed");
    }
    const chunk: Chunk = JSON.parse(output);
    parts.push(chunk.data);
    if (!chunk.next) {
      const reply: Body = JSON.parse(parts.join(""));
      const capture = reply.result?.capture;
      if (capture) {
        capture.bytes = Uint8Array.from(atob(String(capture.bytes)), (ch) =>
          ch.charCodeAt(0)
        );
      }
      return reply;
    }
    body = { id: chunk.next, op: "chunk" };
  }
  throw new Error("VM browser reply too large");
}
function encode(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function vmBrowser(
  container: VmContainer,
  storage: VmStorage,
  states?: () => BrowserStateStore
) {
  const scopes = async () => (await storage.get<DriverScope[]>(key)) ?? [];
  const rpc = (input: RequestBody) => invoke(container, input);
  const current = async (scope: DriverScope) => {
    const row = await states?.().current(scope);
    return row &&
      row.generation === scope.generation &&
      (!scope.stateId || scope.stateId === row.id)
      ? row
      : null;
  };
  async function open(scope: DriverScope) {
    const store = states?.();
    const row = await current(scope);
    if (!(store && row)) {
      return { opened: lost };
    }
    const known = (await scopes()).some(
      (s) =>
        s.conversationId === scope.conversationId &&
        s.generation === scope.generation
    );
    if (known) {
      const live = await rpc({ op: "open", resumeOnly: true, scope });
      if (live.opened) {
        return live;
      }
    }
    const saved = await store.load(row);
    if (saved.kind === "session_lost") {
      return { opened: lost };
    }
    const reply = await rpc({
      op: "open",
      origins: await store.origins(row),
      scope,
      state: saved.kind === "state" ? saved.state : undefined,
    });
    if (reply.opened && "resumed" in reply.opened) {
      const others = (await scopes()).filter(
        (s) => s.conversationId !== scope.conversationId
      );
      // Only identities survive DO eviction. No tokens, URLs or state blobs.
      await storage.put(key, [
        ...others,
        { ...scope, allowedOrigins: [], stateId: row.id },
      ]);
    }
    return reply;
  }
  async function save(scope: DriverScope, periodic = false): Promise<Reply> {
    const row = await current(scope);
    const store = states?.();
    if (!(row && store)) {
      return failed;
    }
    try {
      const { state, saved } = await rpc({
        op: "save",
        periodic: periodic && !row.durabilityDegradedAt,
        scope,
      });
      if (saved) {
        return { saved };
      }
      if (state) {
        const result = await store.save(row, state);
        if (result.saved) {
          return { saved: result };
        }
        if (result.reason !== "fenced") {
          return { saved: { reason: result.reason, saved: false } };
        }
        return failed;
      }
    } catch {
      // No usable export. Keep the last checkpoint.
    }
    await store.degrade(row);
    return failed;
  }
  async function end(scope: DriverScope) {
    const live = await scopes();
    const others = live.filter(
      (s) =>
        s.conversationId !== scope.conversationId ||
        s.generation !== scope.generation
    );
    if (container.running && others.length !== live.length) {
      await rpc({ op: "end", scope });
      if (!others.length) {
        await rpc({ op: "sleep" });
      }
    }
    await storage.put(key, others);
    return {};
  }
  async function browser(input: BrowserCall, claim?: Claim): Promise<Reply> {
    const { scope, op } = input;
    if (op === "open") {
      return await open(scope);
    }
    if (op === "end") {
      return await end(scope);
    }
    if (!container.running) {
      return failed;
    }
    if (op === "release") {
      if (
        (await scopes()).some(
          (s) =>
            s.conversationId === scope.conversationId &&
            s.generation === scope.generation
        )
      ) {
        await rpc(input);
        await save(scope);
      }
      return {};
    }
    if (op === "save") {
      return await save(scope);
    }
    if (op === "execute") {
      const cmd = input.command.scope;
      if (
        !claim ||
        cmd.runId !== scope.runId ||
        cmd.backend !== "vm" ||
        cmd.conversationId !== scope.conversationId ||
        cmd.generation !== scope.generation ||
        !(await current(scope))
      ) {
        return { result: { newOrigins: [], outcome: lost } };
      }
    }
    return await rpc({ ...input, claim });
  }
  async function checkpoint(sleep: boolean, requireClose = false) {
    if (!states) {
      return;
    }
    const live = await scopes();
    if (!live.length) {
      return;
    }
    for (const scope of live) {
      // biome-ignore lint/performance/noAwaitInLoops: only one large export in memory
      await save(scope, !sleep).catch(() => undefined);
    }
    if (sleep) {
      // At idle, container destruction also closes the browser. A location
      // change keeps the VM up, so it must confirm shutdown first.
      const close = rpc({ op: "sleep" });
      await (requireClose ? close : close.catch(() => undefined));
      await storage.delete(key);
    }
  }
  async function crashed() {
    if (!states) {
      return;
    }
    const live = await scopes();
    await Promise.all(
      live.map(async (scope) => {
        const row = await current(scope);
        if (row) {
          await states().degrade(row);
        }
      })
    );
    if (live.length) {
      await storage.delete(key);
    }
  }
  return { browser, checkpoint, crashed };
}
