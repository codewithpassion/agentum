import type { ToolAnnotations } from "@modelcontextprotocol/server";
import {
  base64Length,
  checkImage,
  sniffImageType,
  toBase64,
} from "@repo/protocol/images";
import { libraryWriteReceipt } from "@repo/protocol/library-receipt";
import { z } from "zod";
import type { LibraryBashResult, McpPorts } from "../ports";
import { ToolError } from "../result";
import {
  defineTool,
  READ_ONLY,
  type ToolDefinition,
  WRITE_UPDATE,
} from "./define";
import { takeStaged } from "./uploads";

const MAX_SCRIPT_BYTES = 8 * 1024;

/** Runs a script that can change files and cannot be undone. A repeat may change them again. */
const SCRIPT_WRITE: ToolAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
  readOnlyHint: false,
};

const script = z
  .string()
  .min(1)
  .refine(
    (value) => new TextEncoder().encode(value).byteLength <= MAX_SCRIPT_BYTES,
    { message: "script is limited to 8 KB" }
  )
  .describe(
    "The bash script to run, up to 8 KB measured in UTF-8 bytes. Its working directory is /library."
  );

/** Stdout as it is, then stderr under a label, then the exit code. */
const libraryText = (result: LibraryBashResult): string => {
  const lines: string[] = [];
  if (result.stdout !== "") {
    lines.push(result.stdout);
  }
  if (result.stderr !== "") {
    lines.push("stderr:", result.stderr);
  }
  lines.push(`exit code ${result.exitCode}`);
  return lines.join("\n");
};

const MAX_FILE_BYTES = 10 * 1024 * 1024;
// Linear check: a regex with a repeated group overflows the stack on multi-MB input.
const BASE64_BODY = /^[A-Za-z0-9+/]*$/;
/** The bytes to write: the inline content decoded, or the staged upload taken. */
const bytesOf = (
  input: { content?: string; encoding: "text" | "base64"; uploadId?: string },
  takeUpload: McpPorts["takeUpload"]
): Promise<Uint8Array> => {
  if (input.uploadId !== undefined) {
    return takeStaged(takeUpload, input.uploadId, "content");
  }
  const content = input.content ?? "";
  return Promise.resolve(
    input.encoding === "base64"
      ? Uint8Array.from(atob(content), (char) => char.charCodeAt(0))
      : new TextEncoder().encode(content)
  );
};

const isBase64 = (value: string): boolean => {
  if (value.length % 4 !== 0) {
    return false;
  }
  const padding = value.endsWith("==") ? 2 : Number(value.endsWith("="));
  return BASE64_BODY.test(value.slice(0, value.length - padding));
};
const path = z
  .string()
  .min(1)
  .describe(
    "Library path from the root, as agents/<slug>/notes.md or /library/agents/<slug>/notes.md (both name the same file); use the task folder agents/<slug>/tasks/<runId>/ for task files."
  );

const base64Of = (bytes: Uint8Array): string => {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(""));
};

// V4.13 leaves binary detection unspecified: valid UTF-8 without NUL is text.
// Preserve BOMs so reading and writing the returned content preserves bytes.
const contentOf = (
  bytes: Uint8Array
): { content: string; encoding: "text" | "base64" } => {
  if (!bytes.includes(0)) {
    try {
      return {
        content: new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes),
        encoding: "text",
      };
    } catch {
      // Invalid UTF-8 is binary; return every byte as base64.
    }
  }
  return { content: base64Of(bytes), encoding: "base64" };
};

