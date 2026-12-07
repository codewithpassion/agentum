/**
 * Held memory notes in Slack. When an agent's change to its memory waits for a
 * person (learn level `ask_first`), its agent's own Slack app posts a card with
 * Approve and Reject: to the Slack thread the run came from, otherwise as a DM
 * to the agent's owner. A private note goes only to the person it belongs to,
 * by DM. The card closes when the change is decided, in Slack or in the web.
 * A click is answered through `memory.decide`, which keeps its own rules about
 * who may decide.
 */

import type { Database } from "@repo/db";
import { memoryChanges } from "@repo/db/schema/memory";
import { runs } from "@repo/db/schema/runs";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { findAgent } from "../agents.ts";
import { ForbiddenError } from "../authz.ts";
import { isServiceError } from "../errors.ts";
import { effectiveOwner } from "../guards.ts";
import {
  type HeldChangeEvent,
  type MemoryService,
  toChange,
} from "../memory/service.ts";
import { type Clock, replyTargetSchema } from "../runs/types.ts";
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
import { dmDestinationFor, slackPrincipalOf } from "./identity.ts";
import {
  type MemoryCard,
  memoryCard,
  parseMemoryClick,
  settledMemoryCard,
} from "./memory-cards.ts";
import { describeFailure, withRetry } from "./post.ts";
import type { InteractResult } from "./requests.ts";

const CANT_DECIDE = "You can't decide this one.";

