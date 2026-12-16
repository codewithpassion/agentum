import type { BrowserStateRow } from "@repo/db/browser";
import {
  browserCaptures,
  browserStates as states,
  browserStateVersions as versions,
} from "@repo/db/schema/browser";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  lt,
  lte,
  type SQL,
  sql,
} from "drizzle-orm";
import type {
  BrowserStateStore,
  QueueTombstone,
  StateDeps,
} from "./browser-state.ts";

// An object has its own unique key, and a row is reserved before any put.
// Never delete on the strength of a listing taken before a database lookup.
export const sweepOrphans = async (
  { db, objects }: Pick<StateDeps, "db" | "objects">,
  prefix: "browser-states/" | "captures/"
) => {
  const table = prefix === "captures/" ? browserCaptures : versions;
  let cursor: string | undefined;
  let count = 0;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: each response supplies the next cursor
    const page = await objects.list(prefix, cursor);
    ({ cursor } = page);
    const live = new Set<string>();
    // Stay under D1's bound parameter limit for a full R2 page.
    for (let start = 0; start < page.keys.length; start += 90) {
      // biome-ignore lint/performance/noAwaitInLoops: bound simultaneous database work
      const rows = await db
        .select({ key: table.r2Key })
        .from(table)
        .where(inArray(table.r2Key, page.keys.slice(start, start + 90)));
      for (const row of rows) {
        live.add(row.key);
      }
    }
    const orphaned = page.keys.filter((k) => !live.has(k));
    if (orphaned.length) {
      await objects.delete(orphaned);
      count += orphaned.length;
    }
  } while (cursor);
  return count;
};

export const createMaintenance = (deps: StateDeps) => {
  const { db, objects, atomic, clock } = deps;
  const remove = async (
    row: BrowserStateRow,
    guard?: SQL,
    queue: QueueTombstone | undefined = deps.queueTombstone
  ) => {
    if (row.backend === "machine" && row.machineId && row.profileId) {
      if (!queue) {
        throw new Error("Browser tombstone queue unavailable");
      }
      await queue(row);
    }
    const where = and(eq(states.id, row.id), guard);
    let keys: { key: string }[] = [];
    let removed = false;
    await atomic(
      [
        db
          .update(states)
          .set({ generation: sql`${states.generation}+1` })
          .where(where)
          .returning({ id: states.id }),
        // Collect the keys in the same transaction, including saves racing Forget.
        db
          .delete(versions)
          .where(
            and(
              eq(versions.stateId, row.id),
              exists(db.select({ id: states.id }).from(states).where(where))
            )
          )
          .returning({ key: versions.r2Key }),
        db.delete(states).where(where).returning({ id: states.id }),
      ],
      (results) => {
        keys = results[1] as { key: string }[];
        removed = (results[2] as unknown[]).length === 1;
      }
    );
    if (removed && keys.length) {
      await objects.delete(keys.map((v) => v.key));
    }
    return { objects: removed ? keys.length : 0, states: Number(removed) };
  };
  const sweep: BrowserStateStore["sweep"] = async (queue) => {
    const at = clock.now();
    const now = at.toISOString();
    let after: string | undefined;
    const counts = { objects: 0, pendingVersions: 0, states: 0 };
    let failed = false;
    // Advance past failed deliveries as well as deleted rows. Stop after
    // fifty successful removals to keep normal ticks bounded.
    while (counts.states < 50) {
      // biome-ignore lint/performance/noAwaitInLoops: keyset pagination across failed tombstones
      const expired: BrowserStateRow[] = await db
        .select()
        .from(states)
        .where(
          and(
            lte(states.expiresAt, now),
            after ? gt(states.id, after) : undefined
          )
        )
        .orderBy(states.id)
        .limit(50 - counts.states);
      if (!expired.length) {
        break;
      }
      for (const row of expired) {
        after = row.id;
        try {
          // biome-ignore lint/performance/noAwaitInLoops: bound database and relay load during expiry
          const removed = await remove(row, lte(states.expiresAt, now), queue);
          counts.states += removed.states;
          counts.objects += removed.objects;
        } catch {
          // A failed relay delivery leaves its row for retry. Continue unrelated cleanup.
          failed = true;
        }
      }
    }
    const pending = await db
      .delete(versions)
      .where(
        and(
          eq(versions.status, "pending"),
          lt(
            versions.createdAt,
            new Date(at.getTime() - 3_600_000).toISOString()
          )
        )
      )
      .returning({ key: versions.r2Key });
    counts.pendingVersions = pending.length;
    counts.objects =
      (await sweepOrphans(deps, "browser-states/")) + counts.objects;
    if (failed) {
      throw new Error("Browser expiry incomplete");
    }
    return counts;
  };
  return { remove, sweep };
};
