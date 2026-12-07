import {
  inTaskFolder,
  libraryWriteReceipt,
} from "@repo/protocol/library-receipt";
import { isServiceError } from "@repo/services/errors";
import type { LibraryOps } from "../library-bash/library-fs.ts";
import type { WebFetcher } from "../web-fetch/types.ts";
import { NETWORK_OFF_MESSAGE } from "../web-fetch/types.ts";
import { libraryPathOf } from "./library-path.ts";
import type {
  HostFetchRequest,
  HostFetchResult,
  ScriptHostApi,
} from "./script-host-api.ts";

export interface ScriptHostDeps {
  fetcher: WebFetcher | undefined;
  home: string;
  ops: Pick<LibraryOps, "list" | "read" | "write">;
  /** The run's task folder as a library path, for the write receipts. */
  taskFolder?: string;
}

const FAILED_MESSAGE = "The request failed.";

const lastSegment = (path: string): string =>
  path.slice(path.lastIndexOf("/") + 1);

/** The path as the model writes it: `/library/<path>`. */
const shown = (path: string): string =>
  path === "" ? "/library" : `/library/${path}`;

/** Runs a library call. A missing path fails naming the library path it resolved to. */
const named = async <T>(path: string, task: () => Promise<T>): Promise<T> => {
  try {
    return await task();
  } catch (error) {
    if (isServiceError(error) && error.code === "not_found") {
      throw new Error(`Not found: ${shown(path)}`, { cause: error });
    }
    throw error;
  }
};

/** The script holds the stub itself and can call it with anything, so every argument is checked here. */
const textArg = (value: unknown, name: string): string => {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
  return value;
};

const bytesArg = (value: unknown): Uint8Array => {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("bytes must be a Uint8Array");
  }
  return value;
};

/** The `HOST` API over a library and an optional fetcher. Pure: the caller binds the ops and the fetcher. */
export const createScriptHost = ({
  fetcher,
  home,
  ops,
  taskFolder,
}: ScriptHostDeps): ScriptHostApi => {
  const send = async (request: HostFetchRequest): Promise<HostFetchResult> => {
    if (fetcher === undefined) {
      return { message: NETWORK_OFF_MESSAGE, ok: false };
    }
    if (request.body !== undefined && !(request.body instanceof Uint8Array)) {
      return { message: "The request body must be bytes.", ok: false };
    }
    let result: Awaited<ReturnType<WebFetcher>>;
    try {
      result = await fetcher({
        ...(request.body === undefined ? {} : { body: request.body }),
        headers: Object.fromEntries(request.headers),
        method: request.method,
        url: request.url,
      });
    } catch {
      return { message: FAILED_MESSAGE, ok: false };
    }
    if (!result.ok) {
      return { message: result.message, ok: false };
    }
    return {
      body: result.bytes,
      headers: Object.entries(result.headers),
      ok: true,
      status: result.status,
      statusText: result.statusText,
    };
  };

  return {
    list: async (dir) => {
      const folder = libraryPathOf(home, textArg(dir, "dir"));
      return (await named(folder, () => ops.list(folder))).map((entry) => ({
        kind: entry.kind,
        name: lastSegment(entry.path),
        path: shown(entry.path),
      }));
    },
    read: async (path) => {
      const file = libraryPathOf(home, textArg(path, "path"));
      return (await named(file, () => ops.read(file))).bytes;
    },
    send,
    write: async (path, bytes) => {
      const file = libraryPathOf(home, textArg(path, "path"));
      const entry = await ops.write(file, bytesArg(bytes));
      return {
        bytes: entry.size,
        inTaskFolder:
          taskFolder !== undefined && inTaskFolder(entry.path, taskFolder),
        path: shown(entry.path),
        receipt: libraryWriteReceipt({
          bytes: entry.size,
          path: entry.path,
          ...(taskFolder === undefined ? {} : { taskFolder }),
        }),
      };
    },
  };
};
