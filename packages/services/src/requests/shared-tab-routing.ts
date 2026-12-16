// Requests that touch a shared Chrome tab go only to the member who granted
// it (docs/v4/browser-control.md, "Approvals and requests" rule 8). A browser
// approval or a takeover in a conversation whose shared tab is granted belongs
// to the granting member: nobody else sees it in Needs you or may answer it.
// The tab grant request itself stays open to every member, because answering
// it is how a member becomes the granter.

import { browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import {
  and,
  eq,
  gt,
  isNotNull,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

/** Whether a request row touches the conversation's shared tab: a browser approval or a takeover. */
const touchesSharedTab = or(
  eq(runRequests.kind, "takeover"),
  and(
    eq(runRequests.kind, "approval"),
    sql`substr(${runRequests.toolName}, 1, 8) = 'browser_'`
  )
);

/**
 * A condition on `run_requests` rows: true unless the row touches a shared
 * tab that another member granted. Add it to every read and write that lets a
 * member see or answer a request.
 */
export const routedToMember = (userId: string, now: string): SQL =>
  not(
    and(
      touchesSharedTab,
      sql`exists (select 1 from ${browserStates} where ${and(
        eq(browserStates.workspaceId, runRequests.workspaceId),
        eq(browserStates.conversationId, runRequests.sessionId),
        eq(browserStates.backend, "shared_tab"),
        gt(browserStates.grantEpoch, 0),
        gt(browserStates.expiresAt, now),
        isNotNull(browserStates.grantedByUserId),
        ne(browserStates.grantedByUserId, userId)
      )})`
    ) as SQL
  );
