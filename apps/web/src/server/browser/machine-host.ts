import type {
  DriverScope,
  EngineCommand,
  EngineResult,
} from "@repo/browser-engine";
import {
  BROWSER_TOOL_NAMES,
  browserErrorSchema,
  browserResultSchemas,
} from "@repo/protocol/browser";
import {
  BrowserCommandResultPayloadSchema,
  BrowserOpenResultPayloadSchema,
} from "@repo/protocol/computer";
import type { QueueTombstone } from "@repo/services/browser/browser-state";
import type { BrowserHost } from "@repo/services/browser/ports";
import { z } from "zod";

const relay = (env: Env, machineId: string | null) => {
  if (!machineId) {
    throw new Error("Missing machine");
  }
  return env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(machineId));
};
function envelope(
  scope: Pick<
    DriverScope,
    "conversationId" | "profileId" | "generation" | "grantEpoch" | "runId"
  >,
  operationId: string = crypto.randomUUID(),
  deadlineMs = Date.now() + 30_000
) {
  return {
    conversation_id: scope.conversationId,
    deadline_ms: deadlineMs,
    generation: scope.generation,
    grant_epoch: scope.grantEpoch,
    operation_id: operationId,
    profile_id: scope.profileId,
    run_id: scope.runId,
  };
}
const send = async (env: Env, machineId: string | null, message: unknown) => {
  const response = await relay(env, machineId).browserRequest(message);
  if (!response.ok) {
    throw new Error("Browser relay unavailable");
  }
  return JSON.parse(response.resultJson) as unknown;
};
export const queueBrowserTombstone =
  (env: Env): QueueTombstone =>
  async (row) => {
    await send(env, row.machineId, {
      ...envelope({ ...row, runId: row.claimRunId ?? row.id }),
      op: "browser_end",
      payload: { reason: "forgotten" },
    });
  };
const captureSchema = z.object({
  bytes: z.string(),
  kind: z.enum(["screenshot", "gif"]),
  mimeType: z.enum(["image/png", "image/gif"]),
});
const replySchema = BrowserCommandResultPayloadSchema.extend({
  capture: captureSchema.optional(),
});
const encode = (bytes: Uint8Array) => {
  let result = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(result);
};
async function sendUpload(
  env: Env,
  scope: DriverScope,
  command: EngineCommand,
  fields: ReturnType<typeof envelope>
) {
  if (command.upload) {
    const { bytes, ...info } = command.upload;
    if (bytes.length > 10 * 1024 * 1024) {
      throw new Error("Upload too large");
    }
    const upload = { ...info, blob_id: crypto.randomUUID() };
    const size = 256 * 1024;
    for (let i = 0; i < Math.max(1, bytes.length); i += size) {
      const final = i + size >= bytes.length;
      // biome-ignore lint/performance/noAwaitInLoops: ordered, acknowledged chunks
      await send(env, scope.machineId, {
        ...fields,
        op: "browser_blob",
        payload: {
          blob_id: upload.blob_id,
          data_b64: encode(bytes.subarray(i, i + size)),
          final,
          seq: i / size,
          sha256: final ? info.sha256 : null,
        },
      });
    }
    return upload;
  }
}
export function machineHost(env: Env): BrowserHost {
  return {
    async capabilities(scope) {
      const status = await relay(env, scope.machineId).computerStatus();
      const cap = status.capabilities?.browser;
      const restore = scope.profileId ? "restored" : "fresh";
      const online = status.connected && cap?.private === true;
      return {
        enforcement: cap?.separate_uid ? "enforced" : "advisory",
        operations: online ? [...BROWSER_TOOL_NAMES] : [],
        popupsAttached: online,
        recording: "idle",
        restore: online ? restore : "failed",
        takeover: online,
      };
    },
    async end(scope, reason) {
      await send(env, scope.machineId, {
        ...envelope(scope),
        op: "browser_end",
        payload: { reason },
      });
    },
    async execute(scope, command, policy) {
      try {
        const fields = envelope(scope, command.operationId, command.deadlineMs);
        const upload = await sendUpload(env, scope, command, fields);
        const result = replySchema.parse(
          await send(env, scope.machineId, {
            ...fields,
            op: "browser_command",
            payload: {
              input: command.input,
              intent_id: null,
              navigation_policy: policy,
              secret: command.secret,
              tool: command.tool,
              upload,
            },
          })
        );
        const schema = browserResultSchemas[command.tool];
        const outcome = browserErrorSchema.safeParse(result.outcome);
        if (outcome.success) {
          return { newOrigins: result.new_origins, outcome: outcome.data };
        }
        const { capture } = result;
        function check() {
          if (command.tool === "browser_screenshot") {
            return browserResultSchemas.browser_screenshot
              .omit({ capture: true })
              .parse(result.outcome);
          }
          if (
            command.tool === "browser_gif" &&
            result.outcome.action === "stop"
          ) {
            return browserResultSchemas.browser_gif.options[1]
              .omit({ capture: true })
              .parse(result.outcome);
          }
          return schema.parse(result.outcome);
        }
        return {
          capture: capture && {
            ...capture,
            bytes: Uint8Array.from(atob(capture.bytes), (c) => c.charCodeAt(0)),
          },
          newOrigins: result.new_origins,
          outcome: check(),
        } as EngineResult;
      } catch {
        return {
          newOrigins: [],
          outcome: {
            code: "outcome_unknown",
            message: "Check the page before retrying.",
            ok: false,
          },
        };
      }
    },
    async open(scope) {
      try {
        return BrowserOpenResultPayloadSchema.parse(
          await send(env, scope.machineId, {
            ...envelope(scope),
            op: "browser_open",
            payload: {
              allowed_origins: scope.allowedOrigins,
              backend: "machine",
            },
          })
        );
      } catch {
        return {
          code: "offline",
          message: "Private Chromium could not start.",
          ok: false,
        };
      }
    },
    async release(scope) {
      await send(env, scope.machineId, {
        ...envelope(scope),
        op: "browser_open",
        payload: { allowed_origins: [], backend: "machine", release: true },
      }).catch(() => undefined);
    },
    save: () => Promise.resolve({ reason: "unchanged", saved: false }),
  };
}
