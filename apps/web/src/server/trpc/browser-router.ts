// The browser control procedures a person calls (docs/v4/browser-control.md).
// `agents.browserSettings` lives in the agents router.
import { z } from "zod";
import { router, workspaceProcedure } from "./init.ts";

export const browserRouter = router({
  /** "Forget browser" on a conversation: ends its browsers and deletes their saved state. */
  forget: workspaceProcedure
    .input(z.strictObject({ conversationId: z.string().min(1).max(200) }))
    .mutation(({ ctx, input }) =>
      ctx.services.browserSessions.forget(ctx.principal, input.conversationId)
    ),
});
