// Messages between the extension and the agentum daemon, through the native
// host (wire contract section 3). The daemon is trusted but parsed strictly,
// so a malformed frame drops the session instead of reaching the engine.
import { z } from "zod";

const hex = (length: number) =>
  z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));

export const PROTOCOL_VERSION = 1;

export const challengeSchema = z.object({
  nonce: hex(64),
  paired: z.boolean(),
  type: z.literal("challenge"),
});
export const readySchema = z.object({
  session: hex(64),
  type: z.literal("ready"),
});
export const refusedSchema = z.object({
  reason: z.string().max(64),
  type: z.literal("refused"),
});
export const handshakeReplySchema = z.discriminatedUnion("type", [
  challengeSchema,
  readySchema,
  refusedSchema,
]);
export type HandshakeReply = z.infer<typeof handshakeReplySchema>;

export const offerSchema = z.object({
  conversationId: z.string().min(1).max(200),
  epoch: z.number().int().positive(),
  expiresMs: z.number().int(),
  origins: z.array(z.string().min(1).max(2048)).max(50),
  pairingCode: z.string().regex(/^[A-Z0-9]{4,8}$/),
  ready: z.boolean(),
  reason: z.string().max(500),
  requestId: z.string().min(1).max(96),
});
export type Offer = z.infer<typeof offerSchema>;

export const wireCommandSchema = z.object({
  deadlineMs: z.number().int().positive(),
  input: z.record(z.string(), z.json()),
  navigationPolicy: z
    .object({
      approvedOrigins: z.array(z.string()),
      newDestinations: z.boolean(),
      visitedOrigins: z.array(z.string()),
    })
    .optional(),
  operationId: z.string().min(1).max(96),
  scope: z.object({
    backend: z.literal("shared_tab"),
    conversationId: z.string().min(1).max(200),
    generation: z.number().int().nonnegative(),
    grantEpoch: z.number().int().positive(),
    runId: z.string().min(1).max(200),
  }),
  secret: z
    .object({
      allowedHosts: z.array(z.string()),
      name: z.string(),
      value: z.string(),
    })
    .optional(),
  tool: z.string().min(1).max(64),
  upload: z
    .object({
      bytes_b64: z.string().optional(),
      fileName: z.string(),
      mimeType: z.string(),
      path: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
});
export type WireCommand = z.infer<typeof wireCommandSchema>;

export const daemonBodySchema = z.discriminatedUnion("type", [
  z.object({
    offers: z.array(offerSchema).max(100),
    type: z.literal("offers"),
  }),
  z.object({
    command: wireCommandSchema,
    epoch: z.number().int().positive(),
    id: z.string().min(1).max(200),
    type: z.literal("command"),
  }),
  z.object({
    epoch: z.number().int().positive(),
    reason: z.string().max(200).optional(),
    state: z.enum(["active", "ended"]),
    type: z.literal("grant_state"),
  }),
  z.object({
    epoch: z.number().int().positive(),
    reason: z.string().max(200),
    type: z.literal("end_grant"),
  }),
]);
export type DaemonBody = z.infer<typeof daemonBodySchema>;

export type GrantEndReason =
  | "stop"
  | "detach"
  | "tab_replaced"
  | "navigation"
  | "closed";

export interface WireCapture {
  /** Base64 of the captured bytes. */
  bytes: string;
  kind: "screenshot" | "gif";
  mimeType: "image/png" | "image/gif";
}

export interface WireResult {
  capture?: WireCapture;
  new_origins: string[];
  outcome: unknown;
}

export type ExtensionBody =
  | { type: "heartbeat" }
  | { type: "remove_upload"; epoch: number; path: string }
  | { epoch: number; origin: string; requestId: string; type: "granted" }
  | { epoch: number; reason: GrantEndReason; type: "grant_ended" }
  | { id: string; result: WireResult; type: "result" };
