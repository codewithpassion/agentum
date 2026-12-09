/**
 * Tells a Slack thread when its run failed, so nobody waits on an answer that
 * will not come. A failed run delivers no reply of its own (`completeRun`), and
 * its Stop message is deleted (`run-stop.ts`). This posts one line in the
 * thread with the run's error, such as the turn limit. `run.failed` is written
 * once per run, so the note is too.
 */
import type { Database } from "@repo/db";
import { runs } from "@repo/db/schema/runs";
import { and, eq } from "drizzle-orm";
import type { EventRecord } from "../events.ts";
import { type Clock, replyTargetSchema } from "../runs/types.ts";
import { createSecretReader, findInstalledApp } from "./apps.ts";
import { createSlackClient, type SlackFetch } from "./client.ts";
import { describeFailure, withRetry } from "./post.ts";

/** The longest error shown in the thread, in characters. */
const REASON_MAX = 300;
const FALLBACK_REASON = "The run failed";
const TRAILING_DOTS = /\.+$/;

/** The thread note for a run that failed with `error`. */
export const failureNote = (error: unknown): string => {
  const firstLine =
    typeof error === "string" ? (error.trim().split("\n")[0] ?? "") : "";
  const reason = (firstLine === "" ? FALLBACK_REASON : firstLine)
    .slice(0, REASON_MAX)
    .replace(TRAILING_DOTS, "");
  return `I couldn't finish this. ${reason}. Reply in this thread to have me carry on.`;
};

export interface SlackRunFailureNoteOptions {
  clock: Clock;
  db: Database;
  /** Runs work after the response (`waitUntil`). Without it, the post is awaited. */
  defer?: (work: Promise<void>) => void;
  fetch: SlackFetch;
  /** `SECRETS_KEY`, base64. */
  secretsKey?: string;
}

export const createSlackRunFailureNote = ({
  clock,
  db,
  defer,
  fetch: slackFetch,
  secretsKey,
}: SlackRunFailureNoteOptions) => {
  const secrets = createSecretReader(secretsKey);

  const post = async (event: EventRecord, runId: string): Promise<void> => {
    const [run] = await db
      .select({ agentId: runs.agentId, reply: runs.reply })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, event.workspaceId)))
      .limit(1);
    const parsed =
      !run || run.reply === null
        ? null
        : replyTargetSchema.safeParse(JSON.parse(run.reply));
    if (!(run && parsed?.success && parsed.data.kind === "slack")) {
      return;
    }
    const thread = parsed.data;
    const app = await findInstalledApp(db, {
      agentId: run.agentId,
      teamId: thread.teamId,
      workspaceId: event.workspaceId,
    });
    const token = app ? await secrets.botToken(app) : null;
    if (!token) {
      return;
    }
    const client = createSlackClient({ fetch: slackFetch, token });
    const posted = await withRetry(clock, () =>
      client.postMessage({
        channel: thread.channel,
        text: failureNote(event.payload.error),
        threadTs: thread.threadTs,
      })
    );
    if (posted.kind !== "ok") {
      console.warn("Slack failure note not posted", describeFailure(posted));
    }
  };

  /** The `runs.onEvent` listener. A failure is logged, never thrown. */
  const onEvent = async (event: EventRecord): Promise<void> => {
    if (event.type !== "run.failed" || event.runId === null) {
      return;
    }
    const job = post(event, event.runId).catch((error: unknown) => {
      console.error("Slack failure note failed", error);
    });
    if (defer) {
      defer(job);
      return;
    }
    await job;
  };

  return { onEvent };
};
