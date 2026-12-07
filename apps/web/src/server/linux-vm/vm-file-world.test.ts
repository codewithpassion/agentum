import { describe, expect, test } from "bun:test";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import type {
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { LIBRARY_SYNC_HEADER, PLATFORM_KEY } from "@repo/protocol/server-keys";
import type { McpTool } from "../pi-run-mcp.ts";
import { withLibraryFlush, withLibrarySyncHeader } from "./vm-file-world.ts";

const NO_API = {} as ToolExecutionApi;
const CONTEXT: Context = {
  abortSignal: undefined,
  toString: () => "test-context",
  value: () => undefined,
};

const servers = {
  [PLATFORM_KEY]: {
    headers: { Authorization: "Bearer t" },
    type: "http" as const,
    url: "https://hm.example/mcp",
  },
  notion: {
    headers: { Authorization: "Bearer t" },
    type: "http" as const,
    url: "https://hm.example/api/proxy/c1",
  },
};

describe("withLibrarySyncHeader", () => {
  test("marks only the platform entry, and only once the VM holds the library", () => {
    expect(withLibrarySyncHeader(servers, false)).toBe(servers);
    const marked = withLibrarySyncHeader(servers, true);
    expect(marked[PLATFORM_KEY]?.headers).toEqual({
      Authorization: "Bearer t",
      [LIBRARY_SYNC_HEADER]: "synced",
    });
    expect(marked.notion).toEqual(servers.notion);
    expect(servers[PLATFORM_KEY].headers).toEqual({
      Authorization: "Bearer t",
    });
  });
});

describe("withLibraryFlush", () => {
  const tool = (name: string): McpTool => ({ inputSchema: {}, name });
  const registration = (name: string, calls: string[]): ToolRegistration => ({
    description: name,
    execute: () => {
      calls.push(name);
      return Promise.resolve({ isError: false, output: [] });
    },
    name: `harbourmaster_${name}`,
    parameters: Type.Object({}),
  });

  const wrapped = (calls: string[]) =>
    withLibraryFlush(
      [
        registration("artifact_create", calls),
        registration("artifact_update", calls),
        registration("library_versions", calls),
      ],
      [
        tool("artifact_create"),
        tool("artifact_update"),
        tool("library_versions"),
      ],
      () => {
        calls.push("flush");
        return Promise.resolve();
      }
    );

  test("a publish from a library folder sends the VM's changes first", async () => {
    const calls: string[] = [];
    const [create, update] = wrapped(calls);
    await create?.execute(
      { fromLibraryPath: "agents/ada/site" },
      NO_API,
      CONTEXT
    );
    await update?.execute(
      { fromLibraryPath: "/library/agents/ada/site" },
      NO_API,
      CONTEXT
    );
    expect(calls).toEqual([
      "flush",
      "artifact_create",
      "flush",
      "artifact_update",
    ]);
  });

  test("a publish with inline files and every other tool go straight through", async () => {
    const calls: string[] = [];
    const [create, , versions] = wrapped(calls);
    await create?.execute({ files: [] }, NO_API, CONTEXT);
    await versions?.execute({ fromLibraryPath: "x" }, NO_API, CONTEXT);
    expect(calls).toEqual(["artifact_create", "library_versions"]);
  });
});
