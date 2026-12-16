import { TAKEOVER_TARGET_KINDS } from "@repo/protocol/browser";
import { REQUEST_TAKEOVER_TOOL } from "@repo/protocol/requests";
import { z } from "zod";
import { ToolError } from "../result";
import { defineTool, type ToolDefinition, WRITE_CREATE } from "./define";

/** What `/mcp` answers if a client ever runs the call instead of its gate. */
export const TAKEOVER_GATE_ONLY =
  "A takeover can only be requested through the approval gate.";

/**
 * `request_human_takeover` for a machine run whose browser allows takeover
 * (docs/v4/browser-control.md, "Human handoff"). Claude Code's hook sends the
 * call to the gate, which opens the takeover, and answers it with the outcome
 * as the deny reason, so `/mcp` never runs it. If it does, it refuses and does
 * nothing else.
 */
export const takeoverTools = (): ToolDefinition[] => [
  defineTool({
    annotations: WRITE_CREATE,
    description: REQUEST_TAKEOVER_TOOL.description,
    inputSchema: z.strictObject({
      reason: z.string().min(1),
      target: z
        .enum(TAKEOVER_TARGET_KINDS)
        .optional()
        .describe(
          REQUEST_TAKEOVER_TOOL.inputSchema.properties.target.description
        ),
    }),
    name: REQUEST_TAKEOVER_TOOL.name,
    run: () => Promise.reject(new ToolError("forbidden", TAKEOVER_GATE_ONLY)),
    title: "Request a human takeover",
  }),
];
