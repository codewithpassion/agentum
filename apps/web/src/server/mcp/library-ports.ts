// The library and wiki tools' view of the library and wiki services, bound to
// the caller's principal like `createSkillPorts`. Each member is a thin call, so
// the services' `authorize`, path and access rules apply as they do in the UI.

import { taskFolderPath } from "@repo/db/shared";
import type {
  LibraryEntryInfo,
  LibraryVersionInfo,
  McpPorts,
} from "@repo/mcp/ports";
import { isServiceError, notFound } from "@repo/services/errors";
import type { LibraryEntry } from "@repo/services/library";
import { resolveLibraryPath } from "@repo/services/library/path";
import type { Principal } from "@repo/services/workspaces";
import type { Services } from "../compose.ts";
import { guarded } from "./guarded.ts";

export type LibraryPorts = Pick<
  McpPorts,
  | "libraryList"
  | "libraryRead"
  | "libraryVersions"
  | "libraryWrite"
  | "wikiRead"
  | "wikiSuggestEdit"
>;

const toEntryInfo = (entry: LibraryEntry): LibraryEntryInfo => ({
  etag: entry.etag,
  kind: entry.kind,
  mtime: entry.mtime,
  path: entry.path,
  size: entry.size,
  updatedBy: entry.updatedBy,
});

/**
 * Runs `work` on the library path `raw` names. The MCP tools read paths from
 * the root, so `/library/...` and `agents/...` name the same file. A missing
 * file is named by that path.
 */
const atPath = <T>(raw: string, work: (path: string) => Promise<T>) =>
  guarded(async () => {
    const path = resolveLibraryPath(raw);
    try {
      return await work(path);
    } catch (error) {
      if (isServiceError(error) && error.code === "not_found") {
        throw notFound(`Not found: /library/${path}`);
      }
      throw error;
    }
  });

export const createLibraryPorts = ({
  principal,
  services,
}: {
  principal: Principal;
  services: Services;
}): LibraryPorts => {
  const { library, wiki, wikiSuggestions } = services;
  return {
    libraryList: ({ dir }) =>
      atPath(dir, async (path) =>
        (await library.list(principal, path)).map(toEntryInfo)
      ),

    libraryRead: ({ path }) =>
      atPath(path, async (resolved) => {
        const { bytes, entry } = await library.read(principal, resolved);
        return { bytes, entry: toEntryInfo(entry) };
      }),

    libraryVersions: ({ path }) =>
      atPath(path, async (resolved) =>
        (await library.versions(principal, resolved)).map(
          (version): LibraryVersionInfo => ({
            authorId: version.authorId,
            authorKind: version.authorKind,
            createdAt: version.createdAt,
            etag: version.etag,
            id: version.id,
            op: version.op,
            path: version.path,
            runId: version.runId,
            sha256: version.sha256,
            size: version.size,
            version: version.version,
          })
        )
      ),

    libraryWrite: ({ bytes, ifEtag, path }) =>
      atPath(path, async (resolved) => {
        const entry = toEntryInfo(
          await library.write(
            principal,
            resolved,
            bytes,
            ifEtag === undefined ? {} : { ifEtag }
          )
        );
        if (principal.kind !== "run") {
          return entry;
        }
        const { slug } = await services.agents.get(
          principal,
          principal.agentId
        );
        return { ...entry, taskFolder: taskFolderPath(slug, principal.runId) };
      }),

    wikiRead: ({ path }) => guarded(() => wiki.page(principal, path)),

    wikiSuggestEdit: ({ body, path, summary }) =>
      guarded(async () => {
        const suggestion = await wikiSuggestions.suggest(
          principal,
          path,
          body,
          summary
        );
        return { id: suggestion.id };
      }),
  };
};