export const libraryTools = (ports: McpPorts): ToolDefinition[] => [
  defineTool({
    annotations: READ_ONLY,
    description:
      "Lists files and folders in one library directory, with etags and metadata. The empty directory is the library root. Use the task folder agents/<slug>/tasks/<runId>/ for task files; paths are read from the library root, and a leading /library/ is accepted. Access is limited to the caller's library grants.",
    inputSchema: z.strictObject({
      dir: z
        .string()
        .default("")
        .describe(
          "Library directory from the root, with or without /library; defaults to the root. Use the task folder agents/<slug>/tasks/<runId>/ for task files."
        ),
    }),
    name: "library_list",
    run: async (input) => {
      const entries = await ports.libraryList(input);
      return { data: { entries }, text: JSON.stringify({ entries }, null, 2) };
    },
    title: "List library files",
  }),
  defineTool({
    annotations: READ_ONLY,
    description:
      "Reads a library file and its metadata, including etag. Images come back as images you can see: a PNG, JPEG, GIF or WebP up to 4.5 MB as base64 and 2000x2000 comes back as its metadata plus the picture, with no base64 text. Other content is text for valid UTF-8 without NUL, otherwise base64; encoding identifies which. Pass encoding base64 to get any file, an image too, as base64 bytes. Use the task folder agents/<slug>/tasks/<runId>/ for task files and library_list to find paths.",
    inputSchema: z.strictObject({
      encoding: z
        .enum(["base64"])
        .optional()
        .describe(
          "base64 returns the raw bytes as base64 even for an image. Omit it to see images as pictures."
        ),
      path,
    }),
    name: "library_read",
    run: async (input) => {
      const { bytes, entry } = await ports.libraryRead({ path: input.path });
      if (input.encoding === "base64") {
        const data = { content: toBase64(bytes), encoding: "base64", entry };
        return { data, text: JSON.stringify(data, null, 2) };
      }
      const mimeType = sniffImageType(bytes);
      if (mimeType !== null) {
        const check = checkImage(bytes, base64Length(bytes.byteLength));
        const data = check.ok
          ? {
              encoding: "image",
              entry,
              height: check.height,
              mimeType,
              width: check.width,
            }
          : {
              encoding: "image",
              entry,
              mimeType,
              note: `The picture is not attached: ${check.reason}. Pass encoding base64 for the raw bytes.`,
            };
        return {
          data,
          ...(check.ok ? { image: { data: toBase64(bytes), mimeType } } : {}),
          text: JSON.stringify(data, null, 2),
        };
      }
      const data = { entry, ...contentOf(bytes) };
      return { data, text: JSON.stringify(data, null, 2) };
    },
    title: "Read a library file",
  }),
  defineTool({
    annotations: WRITE_UPDATE,
    description:
      "Writes a library file from text (UTF-8, the default), base64 bytes, or a staged upload, up to 10 MB. Give exactly one of content or uploadId. A tool call carries about 1 MB, so for a binary file over about 700 KB call request_upload, send the file to its URL, then pass the uploadId here. Use the task folder agents/<slug>/tasks/<runId>/ for task files. The result says where the file landed and whether it is in this run's task folder. Pass ifEtag from library_read to avoid overwriting a changed file; on conflict read again and reconcile before retrying. Wiki edits without write access use wiki_suggest_edit.",
    inputSchema: z
      .strictObject({
        content: z
          .string()
          .max(4 * Math.ceil(MAX_FILE_BYTES / 3))
          .optional()
          .describe(
            "File content as text or standard padded base64, according to encoding. Give this or uploadId."
          ),
        encoding: z
          .enum(["text", "base64"])
          .default("text")
          .describe("Content encoding; defaults to text (UTF-8)."),
        ifEtag: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional etag from library_read; refuses the write if the file changed."
          ),
        path,
        uploadId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "The uploadId of a file sent to a request_upload URL. Used once, even by a call that fails, so a retry needs a new upload. Give this or content."
          ),
      })
      .refine(
        (input) =>
          (input.content === undefined) !== (input.uploadId === undefined),
        "Give exactly one of content or uploadId."
      )
      .refine(
        (input) =>
          input.encoding !== "base64" ||
          input.content === undefined ||
          isBase64(input.content),
        "Content must be standard padded base64."
      ),
    name: "library_write",
    run: async (input) => {
      const bytes = await bytesOf(input, ports.takeUpload);
      if (bytes.byteLength > MAX_FILE_BYTES) {
        throw new ToolError(
          "validation",
          "Library files are limited to 10 MB."
        );
      }
      const entry = await ports
        .libraryWrite({
          bytes,
          path: input.path,
          ...(input.ifEtag === undefined ? {} : { ifEtag: input.ifEtag }),
        })
        .catch((error: unknown) => {
          if (error instanceof ToolError && error.code === "conflict") {
            throw new ToolError(
              "conflict",
              `${error.message}. Call library_read for the current content and etag, reconcile your change, then retry library_write with that etag as ifEtag.`
            );
          }
          throw error;
        });
      const { taskFolder, ...written } = entry;
      const receipt = libraryWriteReceipt({
        bytes: written.size,
        path: written.path,
        ...(taskFolder === undefined ? {} : { taskFolder }),
      });
      return {
        data: { entry: written },
        text: `${receipt}\n${JSON.stringify({ entry: written }, null, 2)}`,
      };
    },
    title: "Write a library file",
  }),
  defineTool({
    annotations: READ_ONLY,
    description:
      "Lists a library file's versions newest first, including author, etag and operation. History remains available after deletion. Use the task folder agents/<slug>/tasks/<runId>/ for task files. A path may start with /library/ or not; both name the same file.",
    inputSchema: z.strictObject({ path }),
    name: "library_versions",
    run: async (input) => {
      const versions = await ports.libraryVersions(input);
      return {
        data: { versions },
        text: JSON.stringify({ versions }, null, 2),
      };
    },
    title: "List library file versions",
  }),
  defineTool({
    annotations: SCRIPT_WRITE,
    description:
      'Runs a bash script in a sandbox over the workspace\'s file library. The library is mounted at /library, which is the working directory. Task files go in agents/<slug>/tasks/<runId>/ under /library. Files there persist and are shared by every agent and person in the workspace. Files outside /library exist only for this call and vanish afterwards. python3, sqlite3, tar and js-exec are not available. An agent that runs in the isolate can run JavaScript and TypeScript with its run_script tool. curl works for an agent that has network access turned on, and sends the request through the platform. It accepts http and https only, and refuses private, loopback, link-local and internal addresses. Redirects are always followed and checked. Answers are capped at 5 MB, and curl has a 30 second limit (the 10 second run limit of the script still applies). These curl flags are supported: -s -S -X -H -d -I -i -o -u -A -f -L. When network access is off for the agent, or the caller is not an agent run, curl says "Network access is off for this agent." and fails. Most coreutils, grep, sed, awk, jq, find and sort work. Every call starts a fresh shell, so variables and cd do not carry over between calls. Limits: 10 seconds of run time, 8 KB of script, at most 2,000 storage calls (a recursive grep over hundreds of files can use many), and at most 64 KB each of stdout and stderr is returned. The result gives stdout, stderr and the exit code. A non-zero exit code is a normal result to read, not a tool failure.',
    inputSchema: z.strictObject({ script }),
    name: "bash",
    run: async (input) => {
      const result = await ports.libraryBash({ script: input.script });
      return {
        data: {
          exitCode: result.exitCode,
          stderr: result.stderr,
          stderrTruncated: result.stderrTruncated,
          stdout: result.stdout,
          stdoutTruncated: result.stdoutTruncated,
          storageCalls: result.storageCalls,
          wallMs: result.wallMs,
        },
        text: libraryText(result),
      };
    },
    title: "Run a shell script on the workspace library",
  }),
];
