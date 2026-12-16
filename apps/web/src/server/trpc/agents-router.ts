import {
  agentCreateSchema,
  agentOwnersSchema,
  agentRuntimeTargetSchema,
  agentUpdateSchema,
} from "@repo/services/agents";
import { browserSettingsInputSchema } from "@repo/services/browser/settings";
import { z } from "zod";
import { router, workspaceProcedure } from "./init.ts";

const idInput = z.strictObject({ id: z.string().min(1) });

export const agentsRouter = router({
  archive: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) =>
      ctx.services.agents.archive(ctx.principal, input.id)
    ),
  /** Where and how the agent's browser runs (docs/v4/browser-control.md, "Settings"). */
  browserSettings: router({
    get: workspaceProcedure
      .input(z.strictObject({ agentId: z.string().min(1) }))
      .query(({ ctx, input }) =>
        ctx.services.browserSettings.get(ctx.principal, input.agentId)
      ),
    update: workspaceProcedure
      .input(browserSettingsInputSchema)
      .mutation(({ ctx, input }) =>
        ctx.services.browserSettings.update(ctx.principal, input)
      ),
  }),
  changeRuntime: workspaceProcedure
    .input(agentRuntimeTargetSchema.extend({ id: z.string().min(1) }))
    .mutation(({ ctx, input: { id, ...target } }) =>
      ctx.services.agents.changeRuntime(ctx.principal, id, target)
    ),
  checkAddress: workspaceProcedure
    .input(z.strictObject({ local: z.string() }))
    .query(({ ctx, input }) =>
      ctx.services.agents.checkAddress(ctx.principal, input.local)
    ),
  create: workspaceProcedure
    .input(agentCreateSchema)
    .mutation(({ ctx, input }) =>
      ctx.services.agents.create(ctx.principal, input)
    ),
  get: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) =>
      ctx.services.agents.get(ctx.principal, input.id)
    ),
  list: workspaceProcedure
    .input(z.strictObject({ includeArchived: z.boolean().optional() }))
    .query(({ ctx, input }) => ctx.services.agents.list(ctx.principal, input)),
  overview: workspaceProcedure.query(({ ctx }) =>
    ctx.services.rail.agentsOverview(ctx.principal)
  ),
  providerKeys: workspaceProcedure.query(({ ctx }) =>
    ctx.services.modelKeys.configuredProviders(ctx.principal)
  ),
  reserveAddress: workspaceProcedure
    .input(z.strictObject({ agentId: z.string().min(1), local: z.string() }))
    .mutation(({ ctx, input }) =>
      ctx.services.agents.reserveAddress(
        ctx.principal,
        input.agentId,
        input.local
      )
    ),
  restore: workspaceProcedure
    .input(z.strictObject({ agentId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      ctx.services.agents.restore(ctx.principal, input.agentId)
    ),
  setOwners: workspaceProcedure
    .input(agentOwnersSchema.extend({ id: z.string().min(1) }))
    .mutation(({ ctx, input: { id, ...owners } }) =>
      ctx.services.agents.setOwners(ctx.principal, id, owners)
    ),
  update: workspaceProcedure
    .input(z.strictObject({ id: z.string().min(1), patch: agentUpdateSchema }))
    .mutation(({ ctx, input }) =>
      ctx.services.agents.update(ctx.principal, input.id, input.patch)
    ),
});
