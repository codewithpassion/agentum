// `request_upload`'s port: a staged upload slot for the caller, with the URL
// the file goes to, and `takeUpload`, which the tools that accept an uploadId
// use to read it. Offered only to people and runs, on a deployment that knows
// its own address and has uploads set up.
import type { McpPorts } from "@repo/mcp/ports";
import type { UploadsService } from "@repo/services/uploads";
import type { Principal } from "@repo/services/workspaces";
import { guarded } from "./guarded.ts";

export const createUploadPorts = ({
  principal,
  publicBaseUrl,
  uploads,
}: {
  principal: Principal;
  publicBaseUrl?: string;
  uploads?: UploadsService;
}): Pick<McpPorts, "requestUpload" | "takeUpload"> => {
  if (
    !(uploads && publicBaseUrl) ||
    (principal.kind !== "user" && principal.kind !== "run")
  ) {
    return {};
  }
  const { origin } = new URL(publicBaseUrl);
  return {
    requestUpload: () =>
      guarded(async () => {
        const slot = await uploads.issue(principal);
        return {
          expiresAt: slot.expiresAt,
          maxBytes: slot.maxBytes,
          uploadId: slot.uploadId,
          url: `${origin}/api/uploads/${slot.token}`,
        };
      }),
    takeUpload: (uploadId) => guarded(() => uploads.take(principal, uploadId)),
  };
};
