// Pi's own `read`, `write` and `edit` tools for a cloud run, working on the
// workspace library through `createLibraryEnv`. `bash` is left out: the
// environment has no shell, and the library `bash` tool over MCP covers it.
import {
  type Extension,
  hook,
  type ToolExecutionResult,
  type ToolHookCall,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import {
  computerInstructions,
  workspaceInstructions,
} from "@repo/protocol/attachments";
import { libraryWriteReceipt } from "@repo/protocol/library-receipt";
import { agentHomePath } from "@repo/services/library/home";
import { resolveLibraryPath } from "@repo/services/library/path";
import { LIBRARY_MOUNT } from "../library-bash/run.ts";

export const LIBRARY_TOOLS_EXTENSION = "hm-library-tools";

const SECTION_KEY = "library-files";

/**
 * The files section names the agent's home in the library. `slugOf` is read
 * when the prompt renders, because the extension is installed before the
 * agent's slug is known. Without a slug the section names the library root.
 */
const homeFor = async (
  slugOf: () => Promise<string | undefined>
): Promise<string> => {
  const slug = await slugOf();
  return slug === undefined
    ? LIBRARY_MOUNT
    : `${LIBRARY_MOUNT}/${agentHomePath(slug)}`;
};

/**
 * The run's task folder, as a library path, is read when the prompt renders.
 * Without an answer the section names no task folder.
 */
const taskFolderLine = async (
  taskFolderOf?: () => Promise<string | undefined>
): Promise<string | undefined> => {
  const path = await taskFolderOf?.();
  return path === undefined ? undefined : `${LIBRARY_MOUNT}/${path}`;
};

/** The tools whose result gets a receipt naming the library file. */
const WRITING_TOOLS = new Set(["edit", "write"]);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** The path as Pi's tools read it before they resolve it: unicode spaces as spaces, no leading `@`. */
const toolPathOf = (raw: string): string => {
  const spaced = raw.replace(UNICODE_SPACES, " ");
  return spaced.startsWith("@") ? spaced.slice(1) : spaced;
};

/**
 * The line a `write` or `edit` result gets: where the file landed, its size
 * and whether it is in the task folder, or for a failure, the library path the
 * argument named. Undefined for other tools and for a path that names no
 * library file.
 */
export const fileToolNote = async (
  call: Pick<ToolHookCall, "arguments" | "name">,
  failed: boolean,
  {
    sizeOf,
    slugOf,
    taskFolderOf,
  }: {
    sizeOf: (path: string) => Promise<number | undefined>;
    slugOf: () => Promise<string | undefined>;
    taskFolderOf?: () => Promise<string | undefined>;
  }
): Promise<string | undefined> => {
  const raw = call.arguments.path;
  if (!WRITING_TOOLS.has(call.name) || typeof raw !== "string") {
    return;
  }
  const slug = await slugOf();
  let path: string;
  try {
    path = resolveLibraryPath(toolPathOf(raw), {
      home: slug === undefined ? "" : agentHomePath(slug),
    });
  } catch {
    return;
  }
  if (failed) {
    return `The path ${raw} names ${LIBRARY_MOUNT}/${path}.`;
  }
  const bytes = await sizeOf(path);
  if (bytes === undefined) {
    return;
  }
  const taskFolder = await taskFolderOf?.();
  return libraryWriteReceipt({
    bytes,
    path,
    ...(taskFolder === undefined ? {} : { taskFolder }),
  });
};

/** The result with `note` as one more text part. */
const withNote = (
  result: ToolExecutionResult,
  note: string
): ToolExecutionResult => ({
  ...result,
  output: [...(result.output ?? []), { text: note, type: "text" }],
});

/**
 * A read changes nothing, so it may run again after a restart. A write and an edit may not.
 * `slugOf`, `taskFolderOf` and `computerOf` are read when the prompt renders.
 * `computerOf` answers the agent's attached computer, and the section then adds
 * how to use it. `readOnly` gives only the read tool and leaves `run_script` out
 * of the prompt, for a run that must not change the library.
 * `sizeOf` gives a library file's size after a `write` or `edit`, and with it
 * each of their results ends with a receipt (`fileToolNote`).
 */
export const libraryToolsExtension = (
  slugOf: () => Promise<string | undefined>,
  taskFolderOf?: () => Promise<string | undefined>,
  computerOf?: () => Promise<{ desktop: boolean } | undefined>,
  readOnly = false,
  sizeOf?: (path: string) => Promise<number | undefined>
): Extension => ({
  hooks:
    readOnly || sizeOf === undefined
      ? []
      : [
          hook(ToolTask, {
            afterTool: async (call, result) => {
              const note = await fileToolNote(call, result.isError === true, {
                sizeOf,
                slugOf,
                ...(taskFolderOf === undefined ? {} : { taskFolderOf }),
              });
              return note === undefined ? undefined : withNote(result, note);
            },
          }),
        ],
  name: LIBRARY_TOOLS_EXTENSION,
  sections: [
    {
      key: SECTION_KEY,
      render: async () => {
        const text = workspaceInstructions({
          attachments: false,
          home: await homeFor(slugOf),
          homeIsLocal: true,
          library: LIBRARY_MOUNT,
          runScript: !readOnly,
          scratch: { lasts: "call", path: null },
          taskFolder: await taskFolderLine(taskFolderOf),
        });
        const computer = await computerOf?.();
        return computer ? `${text}\n\n${computerInstructions(computer)}` : text;
      },
    },
  ],
  tools: readOnly
    ? [{ ...createReadTool(), replay: "safe" }]
    : [
        { ...createReadTool(), replay: "safe" },
        createWriteTool(),
        createEditTool(),
      ],
});
