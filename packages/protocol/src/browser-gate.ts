// The pre-call gate contract (docs/v4/browser-control.md, "Approvals and
// requests" rule 1, with open item 6). Every runtime asks the server before a
// tool call; the server owns the decision and opens any request itself.
// Browser safe.

import { z } from "zod";
import { BROWSER_LIMITS } from "./browser.ts";

const encoder = new TextEncoder();

/**
 * A client sends this flag to announce it speaks the new reply shape. Without
 * it the reply carries only `required`, because older binaries deny every
 * tool when the reply has fields they do not expect.
 */
export const BROWSER_GATE_CAPABILITY = "browser-gate-v1";

/**
 * How the runtime answers the call afterwards. `custom_tool` calls on managed
 * runs (`request_human_takeover`) are answered with `sendCustomToolResult`,
 * other calls are confirmed or denied (open items 6 and 7).
 */
export const GATE_CALL_KINDS = ["tool", "custom_tool"] as const;
export type GateCallKind = (typeof GATE_CALL_KINDS)[number];

const gateInput = z
  .json()
  .refine(
    (value) =>
      encoder.encode(JSON.stringify(value)).byteLength <=
      BROWSER_LIMITS.maxGateInputBytes,
    { message: `input is over ${BROWSER_LIMITS.maxGateInputBytes} bytes` }
  );

/**
 * The body a runtime posts to `needs-approval`. The run comes from the route
 * (machine runs) or the caller (cloud and managed). `input` is the full tool
 * input; an old client sends none and so fails closed on input rules.
 */
export const gateRequestBodySchema = z.strictObject({
  capability: z.literal(BROWSER_GATE_CAPABILITY).optional(),
  input: gateInput.optional(),
  kind: z.enum(GATE_CALL_KINDS).optional(),
  toolKey: z.string().min(1).max(200),
  toolUseId: z.string().min(1).max(200).optional(),
});
export type GateRequestBody = z.infer<typeof gateRequestBodySchema>;

/** What the server function `evaluateBrowserGate` takes. */
export const gateRequestSchema = gateRequestBodySchema
  .omit({ capability: true })
  .extend({ runId: z.string().min(1).max(200) });
export type GateRequest = z.infer<typeof gateRequestSchema>;

/**
 * The kind of request a wait is on, so the runtime reads its outcome right:
 * an `approval` or `browser_grant` allows or denies the call, a `takeover`
 * always answers the call with the outcome text.
 */
export const GATE_REQUEST_KINDS = [
  "approval",
  "browser_grant",
  "takeover",
] as const;
export type GateRequestKind = (typeof GATE_REQUEST_KINDS)[number];

/** The decision, before it is shaped for a client. */
export type GateDecision =
  | { action: "allow"; intentId?: string }
  | { action: "wait"; requestId: string; requestKind: GateRequestKind };

/** The reply an unflagged client gets: today's shape. */
export const legacyGateReplySchema = z.strictObject({
  required: z.boolean(),
});

/** The reply a flagged client gets. `required` stays for its older code paths. */
export const gateReplySchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("allow"),
    intentId: z.string().min(1).max(96).optional(),
    required: z.literal(false),
  }),
  z.strictObject({
    action: z.literal("wait"),
    requestId: z.string().min(1).max(200),
    requestKind: z.enum(GATE_REQUEST_KINDS),
    required: z.literal(true),
  }),
]);
export type GateReply = z.infer<typeof gateReplySchema>;
export type LegacyGateReply = z.infer<typeof legacyGateReplySchema>;

/**
 * Shapes a decision for the client that asked. An unflagged client learns
 * only whether a person is needed; it then opens the request itself as today.
 */
export const gateReplyFor = (
  decision: GateDecision,
  flagged: boolean
): GateReply | LegacyGateReply => {
  if (!flagged) {
    return { required: decision.action === "wait" };
  }
  if (decision.action === "wait") {
    return {
      action: "wait",
      requestId: decision.requestId,
      requestKind: decision.requestKind,
      required: true,
    };
  }
  return {
    action: "allow",
    ...(decision.intentId === undefined ? {} : { intentId: decision.intentId }),
    required: false,
  };
};
