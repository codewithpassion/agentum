// Screenshots and GIFs (docs/v4/browser-control.md, "Captures"): objects in
// the BROWSER_STATE bucket under `captures/`, a `browser_captures` row that
// expires after 24 hours, an authorized read and "Keep" into the library.

import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import { agents } from "@repo/db/schema/agents";
import { browserCaptures as captures } from "@repo/db/schema/browser";
import { sessions } from "@repo/db/schema/sessions";
import type { BrowserCaptureKind } from "@repo/db/shared";
import { BROWSER_STATE_TTL_MS } from "@repo/db/shared";
import type { CaptureHandle } from "@repo/protocol/browser";
import { and, eq, gt, lte } from "drizzle-orm";
import { authorize, ForbiddenError } from "../authz.ts";
import { sha256Bytes } from "../crypto.ts";
import { notFound } from "../errors.ts";
import type { LibraryService } from "../library.ts";
import type { Clock } from "../runs/types.ts";
import { visibleSessions } from "../sessions.ts";
import type { Principal } from "../workspaces.ts";
import { sweepOrphans } from "./browser-state-sweep.ts";
import type { BrowserObjectStore } from "./ports.ts";

export interface StoreCaptureInput {
  agentId: string;
  bytes: Uint8Array;
  conversationId: string;
  kind: BrowserCaptureKind;
  runId: string;
  workspaceId: string;
}

export interface BrowserCaptures {
  /** Copies the capture into the library at `agents/<slug>/browser-captures/<file>`. */
  keep: (principal: Principal, captureId: string) => Promise<{ path: string }>;
  /** The bytes, for a member who can read the conversation. Refuses past `expires_at`. */
  read: (
    principal: Principal,
    captureId: string
  ) => Promise<{ bytes: Uint8Array; mimeType: CaptureHandle["mimeType"] }>;
  store: (input: StoreCaptureInput) => Promise<CaptureHandle>;
  /** Deletes expired rows and their objects. */
  sweep: () => Promise<number>;
}

export const createBrowserCaptures = ({
  db,
  clock,
  library,
  objects,
}: {
  atomic: Atomic;
  clock: Pick<Clock, "now">;
  db: Database;
  library: Pick<LibraryService, "write">;
  objects: BrowserObjectStore;
}): BrowserCaptures => {
  const mime = (kind: BrowserCaptureKind): CaptureHandle["mimeType"] =>
    kind === "gif" ? "image/gif" : "image/png";
  const load = async (principal: Principal, id: string) => {
    if (principal.kind !== "user") {
      throw new ForbiddenError("sessions.read");
    }
    const { workspaceId } = principal;
    authorize(principal, "sessions.read", { kind: "session", workspaceId });
    const now = clock.now().toISOString();
    const [row] = await db
      .select({ capture: captures, slug: agents.slug })
      .from(captures)
      .innerJoin(
        sessions,
        and(
          eq(sessions.id, captures.conversationId),
          eq(sessions.agentId, captures.agentId)
        )
      )
      .innerJoin(
        agents,
        and(
          eq(agents.id, captures.agentId),
          eq(agents.workspaceId, workspaceId)
        )
      )
      .where(
        and(
          eq(captures.id, id),
          eq(captures.workspaceId, workspaceId),
          gt(captures.expiresAt, now),
          await visibleSessions(db, principal, now)
        )
      );
    if (!row) {
      throw notFound();
    }
    const bytes = await objects.get(row.capture.r2Key);
    if (
      !bytes ||
      (await sha256Bytes(bytes)) !== row.capture.sha256 ||
      row.capture.expiresAt <= clock.now().toISOString()
    ) {
      throw notFound();
    }
    return { bytes, mimeType: mime(row.capture.kind), slug: row.slug };
  };
  return {
    keep: async (principal, id) => {
      const { bytes, mimeType, slug } = await load(principal, id);
      const path = `agents/${slug}/browser-captures/${id}.${mimeType === "image/gif" ? "gif" : "png"}`;
      await library.write(principal, path, bytes);
      return { path };
    },
    read: async (principal, id) => {
      const { bytes, mimeType } = await load(principal, id);
      return { bytes, mimeType };
    },
    store: async ({
      bytes,
      kind,
      workspaceId,
      agentId,
      conversationId,
      runId,
    }) => {
      const at = clock.now();
      const expiresAt = new Date(
        at.getTime() + BROWSER_STATE_TTL_MS
      ).toISOString();
      const id = crypto.randomUUID();
      const r2Key = `captures/${workspaceId}/${id}`;
      const sha256 = await sha256Bytes(bytes);
      const byteSize = bytes.byteLength;
      // Reserve before uploading so the orphan sweep cannot remove an in-flight capture.
      await db.insert(captures).values({
        agentId,
        byteSize,
        conversationId,
        createdAt: at.toISOString(),
        expiresAt,
        id,
        kind,
        r2Key,
        runId,
        sha256,
        workspaceId,
      });
      try {
        await objects.put(r2Key, bytes);
      } catch (error) {
        await db.delete(captures).where(eq(captures.id, id));
        throw error;
      }
      return {
        byteSize,
        captureId: id,
        expiresAt,
        mimeType: mime(kind),
        sha256,
      };
    },
    sweep: async () => {
      const expired = await db
        .delete(captures)
        .where(lte(captures.expiresAt, clock.now().toISOString()))
        .returning({ id: captures.id });
      await sweepOrphans({ db, objects }, "captures/");
      return expired.length;
    },
  };
};