/** What `memory_changes.slack_message` holds: the card, by Slack's `api_app_id`. */
const slackMessageSchema = z.strictObject({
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

interface Destination {
  app: SlackAppRow;
  channel: string;
  client: SlackClient;
  threadTs?: string;
}

type ChangeRow = typeof memoryChanges.$inferSelect;

export interface SlackMemoryNotesOptions {
  clock: Clock;
  db: Database;
  /** Runs work after the response (`waitUntil`). Without it, the work is awaited. */
  defer?: (work: Promise<void>) => void;
  fetch: SlackFetch;
  memory: Pick<MemoryService, "decide">;
  /** `SECRETS_KEY`, base64. */
  secretsKey?: string;
}

export const createSlackMemoryNotes = ({
  clock,
  db,
  defer,
  fetch: slackFetch,
  memory,
  secretsKey,
}: SlackMemoryNotesOptions) => {
  const secrets = createSecretReader(secretsKey);

  const clientOf = async (app: SlackAppRow): Promise<SlackClient | null> => {
    const token = await secrets.botToken(app);
    return token ? createSlackClient({ fetch: slackFetch, token }) : null;
  };

  const loadRow = async (changeId: string): Promise<ChangeRow | null> => {
    const [row] = await db
      .select()
      .from(memoryChanges)
      .where(eq(memoryChanges.id, changeId))
      .limit(1);
    return row ?? null;
  };

  /**
   * The Slack thread the note's run was started in, when it was started in
   * Slack by someone who may decide the note: the owner or the backup owner.
   * Anyone else in the thread would only be refused, and the owner would
   * never see the card, so it goes to the owner's DM instead.
   */
  const threadOf = async (
    row: ChangeRow,
    agent: {
      backupUserId: string | null;
      createdBy: string;
      id: string;
      ownerUserId: string | null;
    }
  ): Promise<Destination | null> => {
    if (row.sourceKind !== "run" || row.sourceId === null) {
      return null;
    }
    const [run] = await db
      .select({ onBehalfOfUserId: runs.onBehalfOfUserId, reply: runs.reply })
      .from(runs)
      .where(eq(runs.id, row.sourceId))
      .limit(1);
    const stored = run?.reply ?? null;
    const reply =
      stored === null ? null : replyTargetSchema.parse(JSON.parse(stored));
    const asker = run?.onBehalfOfUserId ?? null;
    const mayDecide =
      asker !== null &&
      (asker === effectiveOwner(agent) || asker === agent.backupUserId);
    if (!(reply?.kind === "slack" && mayDecide)) {
      return null;
    }
    const app = await findInstalledApp(db, {
      agentId: agent.id,
      teamId: reply.teamId,
      workspaceId: row.workspaceId,
    });
    const client = app ? await clientOf(app) : null;
    return app && client
      ? { app, channel: reply.channel, client, threadTs: reply.threadTs }
      : null;
  };

  const post = async (changeId: string): Promise<void> => {
    const row = await loadRow(changeId);
    const held = row?.status === "held" && row.slackMessage === null;
    if (!(row && held && row.agentId !== null)) {
      return;
    }
    const agent = await findAgent(db, {
      id: row.agentId,
      workspaceId: row.workspaceId,
    });
    if (!agent) {
      return;
    }
    // A private note is shown to its person alone, never in a thread.
    const destination: Destination | null =
      (row.userScope === null ? await threadOf(row, agent) : null) ??
      (await dmDestinationFor(db, clientOf, {
        agentId: agent.id,
        userIds: [row.userScope ?? effectiveOwner(agent)],
        workspaceId: row.workspaceId,
      }));
    if (!destination) {
      return;
    }
    const card = memoryCard(agent.name, toChange(row));
    const posted = await withRetry(clock, () =>
      destination.client.postMessage({
        blocks: card.blocks,
        channel: destination.channel,
        text: card.text,
        threadTs: destination.threadTs,
      })
    );
    if (posted.kind !== "ok") {
      console.warn("Slack memory card not posted", describeFailure(posted));
      return;
    }
    await db
      .update(memoryChanges)
      .set({
        slackMessage: JSON.stringify({
          appId: destination.app.appId,
          channel: destination.channel,
          ts: posted.ts,
        }),
      })
      .where(eq(memoryChanges.id, row.id));
    // The change may have been decided while the card was on its way.
    await settle(row.id);
  };

  /** Closes the card of a change that is no longer held. Safe to run more than once. */
  const settle = async (changeId: string): Promise<void> => {
    const row = await loadRow(changeId);
    if (!row || row.slackMessage === null || row.agentId === null) {
      return;
    }
    const agent = await findAgent(db, {
      id: row.agentId,
      workspaceId: row.workspaceId,
    });
    const card: MemoryCard | null = agent
      ? settledMemoryCard(agent.name, toChange(row))
      : null;
    const message = slackMessageSchema.parse(JSON.parse(row.slackMessage));
    const app = card ? await findAppByApiId(db, message.appId) : null;
    const client = app ? await clientOf(app) : null;
    if (!(card && client)) {
      return;
    }
    const updated = await withRetry(clock, () =>
      client.updateMessage({
        blocks: card.blocks,
        channel: message.channel,
        text: card.text,
        ts: message.ts,
      })
    );
    if (updated.kind !== "ok") {
      console.warn("Slack memory card not settled", describeFailure(updated));
    }
  };

  /** The memory service's `onHeldChange`. Slack calls run after the response when `defer` is given, and a failure is logged, never thrown. */
  const onHeldChange = async (event: HeldChangeEvent): Promise<void> => {
    const work = event.kind === "held" ? post : settle;
    const job = work(event.change.id).catch((error: unknown) => {
      console.error("Slack memory card failed", error);
    });
    if (defer) {
      defer(job);
      return;
    }
    await job;
  };

  /** Tells one person they can't decide, in a message nobody else sees. */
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
        text: CANT_DECIDE,
        threadTs:
          place.data?.message?.thread_ts ?? place.data?.container?.thread_ts,
        user: slackUserId,
      })
    );
  };

  const decide = async (
    app: SlackAppRow,
    payload: unknown,
    slackUserId: string,
    click: NonNullable<ReturnType<typeof parseMemoryClick>>
  ): Promise<void> => {
    const principal = await slackPrincipalOf(db, app, slackUserId);
    if (!principal) {
      await refuse(app, payload, slackUserId);
      return;
    }
    try {
      // Deciding closes the card through `onHeldChange`.
      await memory.decide(principal, click);
    } catch (error) {
      if (isServiceError(error) && error.code === "conflict") {
        await settle(click.changeId);
        return;
      }
      if (isServiceError(error) || error instanceof ForbiddenError) {
        await refuse(app, payload, slackUserId);
        return;
      }
      throw error;
    }
  };

  /** Whether an interaction is a click on a memory card. */
  const owns = (payload: unknown): boolean =>
    parseMemoryClick(payload) !== null;

  /** A click on a memory card, from an app whose signature and team were checked. */
  const handle = async (
    app: SlackAppRow,
    slackUserId: string,
    payload: unknown
  ): Promise<InteractResult> => {
    const click = parseMemoryClick(payload);
    const row = click ? await loadRow(click.changeId) : null;
    // A change of another workspace or agent is not this app's to decide.
    if (
      !(
        click &&
        row &&
        row.workspaceId === app.workspaceId &&
        row.agentId === app.agentId
      )
    ) {
      return { kind: "accepted" };
    }
    return {
      after: async () => {
        try {
          await decide(app, payload, slackUserId, click);
        } catch (error) {
          console.error("Slack memory click failed", error);
        }
      },
      kind: "accepted",
    };
  };

  return { handle, onHeldChange, owns };
};

export type SlackMemoryNotes = ReturnType<typeof createSlackMemoryNotes>;
