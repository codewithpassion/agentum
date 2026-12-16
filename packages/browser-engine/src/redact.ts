import type { EngineResult } from "./commands.ts";

// Scrub page data, including arbitrary keys returned by evaluate. Protocol
// discriminants, opaque handles and fixed status codes are not page data.
const fields = new Set([
  "name",
  "title",
  "text",
  "url",
  "href",
  "summary",
  "message",
  "origin",
  "method",
  "role",
]);
// Text caps (console 512 bytes, AX names 256, titles, text snapshots) cut
// a value that straddles the cap, leaving its first characters at the end.
const MIN_TAIL = 4;
function cutTail(text: string, value: string) {
  const head = value.slice(0, MIN_TAIL);
  let at = text.indexOf(head, Math.max(0, text.length - value.length + 1));
  while (at >= 0) {
    if (value.startsWith(text.slice(at))) {
      return `${text.slice(0, at)}*`;
    }
    at = text.indexOf(head, at + 1);
  }
  return text;
}
export function redact(answer: EngineResult, secrets: Set<string>) {
  if (!secrets.size) {
    return answer;
  }
  function clean(text: string) {
    let safe = text;
    for (const value of secrets) {
      safe = cutTail(safe.replaceAll(value, "*"), value);
    }
    return safe;
  }
  function visit(value: unknown, free = false): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => visit(item, free));
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          free ? clean(key) : key,
          visit(item, free || key === "value" || fields.has(key)),
        ])
      );
    }
    return free && typeof value === "string" ? clean(value) : value;
  }
  return {
    ...answer,
    outcome: visit(answer.outcome) as EngineResult["outcome"],
  };
}
