import { z } from "zod";
import type { UploadSlot } from "../ports";
import { defineTool, type ToolDefinition, WRITE_CREATE } from "./define";

/** The command that sends a file to the slot, ready to run. */
const curlLine = (url: string): string =>
  `curl -X PUT --data-binary @<path-to-file> "${url}"`;

export const uploadTools = (
  requestUpload: () => Promise<UploadSlot>
): ToolDefinition[] => [
  defineTool({
    annotations: WRITE_CREATE,
    description:
      "Gives a one-time URL to send a file to, for files too big to pass as a tool argument, such as a `.skill` archive. Send the file's raw bytes as the body of a PUT (or POST) to the URL, with no auth header, then pass the uploadId to the tool that uses it: import_skill takes it today. The URL expires after 15 minutes and the upload is used once.",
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
          `Then call import_skill with uploadId "${slot.uploadId}".`,
        ].join("\n"),
      };
    },
    title: "Request upload URL",
  }),
];
