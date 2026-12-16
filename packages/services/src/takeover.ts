import type { Database } from "@repo/db";
import { runRequests } from "@repo/db/schema/requests";
import type {
  ComputerHandedBackPayload,
  ComputerTakenPayload,
} from "@repo/db/shared";
import {
  type TakeoverTarget,
  takeoverDisplaySchema,
} from "@repo/protocol/requests";
import { and, eq, isNull } from "drizzle-orm";
import { ForbiddenError } from "./authz.ts";
import type {
  BrowserTakeovers,
  BrowserTakeoverTarget,
} from "./browser/session.ts";
import { ServiceError } from "./errors.ts";
import type { EventRecord, EventsService } from "./events.ts";
import type { TakeoverLease } from "./machines/lease.ts";
import { routedToMember } from "./requests/shared-tab-routing.ts";
import type { RequestsService } from "./requests.ts";
import type { Principal } from "./workspaces.ts";

export const createTakeoverService = ({
  browser,
  db,
  events,
  requests,
  lease,
}: {
  /** Browser takeovers: who holds the claim, and the Live View link for them. */
  browser?: Pick<BrowserTakeovers, "claimant" | "liveView">;
  db: Database;
  events: EventsService;
  requests: RequestsService;
  lease?: TakeoverLease;
}) => {
  const displayOf = (display: string) =>
    takeoverDisplaySchema.parse(JSON.parse(display));
  const load = async (principal: Principal, requestId: string) => {
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.answer");
    }
    // Reuse request visibility, including private sessions, before reading the row.
    await requests.outcome(principal, requestId);
    const [row] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.id, requestId),
          eq(runRequests.workspaceId, principal.workspaceId)
        )
      );
    if (row?.kind !== "takeover") {
      throw new ServiceError("not_found", "Takeover request not found");
    }
    return {
      display: displayOf(row.display),
      row,
      user: principal,
    };
  };
  const browserTargetOf = (target: TakeoverTarget) =>
    target.kind === "browser"
      ? { backend: target.backend, conversationId: target.conversationId }
      : null;
  const claimantOf = async (target: BrowserTakeoverTarget) =>
    (await browser?.claimant(target)) ?? null;
  const claimBrowser = async (
    { row, user, display }: Awaited<ReturnType<typeof load>>,
    browserTarget: BrowserTakeoverTarget
  ) => {
    // Reserve the pending request before opening control. A short-lived
    // display lease may lapse, but that must never transfer the claim.
    if (row.answeredBy === user.userId) {
      return;
    }
    const claimant = await claimantOf(browserTarget);
    if (claimant !== null && claimant !== user.userId) {
      throw new ServiceError(
        "conflict",
        "Another member has taken over this browser"
      );
    }
    const [claimed] = await db
      .update(runRequests)
      .set({ answeredBy: user.userId })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.status, "pending"),
          isNull(runRequests.answeredBy),
          routedToMember(user.userId)
        )
      )
      .returning({ id: runRequests.id });
    if (!claimed) {
      throw new ServiceError(
        "conflict",
        "Browser takeover already claimed or closed"
      );
    }
    try {
      if (!lease) {
        throw new ServiceError("conflict", "Browser takeover unavailable");
      }
      await lease.take(display.target, user.userId);
    } catch (error) {
      await db
        .update(runRequests)
        .set({ answeredBy: null })
        .where(
          and(
            eq(runRequests.id, row.id),
            eq(runRequests.status, "pending"),
            eq(runRequests.answeredBy, user.userId)
          )
        );
      throw error;
    }
  };
  const take = async (principal: Principal, requestId: string) => {
    const { row, user, display } = await load(principal, requestId);
    if (row.status !== "pending") {
      throw new ServiceError("conflict", "Already answered");
    }
    const browserTarget = browserTargetOf(display.target);
    if (browserTarget) {
      return claimBrowser({ display, row, user }, browserTarget);
    }
    // A refused take throws here, so no computer.taken event is logged for it.
    await lease?.take(display.target, user.userId);
    if (display.target.kind !== "computer") {
      return;
    }
    const payload: ComputerTakenPayload = {
      machineId: display.target.machineId,
      userId: user.userId,
    };
    await events.append({
      actor: { id: user.userId, kind: "user" },
      agentId: row.agentId,
      payload: { ...payload },
      runId: row.runId,
      sessionId: row.sessionId,
      type: "computer.taken",
      workspaceId: row.workspaceId,
    });
  };
  const handBack = async (
    principal: Principal,
    requestId: string,
    note?: string
  ) => {
    const { row, user, display } = await load(principal, requestId);

    const answered = await requests.answer(
      user,
      {
        answer: note ? { note } : {},
        requestId,
        via: "web",
      },
      async (target) => (await claimantOf(target)) ?? row.answeredBy
    );
    await lease?.release(display.target);
    if (display.target.kind !== "computer") {
      return;
    }
    // The runtime receives the original note; the event uses the scrubbed answer.
    const cleanNote =
      answered.answer && "note" in answered.answer
        ? answered.answer.note
        : undefined;
    const payload: ComputerHandedBackPayload = {
      machineId: display.target.machineId,
      userId: user.userId,
      ...(cleanNote === undefined ? {} : { note: cleanNote }),
    };
    await events.append({
      actor: { id: user.userId, kind: "user" },
      agentId: row.agentId,
      payload: { ...payload },
      runId: row.runId,
      sessionId: row.sessionId,
      type: "computer.handed_back",
      workspaceId: row.workspaceId,
    });
  };
  /** The Live View link of a pending browser takeover, for the member who claimed it. */
  const liveView = async (principal: Principal, requestId: string) => {
    const { row, user, display } = await load(principal, requestId);
    if (row.status !== "pending") {
      throw new ServiceError("conflict", "Already answered");
    }
    const browserTarget = browserTargetOf(display.target);
    if (!(browserTarget && browser)) {
      throw new ServiceError("conflict", "Not a browser takeover");
    }
    return browser.liveView(user, browserTarget);
  };
  const cancel = async (principal: Principal, requestId: string) => {
    const { user, display } = await load(principal, requestId);
    await requests.cancel(user, requestId);
    // The onEvent listener also releases on request.cancelled. Release is idempotent, so both are safe.
    await lease?.release(display.target);
  };
  // Releases the lease when a takeover closes without a hand-back, by expiry or by its run ending.
  const closedWithoutHandBack = new Set([
    "request.expired",
    "request.cancelled",
  ]);
  const onEvent = async (event: EventRecord) => {
    if (!closedWithoutHandBack.has(event.type)) {
      return;
    }
    const { requestId } = event.payload;
    if (typeof requestId !== "string") {
      return;
    }
    const [row] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.id, requestId),
          eq(runRequests.workspaceId, event.workspaceId)
        )
      );
    if (row?.kind !== "takeover") {
      return;
    }
    await lease?.release(displayOf(row.display).target);
  };
  return { cancel, handBack, liveView, onEvent, take };
};
export type TakeoverService = ReturnType<typeof createTakeoverService>;
