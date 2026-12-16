// Download blocking for the granted tab (docs/v4/browser-control.md, "Shared
// tab on a machine"). The adapter fails attachment and non-inline responses
// at the Response stage, and refuses input that would activate an
// `a[download]` link. Downloads it cannot see are not guessed at.

interface Header {
  name: string;
  value: string;
}

/** The Fetch.enable pattern the adapter adds so responses pause too. */
export const RESPONSE_PATTERN = {
  requestStage: "Response",
  resourceType: "Document",
  urlPattern: "*",
} as const;

/** True for a `Fetch.requestPaused` at the Response stage. */
export function isResponseStage(params: Record<string, unknown>): boolean {
  return (
    params.responseStatusCode !== undefined ||
    params.responseErrorReason !== undefined
  );
}

function header(params: Record<string, unknown>, name: string): string {
  const headers = Array.isArray(params.responseHeaders)
    ? (params.responseHeaders as Header[])
    : [];
  return (
    headers.find((entry) => entry.name.toLowerCase() === name)?.value ?? ""
  );
}

const INLINE_TYPES = new Set([
  "application/javascript",
  "application/json",
  "application/pdf",
  "application/xhtml+xml",
  "application/xml",
]);
const INLINE_PREFIXES = ["text/", "image/", "audio/", "video/"];
const INLINE_SUFFIXES = ["+xml", "+json"];

/** True when Chrome would show this document type rather than download it. */
export function inlineType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    mime === "" ||
    INLINE_TYPES.has(mime) ||
    INLINE_PREFIXES.some((prefix) => mime.startsWith(prefix)) ||
    INLINE_SUFFIXES.some((suffix) => mime.endsWith(suffix))
  );
}

/** True when a paused response would become a download and must fail with BlockedByClient. */
export function blocksDownload(params: Record<string, unknown>): boolean {
  if (params.responseErrorReason !== undefined) {
    return false;
  }
  const status = Number(params.responseStatusCode);
  if (status >= 300 && status < 400) {
    return false;
  }
  const disposition = header(params, "content-disposition")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (disposition && disposition !== "inline") {
    return true;
  }
  return !inlineType(header(params, "content-type"));
}

/** True when the key event would activate the focused element. */
export function activatingKey(params: Record<string, unknown>): boolean {
  const { key, text, type } = params;
  if (type !== "keyDown" && type !== "rawKeyDown" && type !== "char") {
    return false;
  }
  return key === "Enter" || key === " " || text === "\r" || text === " ";
}

/**
 * Isolated-world source: is the element at (x, y), or the focused element
 * when x is null, inside an `a[download]`? Walks into open shadow roots and
 * same-origin frames, and up across shadow hosts.
 */
export function downloadTargetExpression(x: number | null, y: number): string {
  return `(() => {
  const inside = (element) => {
    for (let node = element; node; ) {
      if (node.nodeType === 1 && node.matches("a[download], area[download]")) return true;
      node = node.parentElement ?? node.getRootNode?.().host ?? null;
    }
    return false;
  };
  let doc = document;
  let x = ${x === null ? "null" : x};
  let y = ${y};
  for (let depth = 0; depth < 16; depth += 1) {
    let element = x === null ? doc.activeElement : doc.elementFromPoint(x, y);
    while (element?.shadowRoot) {
      const inner = x === null ? element.shadowRoot.activeElement : element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    if (!element) return false;
    if (inside(element)) return true;
    if ((element.tagName === "IFRAME" || element.tagName === "FRAME") && element.contentDocument) {
      if (x !== null) {
        const box = element.getBoundingClientRect();
        x -= box.left + element.clientLeft;
        y -= box.top + element.clientTop;
      }
      doc = element.contentDocument;
      continue;
    }
    return false;
  }
  return false;
})()`;
}
