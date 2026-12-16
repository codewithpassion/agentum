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
export function redact(answer: EngineResult, secrets: Set<string>) {
  if (!secrets.size) {
    return answer;
  }
  function clean(text: string) {
    let safe = text;
    for (const value of secrets) {
      safe = safe.replaceAll(value, "*");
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
