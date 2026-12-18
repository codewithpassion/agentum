import { z } from "zod";
import type { McpPorts, UploadSlot } from "../ports";
import { ToolError } from "../result";
import { defineTool, type ToolDefinition, WRITE_CREATE } from "./define";

/** The command that sends a file to the slot, ready to run. */
const curlLine = (url: string): string =>
  `curl -X PUT --data-binary @<path-to-file> "${url}"`;

/** The tools that take an uploadId, for the request_upload text. */
const CONSUMERS =
  "artifact_create, artifact_update, library_write or import_skill";

/**
 * The bytes of the caller's staged upload, used once. `inline` names the
 * argument to use instead on a server without uploads.
 */
export const takeStaged = (
  takeUpload: McpPorts["takeUpload"],
  uploadId: string,
  inline: string
): Promise<Uint8Array> => {
  if (!takeUpload) {
    throw new ToolError(
      "validation",
      `Uploads are not set up here. Pass ${inline} instead.`
    );
  }
  return takeUpload(uploadId);
};

export const uploadTools = (
  requestUpload: () => Promise<UploadSlot>
): ToolDefinition[] => [
  defineTool({
    annotations: WRITE_CREATE,
    description: `Gives a one-time URL to send a file to, for files too big to pass as a tool argument, such as a video or image for an artifact, a large library file or a \`.skill\` archive. Send the file's raw bytes as the body of a PUT (or POST) to the URL, with no auth header, then pass the uploadId to ${CONSUMERS}. The URL expires after 15 minutes. The upload is used once, even by a call that fails, so request one URL per file and a new one to retry.`,
    inputSchema: z.strictObject({}),
    name: "request_upload",
    run: async () => {
      const slot = await requestUpload();
      return {
        data: { upload: slot },
        text: [
          `Upload ${slot.uploadId} is ready until ${slot.expiresAt}, up to ${slot.maxBytes} bytes.`,
          `Send the file: ${curlLine(slot.url)}`,
          "On Windows PowerShell, call curl.exe rather than curl, which is an alias there. Without curl, send the bytes as the body of an HTTP PUT to the URL with any client.",
          `Then pass uploadId "${slot.uploadId}" to ${CONSUMERS}: as a file's uploadId in artifact_create or artifact_update, or as uploadId in library_write or import_skill.`,
        ].join("\n"),
      };
    },
    title: "Request upload URL",
  }),
];
