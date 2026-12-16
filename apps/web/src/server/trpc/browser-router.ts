// The browser control procedures a person calls (docs/v4/browser-control.md).
// `agents.browserSettings` lives in the agents router.
import { z } from "zod";
import { router, workspaceProcedure } from "./init.ts";

const conversationInput = z.strictObject({
  conversationId: z.string().min(1).max(200),
});

export const browserRouter = router({
  /** "Forget browser" on a conversation: ends its browsers and deletes their saved state. */
  forget: workspaceProcedure
    .input(conversationInput)
    .mutation(({ ctx, input }) =>
      ctx.services.browserSessions.forget(ctx.principal, input.conversationId)
    ),
  /** The conversation's capability line, or null when it has no browser. */
  status: workspaceProcedure
    .input(conversationInput)
    .query(({ ctx, input }) =>
      ctx.services.browserSessions.status(ctx.principal, input.conversationId)
    ),
});
