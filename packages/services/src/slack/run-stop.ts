/**
 * The Stop button in the Slack thread of a live run. When a run that replies
 * in a Slack thread starts, its agent's own app posts a small message there
 * with a Stop button. A click cancels the run through `runs.cancelRun`, as the
 * linked Agentum user, so it passes the same checks as the web's cancel. When
 * the run ends the message goes: it is deleted, or it says who stopped the
 * run. A click on a button whose run already ended does nothing but tidy the
 * message.
 */

import type { Database } from "@repo/db";
import { runs } from "@repo/db/schema/runs";
import { identityLinks } from "@repo/db/schema/workspaces";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { findAgent } from "../agents.ts";
import { ForbiddenError } from "../authz.ts";
import { isServiceError } from "../errors.ts";
import type { EventRecord } from "../events.ts";
import { type Clock, replyTargetSchema } from "../runs/types.ts";
import type { RunsService } from "../runs.ts";
import {
  createSecretReader,
  findAppByApiId,
  findInstalledApp,
  type SlackAppRow,
} from "./apps.ts";
import {
  createSlackClient,
  type SlackClient,
  type SlackFetch,
} from "./client.ts";
import { slackPrincipalOf } from "./identity.ts";
import { describeFailure, withRetry } from "./post.ts";
import type { InteractResult } from "./requests.ts";
import { parseStopClick, stopCard, stoppedCard } from "./stop-card.ts";

const CANT_STOP = "You can't stop this run.";
/** Slack's answer to a delete of a message that is already gone. */
const ALREADY_GONE = "message_not_found";
/** A run in these states still works, so its Stop button stays. */
const LIVE = new Set(["running", "waiting"]);
const ENDS = new Set([
  "run.cancelled",
  "run.failed",
  "run.finished",
  "run.interrupted",
]);

/** What `runs.slack_stop_message` holds: the Stop message, by Slack's `api_app_id`. */
const stopMessageSchema = z.strictObject({
  appId: z.string().min(1),
  channel: z.string().min(1),
  ts: z.string().min(1),
});

/** Where a click happened, so a refusal can be shown to the person alone. */
const placeSchema = z.object({
  channel: z.object({ id: z.string().min(1) }).optional(),
  container: z
    .object({
      channel_id: z.string().optional(),
      thread_ts: z.string().optional(),
    })
    .optional(),
  message: z.object({ thread_ts: z.string().optional() }).optional(),
});

export interface SlackRunStopOptions {
  clock: Clock;
  db: Database;
  /** Runs work after the response (`waitUntil`). Without it, the work is awaited. */
  defer?: (work: Promise<void>) => void;
  fetch: SlackFetch;
  runs: Pick<RunsService, "cancelRun">;
  /** `SECRETS_KEY`, base64. */
  secretsKey?: string;
}

