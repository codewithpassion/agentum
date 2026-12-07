import { resolveLibraryPath } from "@repo/services/library/path";

/**
 * The library path a script's path means: no leading slash, `""` for the
 * root. `home` is a library path with no slash at either end, or `""` for the
 * root. A relative path starts in `home` unless it starts with a top-level
 * library folder such as `agents/`, and an absolute path must be under
 * `/library` or `/workspace/library` (see `resolveLibraryPath`).
 */
export const libraryPathOf = (home: string, path: string): string =>
  resolveLibraryPath(path, { home });
