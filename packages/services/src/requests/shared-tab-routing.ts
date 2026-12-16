// Requests that touch a shared Chrome tab go only to the member who granted
// it (docs/v4/browser-control.md, "Approvals and requests" rule 8). A browser
// approval or a takeover in a conversation whose shared tab is granted belongs
// to the granting member: nobody else sees it in Needs you or may answer it.
// The tab grant request itself stays open to every member until consent.

import { browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import {
  and,
  eq,
  gt,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

const sharedTakeover = and(
  eq(runRequests.kind, "takeover"),
  sql`json_extract(${runRequests.display}, '$.target.backend') is 'shared_tab'`
) as SQL;
const touchesSharedTab = or(
  sharedTakeover,
  eq(runRequests.kind, "browser_grant"),
  and(
    eq(runRequests.kind, "approval"),
    sql`(substr(${runRequests.toolName}, 1, 8) = 'browser_' or substr(${runRequests.toolKey}, 1, 22) is 'harbourmaster/browser_')`
  )
);

/** Apply the same routing to lists, direct reads and conditional writes. */
export const routedToMember = (userId: string): SQL =>
  and(
    // Keep consent and a claimed handoff private after Chrome detaches.
    or(
      and(ne(runRequests.kind, "browser_grant"), not(sharedTakeover)),
      isNull(runRequests.answeredBy),
      eq(runRequests.answeredBy, userId)
    ),
    not(
      and(
        touchesSharedTab,
        sql`exists (select 1 from ${browserStates} where ${and(
          eq(browserStates.workspaceId, runRequests.workspaceId),
          eq(browserStates.conversationId, runRequests.sessionId),
          eq(browserStates.backend, "shared_tab"),
          gt(browserStates.grantEpoch, 0),
          isNotNull(browserStates.grantedByUserId),
          ne(browserStates.grantedByUserId, userId)
        )})`
      ) as SQL
    )
  ) as SQL;

// A Slack thread or conversation event has no single, authenticated recipient.
export const broadcastableRequest = and(
  ne(runRequests.kind, "browser_grant"),
  not(sharedTakeover),
  routedToMember("")
);
