import { sqliteAtomic } from "@repo/db/atomic";
import { agents } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { migrated } from "@repo/db/test-db";
import { eq } from "drizzle-orm";
import { memoryBrowserObjects } from "./ports.ts";
export const input = {
  agentId: "a",
  backend: "browser_run",
  conversationId: "s",
  location: "browser_run",
  mode: "private",
  workspaceId: "ws_org",
} as const;
export const fixture = () => {
  const db = migrated(["org"]);
  let time = Date.parse("2026-01-01T00:00:00Z");
  const clock = { now: () => new Date(time) };
  const base = {
    createdAt: clock.now().toISOString(),
    workspaceId: input.workspaceId,
  };
  db.insert(agents)
    .values({
      ...base,
      createdBy: "u",
      id: "a",
      instructions: "",
      model: "m",
      name: "Agent",
      runtime: "fake",
      runtimeConfig: "{}",
      slug: "example",
      status: "active",
    })
    .run();
  const actor = {
    ...base,
    actorId: "u",
    actorKind: "user",
    agentId: "a",
  } as const;
  db.insert(sessions)
    .values({ ...actor, id: "s", origin: "ui" })
    .run();
  db.insert(runs)
    .values({
      ...actor,
      id: "r",
      inputText: "hi",
      sessionId: "s",
      status: "running",
    })
    .run();
  return {
    advance: (ms: number) => {
      time += ms;
    },
    atomic: sqliteAtomic(db),
    /** The row writes the session service makes between runs (`scripts/e2e/browser-run-local.ts`). */
    claim: (stateId: string, runId: string) =>
      db
        .update(browserStates)
        .set({ claimRunId: runId })
        .where(eq(browserStates.id, stateId))
        .run(),
    clock,
    db,
    finishRun: (id: string) =>
      db.update(runs).set({ status: "completed" }).where(eq(runs.id, id)).run(),
    objects: memoryBrowserObjects(),
    secretsKey: btoa("a".repeat(32)),
    startRun: (id: string) =>
      db
        .insert(runs)
        .values({
          ...actor,
          id,
          inputText: "again",
          sessionId: "s",
          status: "running",
        })
        .run(),
  };
};
