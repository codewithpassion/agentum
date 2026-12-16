// Shared-tab grants (docs/v4/browser-control.md, "Shared tab on a machine",
// "Grant handshake"). The gate opens a `browser_grant` request; this module
// offers it to the machine, takes the machine's report that the person
// pressed Grant, and ends grants. A grant needs both a member's answer in
// Needs you (`requests.answer` records the granter) and the local press in
// Chrome; only then does `requests.completeBrowserGrant` close the request.
//
import type { Database } from "@repo/db";
import { browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import type { BrowserEvent } from "@repo/protocol/computer";
import { browserGrantDisplaySchema } from "@repo/protocol/requests";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { findAgent } from "../agents.ts";
import type { RequestRecord } from "../requests/records.ts";
import type { RequestsService } from "../requests.ts";
import { loadRun } from "../runs/queries.ts";
import type { Clock } from "../runs/types.ts";
import type { BrowserStateStore } from "./browser-state.ts";
import { browserInputDigest } from "./intents.ts";
import { browserSettingsOf } from "./settings.ts";

/** What the machine needs to show a pending grant and fence the grant it becomes. */
export interface GrantOffer {
  /** The agent's allowlist as origins; empty means the owner's origin list alone. */
  allowedOrigins: string[];
  conversationId: string;
  expiresMs: number;
  generation: number;
  grantEpoch: number;
  pairingCode: string;
  profileId: string;
  ready: boolean;
  reason: string;
  requestId: string;
  runId: string;
  withdraw?: true;
}

/** A live grant on a machine, as the relay addresses it. */
export interface LiveGrant {
  conversationId: string;
  generation: number;
  grantEpoch: number;
  profileId: string;
  runId: string;
}

/** The relay to a machine's shared-tab host. The app builds it over `MachineRelay`. */
export interface SharedTabRelay {
  /** Ends a live grant at the machine: the extension detaches the tab. */
  endGrant: (machineId: string, grant: LiveGrant) => Promise<void>;
  offer: (machineId: string, offer: GrantOffer) => Promise<void>;
}

/** For a composition with no relay: offers and ends go nowhere, so no grant starts. */
export const noSharedTabRelay: SharedTabRelay = {
  endGrant: () => Promise.resolve(),
  offer: () => Promise.resolve(),
};

export interface BrowserGrantsDeps {
  clock: Pick<Clock, "now">;
  db: Database;
  relay: SharedTabRelay;
  requests: Pick<RequestsService, "completeBrowserGrant">;
  states: Pick<BrowserStateStore, "open">;
}

interface MachineCaller {
  machineId: string;
  workspaceId: string;
}

// Bind the offered epoch to this request, consent and browser generation.
// 13 hexadecimal digits fit exactly in both JSON and SQLite.
const offerEpoch = async (
  request: Pick<RequestRecord, "id" | "answeredBy">,
  generation: number,
  profileId: string
) =>
  1 +
  Number.parseInt(
    (
      await browserInputDigest([
        request.id,
        request.answeredBy,
        generation,
        profileId,
      ])
    ).slice(0, 13),
    16
  );

const PLAIN_HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const TRAILING_DOT = /\.$/;

/**
 * The agent's host allowlist as HTTPS origins. A wildcard has no origin form,
 * so it is left out; the machine's own origin list still bounds the grant.
 */
export const allowlistOrigins = (hosts: readonly string[]): string[] =>
  hosts
    .map((host) => host.trim().toLowerCase().replace(TRAILING_DOT, ""))
    .filter((host) => PLAIN_HOST.test(host))
    .map((host) => `https://${host}`)
    .slice(0, 50);

/** Ends every live grant a condition selects, fenced by the epoch on machine events. */
export const revokeSharedTabGrants = async (
  db: Database,
  clock: Pick<Clock, "now">,
  where: ReturnType<typeof and>
) => {
  const live = and(
    eq(browserStates.backend, "shared_tab"),
    gt(browserStates.grantEpoch, 0),
    where
  );
  await db
    .update(browserStates)
    .set({
      claimRunId: null,
      grantEpoch: 0,
      grantedByUserId: null,
      runFence: sql`${browserStates.runFence} + 1`,
      updatedAt: clock.now().toISOString(),
    })
    .where(live);
};

export const createBrowserGrants = ({
  clock,
  db,
  relay,
  requests,
  states,
}: BrowserGrantsDeps) => {
  /** The conversation's shared-tab state, bound to the machine with a profile ID. */
  const bindState = async (
    record: RequestRecord,
    conversationId: string,
    machineId: string
  ) => {
    const row = await states.open({
      agentId: record.agentId,
      backend: "shared_tab",
      conversationId,
      location: "machine",
      mode: "shared_tab",
      workspaceId: record.workspaceId,
    });
    const [bound] = await db
      .update(browserStates)
      .set({
        machineId,
        profileId: sql`coalesce(${browserStates.profileId}, ${crypto.randomUUID()})`,
      })
      .where(
        and(
          eq(browserStates.id, row.id),
          or(
            isNull(browserStates.machineId),
            eq(browserStates.machineId, machineId)
          )
        )
      )
      .returning();
    return bound ?? null;
  };

  /**
   * Offers a pending tab grant to its machine, or withdraws it once closed.
   * Called when the gate opens the request and again when a member allows
   * it, which makes the offer `ready`. Best effort: the person can't press
   * Grant until it arrives, and the request expires on its own.
   */
  const offer = async (record: RequestRecord): Promise<void> => {
    if (record.kind !== "browser_grant") {
      return;
    }
    const display = browserGrantDisplaySchema.parse(record.display);
    const run = await loadRun(db, record.runId, record.workspaceId);
    const agent = await findAgent(db, {
      id: record.agentId,
      workspaceId: record.workspaceId,
    });
    if (!(run && agent && display.machineId)) {
      return;
    }
    const settings = browserSettingsOf(
      agent.id,
      agent.runtimeConfig as Record<string, unknown>
    );
    if (
      settings.mode !== "shared_tab" ||
      settings.machineId !== display.machineId
    ) {
      return;
    }
    const state = await bindState(record, run.sessionId, display.machineId);
    if (!state?.profileId) {
      return;
    }
    await relay.offer(display.machineId, {
      allowedOrigins: allowlistOrigins(settings.allowedHosts),
      conversationId: run.sessionId,
      expiresMs: new Date(record.expiresAt).getTime(),
      generation: state.generation,
      grantEpoch: await offerEpoch(record, state.generation, state.profileId),
      pairingCode: display.pairingCode,
      profileId: state.profileId,
      ready: record.status === "pending" && record.answeredBy !== null,
      reason: display.reason.slice(0, 500),
      requestId: record.id,
      runId: record.runId,
      ...(record.status === "pending" ? {} : { withdraw: true as const }),
    });
  };

  /** Whether the machine's report matches a consented, pending grant on its own conversation. */
  const grantable = async (
    machine: MachineCaller,
    event: Extract<BrowserEvent, { kind: "granted" }>
  ) => {
    const [request] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.id, event.request_id),
          eq(runRequests.workspaceId, machine.workspaceId),
          eq(runRequests.kind, "browser_grant"),
          eq(runRequests.status, "pending")
        )
      );
    if (
      !request?.answeredBy ||
      request.expiresAt <= clock.now().toISOString()
    ) {
      return null;
    }
    const display = browserGrantDisplaySchema.parse(
      JSON.parse(request.display)
    );
    if (
      display.machineId !== machine.machineId ||
      display.conversationId !== event.conversation_id ||
      request.sessionId !== event.conversation_id
    ) {
      return null;
    }
    const [state] = await db
      .select()
      .from(browserStates)
      .where(
        and(
          eq(browserStates.workspaceId, machine.workspaceId),
          eq(browserStates.agentId, request.agentId),
          eq(browserStates.conversationId, event.conversation_id),
          eq(browserStates.backend, "shared_tab"),
          eq(browserStates.machineId, machine.machineId),
          eq(browserStates.profileId, event.profile_id),
          gt(browserStates.expiresAt, clock.now().toISOString())
        )
      );
    if (
      state?.grantEpoch !== 0 ||
      event.grant_epoch !==
        (await offerEpoch(request, state.generation, event.profile_id))
    ) {
      return null;
    }
    const agent = await findAgent(db, {
      id: request.agentId,
      workspaceId: request.workspaceId,
    });
    const settings = agent
      ? browserSettingsOf(
          agent.id,
          agent.runtimeConfig as Record<string, unknown>
        )
      : null;
    const origins = settings ? allowlistOrigins(settings.allowedHosts) : [];
    if (
      !settings?.enabled ||
      settings.mode !== "shared_tab" ||
      settings.machineId !== machine.machineId ||
      (settings.allowedHosts.length > 0 && !origins.includes(event.origin))
    ) {
      return null;
    }
    return { request, state };
  };

  /**
   * The person pressed Grant and the extension attached the tab. Completes
   * the request with the reported epoch, or ends the grant at the machine
   * when the report does not match. Answers whether it was accepted.
   */
  const granted = async (
    machine: MachineCaller,
    event: Extract<BrowserEvent, { kind: "granted" }>
  ): Promise<boolean> => {
    const found = await grantable(machine, event);
    const completed = found
      ? await requests.completeBrowserGrant({
          generation: found.state.generation,
          grantEpoch: event.grant_epoch,
          profileId: event.profile_id,
          requestId: found.request.id,
          stateId: found.state.id,
          workspaceId: machine.workspaceId,
        })
      : null;
    if (!completed) {
      await relay
        .endGrant(machine.machineId, {
          conversationId: event.conversation_id,
          generation: found?.state.generation ?? 0,
          grantEpoch: event.grant_epoch,
          profileId: event.profile_id,
          runId: found?.request.runId ?? event.request_id,
        })
        .catch(() => undefined);
      return false;
    }
    return true;
  };

  /** The grant ended at the machine: Stop, detach, tab replaced, a disallowed navigation or a lost heartbeat. */
  const ended = async (
    machine: MachineCaller,
    event: Extract<BrowserEvent, { kind: "grant_ended" }>
  ): Promise<void> => {
    await revokeSharedTabGrants(
      db,
      clock,
      and(
        eq(browserStates.workspaceId, machine.workspaceId),
        eq(browserStates.machineId, machine.machineId),
        eq(browserStates.conversationId, event.conversation_id),
        eq(browserStates.profileId, event.profile_id),
        eq(browserStates.grantEpoch, event.grant_epoch)
      )
    );
  };

  /** The relay's entry for a machine's unsolicited browser event. Never throws. */
  const onMachineEvent = async (
    machine: MachineCaller,
    event: BrowserEvent
  ): Promise<void> => {
    try {
      if (event.kind === "granted") {
        await granted(machine, event);
      } else {
        await ended(machine, event);
      }
    } catch (error) {
      console.error("A shared-tab event from a machine failed", error);
    }
  };

  /**
   * The machine's last connection closed. Its grants live in the daemon's
   * memory and the person can't see the agent act, so they end here; a call
   * after the machine is back asks for a new grant.
   */
  const machineOffline = async (machine: MachineCaller): Promise<void> => {
    try {
      await revokeSharedTabGrants(
        db,
        clock,
        and(
          eq(browserStates.workspaceId, machine.workspaceId),
          eq(browserStates.machineId, machine.machineId)
        )
      );
    } catch (error) {
      console.error(
        "Ending shared-tab grants of an offline machine failed",
        error
      );
    }
  };

  return { granted, machineOffline, offer, onMachineEvent };
};

export type BrowserGrants = ReturnType<typeof createBrowserGrants>;
