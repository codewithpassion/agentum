// The `/library` link of the managed sandbox. The working copy stays in
// `/workspace/library`, the part of the sandbox kept across idle pauses, and
// `/library` points at it, so `/library/...` names a library file there as it
// does in the other runtimes. The agent may have made `/library` a real folder
// before the first pull (`mkdir -p /library/agents/...`). Its files then move
// into the working copy, where they win over a pulled file of the same name
// because they are the newer work, and the folder becomes the link.

import { cp, lstat, mkdir, readlink, rm, symlink } from "node:fs/promises";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Makes `link` a symbolic link to `dir`, merging a real folder at `link` into
 * `dir` first. Returns a warning to print, or null when the link is in place.
 * Never throws: a sandbox where `/` is not writable keeps working without it.
 */
export const ensureLibraryLink = async (
  dir: string,
  link: string
): Promise<string | null> => {
  try {
    const found = await lstat(link).catch(() => null);
    if (found?.isSymbolicLink() && (await readlink(link)) === dir) {
      return null;
    }
    if (found && !found.isSymbolicLink() && !found.isDirectory()) {
      return `${link} is a file, so it was left alone and is not your library copy`;
    }
    await mkdir(dir, { recursive: true });
    if (found?.isDirectory()) {
      await cp(link, dir, { force: true, recursive: true });
      await rm(link, { force: true, recursive: true });
    } else if (found) {
      await rm(link, { force: true });
    }
    await symlink(dir, link);
    return null;
  } catch (error) {
    return `could not link ${link} to ${dir}: ${messageOf(error)}`;
  }
};
