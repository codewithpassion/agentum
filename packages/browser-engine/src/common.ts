import type { BrowserError, BrowserErrorCode } from "@repo/protocol/browser";
import type { EngineScope } from "./commands.ts";
export type Json = Record<string, unknown>;
export const size = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;
export function truncate(text: string, limit: number) {
  const bytes = new Uint8Array(limit);
  const { read } = new TextEncoder().encodeInto(text, bytes);
  return text.slice(0, read);
}
const trailingDots = /\.+$/;
export function originOf(raw: string) {
  if (!URL.canParse(raw)) {
    return null;
  }
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol)
  ) {
    return null;
  }
  const host = url.hostname.replace(trailingDots, "");
  if (!host) {
    return null;
  }
  url.hostname = host;
  return url.origin;
}
export function scopeKey(s: EngineScope) {
  return JSON.stringify([
    s.backend,
    s.conversationId,
    s.runId,
    s.generation,
    s.grantEpoch,
  ]);
}
const messages: Record<BrowserErrorCode, string> = {
  approval_required: "This destination requires approval.",
  busy: "The browser is busy.",
  denied: "The browser refused this operation.",
  dialog_pending: "Decide the pending dialog first.",
  dismissed_dialog: "The browser dismissed a dialog while idle.",
  offline: "The browser is offline.",
  outcome_unknown:
    "The operation may have completed. Check the page before retrying.",
  sensitive: "Page content is sensitive.",
  session_lost: "Browser control was lost.",
  stale_ref: "The target changed or is unavailable. Take a new snapshot.",
  timeout: "The browser operation timed out.",
  too_large: "The result exceeds the browser limit.",
  unsupported: "This operation is unsupported.",
};
export function failure(
  code: BrowserErrorCode,
  details: Partial<Pick<BrowserError, "message" | "dialogId" | "origin">> = {}
): BrowserError {
  return { code, message: messages[code], ok: false, ...details };
}
export class Fault extends Error {
  readonly outcome: BrowserError;
  constructor(outcome: BrowserError) {
    super(outcome.message);
    this.outcome = outcome;
  }
}
export function fail(code: BrowserErrorCode): never {
  throw new Fault(failure(code));
}
const credentials =
  /\b(?:bearer|password|token|cookie|authorization|secret)\b\s*[:= ]+.*|https?:\/\/\S+/gi;
export const scrub = (message: string) =>
  truncate(message.replace(credentials, "[redacted]"), 512);