export const createSlackRunStop = ({
  clock,
  db,
  defer,
  fetch: slackFetch,
  runs: runsService,
  secretsKey,
}: SlackRunStopOptions) => {
  const secrets = createSecretReader(secretsKey);

  const clientOf = async (app: SlackAppRow): Promise<SlackClient | null> => {
    const token = await secrets.botToken(app);
    return token ? createSlackClient({ fetch: slackFetch, token }) : null;
  };

  const loadRun = async (runId: string, workspaceId: string) => {
    const [row] = await db
      .select({
        agentId: runs.agentId,
        reply: runs.reply,
        slackStopMessage: runs.slackStopMessage,
        status: runs.status,
        workspaceId: runs.workspaceId,
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
      .limit(1);
    return row ?? null;
  };

  /** The Slack thread a run replies in, or null for any other reply. */
  const threadOf = (reply: string | null) => {
    const parsed =
      reply === null ? null : replyTargetSchema.safeParse(JSON.parse(reply));
    return parsed?.success && parsed.data.kind === "slack" ? parsed.data : null;
  };

  /** The Slack name of the Agentum user who stopped the run, in the Stop message's team. */
  const nameOf = async (
    client: SlackClient,
    app: SlackAppRow,
    userId: string
  ): Promise<string | null> => {
    const [link] = await db
      .select({ externalUserId: identityLinks.externalUserId })
      .from(identityLinks)
      .where(
        and(
          eq(identityLinks.workspaceId, app.workspaceId),
          eq(identityLinks.provider, "slack"),
          eq(identityLinks.teamId, app.teamId),
          eq(identityLinks.clerkUserId, userId)
        )
      )
      .limit(1);
    const found = link ? await client.userName(link.externalUserId) : null;
    return found?.kind === "ok" ? found.name : null;
  };

  type StopMessage = z.infer<typeof stopMessageSchema>;

  /** Replaces the Stop message with who stopped the run, without the button. */
  const showStopped = async (
    client: SlackClient,
    app: SlackAppRow,
    message: StopMessage,
    stoppedBy?: string
  ): Promise<void> => {
    const card = stoppedCard(
      stoppedBy ? await nameOf(client, app, stoppedBy) : null
    );
    const updated = await withRetry(clock, () =>
      client.updateMessage({
        blocks: card.blocks,
        channel: message.channel,
        text: card.text,
        ts: message.ts,
      })
    );
    if (updated.kind !== "ok") {
      console.warn("Slack Stop message not settled", describeFailure(updated));
    }
  };

  /** Deletes the Stop message. One that is already gone is fine. */
  const remove = async (
    client: SlackClient,
    message: StopMessage
  ): Promise<void> => {
    const deleted = await withRetry(clock, () =>
      client.deleteMessage({ channel: message.channel, ts: message.ts })
    );
    if (
      deleted.kind !== "ok" &&
      !(deleted.kind === "rejected" && deleted.error === ALREADY_GONE)
    ) {
      console.warn("Slack Stop message not removed", describeFailure(deleted));
    }
  };

  /**
   * Takes the Stop message away once the run no longer works: it says who
   * stopped a cancelled run, and is deleted otherwise. Safe to run more than
   * once, and a no-op while the run is live or when no message was posted.
   * `keepStopped` leaves a cancelled run's message as it is.
   */
  const settle = async (
    runId: string,
    workspaceId: string,
    stoppedBy?: string,
    { keepStopped = false }: { keepStopped?: boolean } = {}
  ): Promise<void> => {
    const run = await loadRun(runId, workspaceId);
    const cancelled = run?.status === "cancelled";
    if (
      !run ||
      run.slackStopMessage === null ||
      LIVE.has(run.status) ||
      (keepStopped && cancelled)
    ) {
      return;
    }
    const message = stopMessageSchema.parse(JSON.parse(run.slackStopMessage));
    const app = await findAppByApiId(db, message.appId);
    const client = app ? await clientOf(app) : null;
    if (!(app && client)) {
      return;
    }
    await (cancelled
      ? showStopped(client, app, message, stoppedBy)
      : remove(client, message));
  };

  /**
   * Slack clears the thread status ("is thinking…") when the app posts in the
   * thread, and the Stop message is such a post. This shows the run's last
   * status again, unless the status has stopped (`status.ts`).
   */
  const restoreStatus = async (
    client: SlackClient,
    runId: string,
    thread: { channel: string; threadTs: string }
  ): Promise<void> => {
    const [row] = await db
      .select({
        label: runs.slackStatusLabel,
        stopped: runs.slackStatusStopped,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    if (!row?.label || row.stopped) {
      return;
    }
    const shown = await client.setStatus({
      channel: thread.channel,
      status: row.label,
      threadTs: thread.threadTs,
    });
    if (shown.kind !== "ok") {
      console.warn("Slack status not shown again", describeFailure(shown));
    }
  };

  /** Posts the Stop message in the thread of a run that just started there. */
  const post = async (runId: string, workspaceId: string): Promise<void> => {
    const run = await loadRun(runId, workspaceId);
    const thread = run ? threadOf(run.reply) : null;
    if (
      !(run && thread) ||
      run.slackStopMessage !== null ||
      !LIVE.has(run.status)
    ) {
      return;
    }
    const app = await findInstalledApp(db, {
      agentId: run.agentId,
      teamId: thread.teamId,
      workspaceId,
    });
    const agent = await findAgent(db, { id: run.agentId, workspaceId });
    const client = app ? await clientOf(app) : null;
    if (!(app && agent && client)) {
      return;
    }
    const card = stopCard(agent.name, runId);
    const posted = await withRetry(clock, () =>
      client.postMessage({
        blocks: card.blocks,
        channel: thread.channel,
        text: card.text,
        threadTs: thread.threadTs,
      })
    );
    if (posted.kind !== "ok") {
      console.warn("Slack Stop message not posted", describeFailure(posted));
      return;
    }
    const stored = await db
      .update(runs)
      .set({
        slackStopMessage: JSON.stringify({
          appId: app.appId,
          channel: thread.channel,
          ts: posted.ts,
        }),
      })
      .where(and(eq(runs.id, runId), isNull(runs.slackStopMessage)))
      .returning({ id: runs.id });
    if (stored.length === 0) {
      // Another request posted one first: this copy goes.
      await client.deleteMessage({ channel: thread.channel, ts: posted.ts });
      return;
    }
    await restoreStatus(client, runId, thread);
    // The run may have ended while the message was on its way.
    await settle(runId, workspaceId);
  };

  /**
   * The `runs.onEvent` listener: posts on `run.started`, settles when the run
   * ends. The Slack calls run after the response when `defer` is given, and a
   * failure is logged, never thrown.
   */
  const onEvent = async (event: EventRecord): Promise<void> => {
    const { runId, workspaceId } = event;
    if (runId === null) {
      return;
    }
    let work: Promise<void> | null = null;
    if (event.type === "run.started") {
      work = post(runId, workspaceId);
    } else if (ENDS.has(event.type)) {
      const by =
        event.type === "run.cancelled" && event.actor.kind === "user"
          ? event.actor.id
          : undefined;
      work = settle(runId, workspaceId, by);
    }
    if (!work) {
      return;
    }
    const job = work.catch((error: unknown) => {
      console.error("Slack Stop message failed", error);
    });
    if (defer) {
      defer(job);
      return;
    }
    await job;
  };

  /** Tells one person they can't stop the run, in a message nobody else sees. */
  const refuse = async (
    app: SlackAppRow,
    payload: unknown,
    slackUserId: string
  ): Promise<void> => {
    const place = placeSchema.safeParse(payload);
    const channel =
      place.data?.channel?.id ?? place.data?.container?.channel_id;
    const client = channel ? await clientOf(app) : null;
    if (!(channel && client)) {
      return;
    }
    await withRetry(clock, () =>
      client.postEphemeral({
        channel,
        text: CANT_STOP,
        threadTs:
          place.data?.message?.thread_ts ?? place.data?.container?.thread_ts,
        user: slackUserId,
      })
    );
  };

  const stop = async (
    app: SlackAppRow,
    payload: unknown,
    slackUserId: string,
    runId: string
  ): Promise<void> => {
    const principal = await slackPrincipalOf(db, app, slackUserId);
    if (!principal) {
      await refuse(app, payload, slackUserId);
      return;
    }
    try {
      // Cancelling settles the message through `onEvent`.
      await runsService.cancelRun(principal, runId);
    } catch (error) {
      // The run had already ended: only the message is left to tidy. A
      // stopped run's message already says who stopped it.
      if (isServiceError(error) && error.code === "conflict") {
        await settle(runId, app.workspaceId, undefined, { keepStopped: true });
        return;
      }
      if (isServiceError(error) || error instanceof ForbiddenError) {
        await refuse(app, payload, slackUserId);
        return;
      }
      throw error;
    }
  };

  /** Whether an interaction is a click on a Stop button. */
  const owns = (payload: unknown): boolean => parseStopClick(payload) !== null;

  /** A click on a Stop button, from an app whose signature and team were checked. */
  const handle = async (
    app: SlackAppRow,
    slackUserId: string,
    payload: unknown
  ): Promise<InteractResult> => {
    const click = parseStopClick(payload);
    const run = click ? await loadRun(click.runId, app.workspaceId) : null;
    // A run of another workspace or agent is not this app's to stop.
    if (!(click && run && run.agentId === app.agentId)) {
      return { kind: "accepted" };
    }
    return {
      after: async () => {
        try {
          await stop(app, payload, slackUserId, click.runId);
        } catch (error) {
          console.error("Slack Stop click failed", error);
        }
      },
      kind: "accepted",
    };
  };

  return { handle, onEvent, owns };
};

export type SlackRunStop = ReturnType<typeof createSlackRunStop>;
