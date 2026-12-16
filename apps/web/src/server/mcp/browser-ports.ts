// The `browser` group of the platform MCP tools: the calling run's own browser,
// over the browser sessions service. A refusal is a typed outcome the agent can
// act on; anything else goes through `guarded` as a tool error.
import type { BrowserPort } from "@repo/mcp/ports";
import type { BrowserSessions } from "@repo/services/browser/session";
import type { Principal } from "@repo/services/workspaces";
import { bytesToBase64 } from "./base64.ts";
import { guarded } from "./guarded.ts";

export const createBrowserPorts = ({
  principal,
  services,
}: {
  principal: Principal;
  services: { browserSessions: BrowserSessions };
}): BrowserPort => ({
  call: (call) =>
    guarded(async () => {
      const { image, outcome } = await services.browserSessions.call(
        principal,
        call
      );
      return {
        outcome,
        ...(image
          ? {
              image: {
                data: bytesToBase64(image.bytes),
                mimeType: image.mimeType,
              },
            }
          : {}),
      };
    }),
});
