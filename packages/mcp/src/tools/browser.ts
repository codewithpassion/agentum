import {
  BROWSER_TOOLS,
  type BrowserError,
  type BrowserToolCall,
  type BrowserToolName,
  type BrowserToolSpec,
  browserInputSchemas,
} from "@repo/protocol/browser";
import type { BrowserPort, BrowserSnapshot, McpPorts } from "../ports";
import { ToolError, type ToolErrorCode, type ToolPayload } from "../result";
import { jsonPayload, portValue } from "./computer";
import { truncateText } from "./computer-support";
import {
  defineTool,
  READ_ONLY,
  type ToolDefinition,
  WRITE_CREATE,
  WRITE_UPDATE,
} from "./define";

const summary = (snapshot: BrowserSnapshot): string =>
  `${snapshot.title || "(untitled)"} - ${snapshot.url}\n${truncateText(snapshot.text.replace(/\s+/g, " ").trim(), 300).text}\n[${snapshot.links.length}${snapshot.linksTruncated ? "+" : ""} links; use browser_snapshot for the full page]`;

/**
 * The inputs the five legacy tools took before browser control. A call that
 * uses only these still runs through the legacy Browser Run path; a call with
 * any new input (a tab, a ref, a snapshot format) goes to the browser service.
 */
const LEGACY_FIELDS: Partial<Record<BrowserToolName, readonly string[]>> = {
  browser_click: ["selector"],
  browser_fill: ["selector", "value"],
  browser_navigate: ["url"],
  browser_screenshot: [],
  browser_snapshot: [],
};

/** `browser_snapshot` with `format: "text"` asks for the legacy text snapshot. */
const isLegacyDefault = (
  tool: BrowserToolName,
  key: string,
  value: unknown
): boolean =>
  tool === "browser_snapshot" && key === "format" && value === "text";

const isLegacyCall = (tool: BrowserToolName, input: object): boolean => {
  const fields = LEGACY_FIELDS[tool];
  if (!fields) {
    return false;
  }
  const given = Object.entries(input)
    .filter(
      ([key, value]) =>
        value !== undefined && !isLegacyDefault(tool, key, value)
    )
    .map(([key]) => key);
  return (
    given.every((key) => fields.includes(key)) &&
    fields.every((key) => given.includes(key))
  );
};

/** What a legacy-shaped call answers, as it did before browser control. */
const runLegacy = async (
  browser: BrowserPort,
  call: BrowserToolCall
): Promise<ToolPayload> => {
  switch (call.tool) {
    case "browser_navigate": {
      const { snapshot } = portValue(
        await browser.navigate({ url: call.input.url })
      );
      return jsonPayload({
        summary: summary(snapshot),
        title: snapshot.title,
        url: snapshot.url,
      });
    }
    case "browser_click": {
      const { snapshot } = portValue(
        await browser.click({ selector: call.input.selector ?? "" })
      );
      return jsonPayload({ summary: summary(snapshot), url: snapshot.url });
    }
    case "browser_fill": {
      const result = portValue(
        await browser.fill({
          selector: call.input.selector ?? "",
          value: call.input.value,
        })
      );
      return jsonPayload({ filled: result.selector, url: result.url });
    }
    case "browser_screenshot": {
      const { image, pageUrl, url } = portValue(await browser.screenshot());
      return {
        ...jsonPayload({
          pageUrl,
          ...(url
            ? { markdown: `![Screenshot of ${pageUrl}](${url})`, url }
            : {}),
        }),
        image,
      };
    }
    default:
      return jsonPayload(portValue(await browser.snapshot()).snapshot);
  }
};

/** The tool error a browser error code becomes. The browser code leads the message. */
const toolErrorCode = (code: BrowserError["code"]): ToolErrorCode => {
  if (code === "denied" || code === "sensitive" || code === "unsupported") {
    return "forbidden";
  }
  if (code === "stale_ref") {
    return "not_found";
  }
  return "conflict";
};

const browserFailure = (error: BrowserError): ToolError => {
  const extra = [
    error.requestId ? `requestId ${error.requestId}` : null,
    error.dialogId ? `dialogId ${error.dialogId}` : null,
    error.origin ? `origin ${error.origin}` : null,
  ].filter((part) => part !== null);
  return new ToolError(
    toolErrorCode(error.code),
    `${error.code}: ${error.message}${extra.length > 0 ? ` (${extra.join(", ")})` : ""}`
  );
};

const annotationsOf = (spec: BrowserToolSpec) => {
  if (spec.readOnly) {
    return READ_ONLY;
  }
  // Filling sets a stated value, so a repeat leaves the field the same.
  return spec.name === "browser_fill" ? WRITE_UPDATE : WRITE_CREATE;
};

/** The MCP browser tools, one per registry entry in `@repo/protocol/browser`. */
export const browserTools = (
  ports: Pick<McpPorts, "browser">
): ToolDefinition[] => {
  const { browser } = ports;
  if (!browser) {
    return [];
  }
  return BROWSER_TOOLS.map((spec) =>
    defineTool({
      annotations: annotationsOf(spec),
      description: spec.description,
      inputSchema: browserInputSchemas[spec.name],
      name: spec.name,
      run: async (input) => {
        // The schema for `spec.name` parsed `input`, so the pair is a call.
        const call = { input, tool: spec.name } as BrowserToolCall;
        if (spec.legacy && isLegacyCall(spec.name, input)) {
          return runLegacy(browser, call);
        }
        const outcome = await browser.call(call);
        if (!outcome.ok) {
          throw browserFailure(outcome);
        }
        return jsonPayload(outcome);
      },
      title: spec.title,
    })
  );
};
