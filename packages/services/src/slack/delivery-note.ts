// One line for the next run of a Slack thread when the previous reply's files
// did not arrive. The thread already shows a note (`gateway.ts`), but the
// agent never sees it, and would go on saying the files are "attached above".
import type { Database } from "@repo/db";
import { events } from "@repo/db/schema/events";
import { runs } from "@repo/db/schema/runs";
import { and, desc, eq, isNotNull, lt } from "drizzle-orm";
import type { RunRecord } from "../runs/types.ts";

/** Parts of a delivery error that are not about the reply's files. */
const NOT_A_FILE = ["connect link:", "failure note:"];
/** The longest failure text the note repeats. */
const MAX_FAILURE_CHARS = 600;

interface Delivered {
  delivered?: unknown;
  error?: unknown;
}

const parse = (payload: string | null): Delivered | null => {
  if (payload === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(payload);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Delivered)
      : null;
  } catch {
    return null;
  }
};

const cut = (text: string): string =>
  text.length <= MAX_FAILURE_CHARS
    ? text
    : `${text.slice(0, MAX_FAILURE_CHARS)}…`;

/** The note for one `slack.delivered` payload, or null when its files all arrived. */
export const deliveryNoteOf = (payload: string | null): string | null => {
  const outcome = parse(payload);
  if (!outcome || typeof outcome.error !== "string" || outcome.error === "") {
    return null;
  }
  if (outcome.delivered === false) {
    return `[Your previous reply in this thread did not reach Slack (${cut(outcome.error)}), so neither did its files. Do not say they were sent.]`;
  }
  const files = outcome.error
    .split("; ")
    .filter((part) => !NOT_A_FILE.some((prefix) => part.startsWith(prefix)));
  if (files.length === 0) {
    return null;
  }
  return `[These files from your previous reply did not reach Slack: ${cut(files.join("; "))}. Do not say they were attached. They are still in that run's task folder.]`;
};

/**
 * The note about the previous run of the session, when its Slack reply lost
 * files, or null. The previous run is the newest one before `run` that started.
 */
export const failedDeliveryNote = async (
  db: Database,
  run: Pick<RunRecord, "id" | "sessionId" | "workspaceId">
): Promise<string | null> => {
  const [previous] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.sessionId, run.sessionId),
        eq(runs.workspaceId, run.workspaceId),
        lt(runs.id, run.id),
        isNotNull(runs.startedAt)
      )
    )
    .orderBy(desc(runs.id))
    .limit(1);
  if (!previous) {
    return null;
  }
  const [delivered] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, run.workspaceId),
        eq(events.runId, previous.id),
        eq(events.type, "slack.delivered")
      )
    )
    .orderBy(desc(events.id))
    .limit(1);
  return delivered ? deliveryNoteOf(delivered.payload) : null;
};
