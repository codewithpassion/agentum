import type { Database } from "@repo/db";
import { sessions } from "@repo/db/schema/sessions";
import { eq } from "drizzle-orm";

/**
 * The name of a session's Cloud conversation (its `PiRun` object). It is the
 * session id, plus the session's runtime ref once a move to Cloud has set one,
 * so a thread moved back to Cloud starts a new conversation instead of picking
 * up the one it left. Read on every call, so nothing about it is cached.
 */
export const cloudRunnerName = async (
  db: Database,
  sessionId: string
): Promise<string> => {
  const [row] = await db
    .select({ runtimeRef: sessions.runtimeRef })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row?.runtimeRef ? `${sessionId}:${row.runtimeRef}` : sessionId;
};
