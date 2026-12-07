import { invalid } from "../errors.ts";

export const LIBRARY_PATH_MAX_BYTES = 512;
export const LIBRARY_PATH_MAX_SEGMENTS = 20;

const CONTROL_CHARS = /\p{Cc}/u;
const encoder = new TextEncoder();

/**
 * The one place library paths are cleaned. Returns the path without a leading
 * slash, `.` and empty segments dropped and `..` resolved; the root is the
 * empty string. Refuses a `..` that climbs past the root, control characters,
 * more than 512 bytes and more than 20 segments.
 */
export const normalizePath = (raw: string): string => {
  if (CONTROL_CHARS.test(raw)) {
    throw invalid("Path contains control characters");
  }
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment !== "..") {
      segments.push(segment);
      continue;
    }
    if (segments.length === 0) {
      throw invalid("Path leaves the library");
    }
    segments.pop();
  }
  if (segments.length > LIBRARY_PATH_MAX_SEGMENTS) {
    throw invalid(`Path has more than ${LIBRARY_PATH_MAX_SEGMENTS} segments`);
  }
  const path = segments.join("/");
  if (encoder.encode(path).byteLength > LIBRARY_PATH_MAX_BYTES) {
    throw invalid(`Path is longer than ${LIBRARY_PATH_MAX_BYTES} bytes`);
  }
  return path;
};

/**
 * The top-level folders of every workspace library. A relative path that
 * starts with one of them names that folder from the root, even when the
 * caller reads relative paths from an agent's home, so `agents/<slug>/x` never
 * becomes `agents/<slug>/agents/<slug>/x`.
 */
export const LIBRARY_ROOTS: readonly string[] = [
  "agents",
  "people",
  "shared",
  "teams",
  "wiki",
];

/** The absolute folders the library is mounted at on some runtime. */
const LIBRARY_MOUNTS = ["/library", "/workspace/library"];

const firstSegment = (path: string): string =>
  path.split("/").find((segment) => segment !== "" && segment !== ".") ?? "";

/**
 * The library path a tool's argument names, without a leading slash and `""`
 * for the root. Pure: no call to the library.
 *
 * - `/library/<p>` and `/workspace/library/<p>` name `<p>`.
 * - Any other absolute path is refused.
 * - A relative path whose first folder is one of `LIBRARY_ROOTS` names that
 *   folder from the root.
 * - Any other relative path starts in `home` (`agents/<slug>`) when one is
 *   given, and at the root otherwise.
 *
 * The result goes through `normalizePath`, so its limits apply.
 */
export const resolveLibraryPath = (
  raw: string,
  options: { home?: string } = {}
): string => {
  if (raw.startsWith("/")) {
    const mount = LIBRARY_MOUNTS.find(
      (prefix) => raw === prefix || raw.startsWith(`${prefix}/`)
    );
    if (mount === undefined) {
      throw invalid(
        `${raw} is not in the library. Library paths start with /library/, as in /library/agents/<slug>/notes.md, or are relative.`
      );
    }
    return normalizePath(raw.slice(mount.length));
  }
  const home = options.home ?? "";
  if (home === "" || LIBRARY_ROOTS.includes(firstSegment(raw))) {
    return normalizePath(raw);
  }
  return normalizePath(`${home}/${raw}`);
};

const DOUBLED_HOME = /^agents\/([^/]+)\/agents\/\1(?:\/|$)/;

/**
 * Refuses `agents/<slug>/agents/<slug>/...`, a home path read from inside the
 * home. Nobody means it, and the file would not show where it was meant to.
 */
export const refuseDoubledHome = (path: string): void => {
  const match = DOUBLED_HOME.exec(path);
  if (match) {
    const home = `agents/${match[1]}`;
    throw invalid(
      `${path} repeats the agent's home folder. Did you mean ${path.slice(home.length + 1)}? Write /library/${home}/... or a path relative to the home.`
    );
  }
};

/** The folder holding `path`. The root is the empty string. */
export const parentOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
};

/** Every folder above `path`, outermost first: `a/b/c` gives `a`, `a/b`. */
export const ancestorsOf = (path: string): string[] => {
  const segments = path.split("/").slice(0, -1);
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
};
