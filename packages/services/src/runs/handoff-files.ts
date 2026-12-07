/**
 * The files a finished hand-off child leaves for the agent it wakes. The child
 * wrote them into its own task folder, which the parent agent cannot read, so
 * they are copied into the task folder of the parent's wake run. Reads go
 * through the library as the child run. Writes are staged through the library
 * as the wake run: the bytes are stored first, and the rows (version, entry,
 * event) are committed in the same atomic write as the run itself. So the run
 * can never start without its files, and the versions carry its id, which is
 * how a Slack reply finds the files to upload.
 */
import type { Database } from "@repo/db";
import { libraryEntries } from "@repo/db/schema/library";
import { and, asc, eq } from "drizzle-orm";
import {
  type LibraryService,
  type StagedWrite,
  underFolder,
} from "../library.ts";
import type { Principal } from "../workspaces.ts";

/**
 * At most this many files are copied. Each copy is a read and a staged write,
 * about fifteen D1 and R2 calls inside the request that completes the child,
 * and its rows join the run's one atomic write.
 */
export const HANDOFF_COPY_MAX_FILES = 20;
/** At most this many bytes in all. A library file is at most 10 MB. */
export const HANDOFF_COPY_MAX_BYTES = 50 * 1024 * 1024;

/** What the copy staged: `copied` are paths in `folder`, `skipped` stay in the child's folder. */
export interface HandoffFiles {
  copied: string[];
  folder: string;
  skipped: string[];
  staged: StagedWrite[];
}

type RunPrincipal = Extract<Principal, { kind: "run" }>;

/**
 * Stages every file under `from.folder` at the same relative path under
 * `to.folder`, in path order, until a limit is reached. A file that fails to
 * copy (the library is full, its bytes are gone) is skipped too. Returns null
 * when the child's folder holds no file.
 */
export const stageHandoffFiles = async (
  {
    db,
    library,
  }: { db: Database; library: Pick<LibraryService, "read" | "stageWrite"> },
  {
    from,
    to,
  }: {
    from: { folder: string; principal: RunPrincipal };
    to: { folder: string; principal: RunPrincipal };
  }
): Promise<HandoffFiles | null> => {
  const files = await db
    .select({ path: libraryEntries.path, size: libraryEntries.size })
    .from(libraryEntries)
    .where(
      and(
        underFolder(from.principal.workspaceId, from.folder),
        eq(libraryEntries.kind, "file")
      )
    )
    .orderBy(asc(libraryEntries.path));
  if (files.length === 0) {
    return null;
  }
  const result: HandoffFiles = {
    copied: [],
    folder: to.folder,
    skipped: [],
    staged: [],
  };
  let bytes = 0;
  for (const file of files) {
    if (
      result.copied.length >= HANDOFF_COPY_MAX_FILES ||
      bytes + file.size > HANDOFF_COPY_MAX_BYTES
    ) {
      result.skipped.push(file.path);
      continue;
    }
    const path = `${to.folder}${file.path.slice(from.folder.length)}`;
    try {
      // biome-ignore lint/performance/noAwaitInLoops: one file in memory at a time
      const read = await library.read(from.principal, file.path);
      result.staged.push(
        await library.stageWrite(to.principal, path, read.bytes)
      );
      result.copied.push(path);
      bytes += read.bytes.byteLength;
    } catch {
      result.skipped.push(file.path);
    }
  }
  return result;
};
