/**
 * Who a Slack user is in Agentum, and how an agent's app reaches an Agentum
 * user in Slack. Both go through `identity_links`, the rows a person makes
 * when they link their Slack account.
 */

import type { Database } from "@repo/db";
import { identityLinks } from "@repo/db/schema/workspaces";
import { and, eq } from "drizzle-orm";
import type { Principal } from "../workspaces.ts";
import { findInstalledApp, type SlackAppRow } from "./apps.ts";
import type { SlackClient } from "./client.ts";

/** A DM channel an agent's app opened with one person. */
export interface DmDestination {
  app: SlackAppRow;
  channel: string;
  client: SlackClient;
}

/** The Agentum user behind a Slack user of the app's team, as the principal that answers. */
export const slackPrincipalOf = async (
  db: Database,
  app: SlackAppRow,
  slackUserId: string
): Promise<Principal | null> => {
  const [link] = await db
    .select({ clerkUserId: identityLinks.clerkUserId })
    .from(identityLinks)
    .where(
      and(
        eq(identityLinks.workspaceId, app.workspaceId),
        eq(identityLinks.provider, "slack"),
        eq(identityLinks.teamId, app.teamId),
        eq(identityLinks.externalUserId, slackUserId)
      )
    )
    .limit(1);
  return link
    ? {
        kind: "user",
        userId: link.clerkUserId,
        via: "slack",
        workspaceId: app.workspaceId,
      }
    : null;
};

/**
 * A DM from the agent's app to the first of `userIds` that can be reached: a
 * person linked in a Slack team where the agent has an installed app. Null
 * when none of them can be.
 */
export const dmDestinationFor = async (
  db: Database,
  clientOf: (app: SlackAppRow) => Promise<SlackClient | null>,
  target: {
    agentId: string;
    userIds: readonly (string | null)[];
    workspaceId: string;
  }
): Promise<DmDestination | null> => {
  const userIds = [
    ...new Set(target.userIds.filter((id): id is string => id !== null)),
  ];
  for (const userId of userIds) {
    // biome-ignore lint/performance/noAwaitInLoops: the first person who can be reached wins
    const links = await db
      .select({
        externalUserId: identityLinks.externalUserId,
        teamId: identityLinks.teamId,
      })
      .from(identityLinks)
      .where(
        and(
          eq(identityLinks.workspaceId, target.workspaceId),
          eq(identityLinks.provider, "slack"),
          eq(identityLinks.clerkUserId, userId)
        )
      );
    for (const link of links) {
      // biome-ignore lint/performance/noAwaitInLoops: the first team that works wins
      const app = await findInstalledApp(db, {
        agentId: target.agentId,
        teamId: link.teamId,
        workspaceId: target.workspaceId,
      });
      const client = app ? await clientOf(app) : null;
      if (!(app && client)) {
        continue;
      }
      const opened = await client.openDm(link.externalUserId);
      if (opened.kind === "ok") {
        return { app, channel: opened.channelId, client };
      }
    }
  }
  return null;
};
