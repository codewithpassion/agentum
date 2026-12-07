// How a Linux VM run shows one file world through the platform's MCP server.
// Once the VM holds the run's synced library, the platform entry carries
// `LIBRARY_SYNC_HEADER`, so `/mcp` leaves out the library file tools that would
// be a second copy of the same files. And a tool that publishes a library
// folder (`fromLibraryPath`) reads it on the server, so the VM's changes are
// sent first, or the artifact could miss a file written a moment ago.
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  LIBRARY_SYNC_HEADER,
  LIBRARY_SYNC_SYNCED,
  PLATFORM_KEY,
} from "@repo/protocol/server-keys";
import type { CloudStart } from "@repo/services/cloud/types";
import type { McpTool } from "../pi-run-mcp.ts";

type Servers = CloudStart["mcpServers"];

/** The MCP tools that read a library folder on the server when given `fromLibraryPath`. */
const PUBLISHING_TOOLS = new Set(["artifact_create", "artifact_update"]);

/** `servers` with the platform entry marked as synced when `synced` is true. */
export const withLibrarySyncHeader = (
  servers: Servers,
  synced: boolean
): Servers => {
  const platform = servers[PLATFORM_KEY];
  if (!(synced && platform)) {
    return servers;
  }
  return {
    ...servers,
    [PLATFORM_KEY]: {
      ...platform,
      headers: {
        ...platform.headers,
        [LIBRARY_SYNC_HEADER]: LIBRARY_SYNC_SYNCED,
      },
    },
  };
};

const readsLibraryFolder = (tool: McpTool, args: unknown): boolean =>
  PUBLISHING_TOOLS.has(tool.name) &&
  typeof args === "object" &&
  args !== null &&
  typeof (args as { fromLibraryPath?: unknown }).fromLibraryPath === "string";

/**
 * The registrations of one server's tools, where `artifact_create` and
 * `artifact_update` with `fromLibraryPath` run `flush` first. `tools` are the
 * MCP tools the registrations were made from, in the same order. A failed
 * flush is logged by `flush` itself, and the call goes on.
 */
export const withLibraryFlush = (
  registrations: ToolRegistration[],
  tools: readonly McpTool[],
  flush: () => Promise<void>
): ToolRegistration[] =>
  registrations.map((registration, index) => {
    const tool = tools[index];
    if (!(tool && PUBLISHING_TOOLS.has(tool.name))) {
      return registration;
    }
    return {
      ...registration,
      execute: async (args, api, context) => {
        if (readsLibraryFolder(tool, args)) {
          await flush();
        }
        return await registration.execute(args, api, context);
      },
    };
  });
