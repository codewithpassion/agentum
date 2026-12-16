import type { BrowserToolResult } from "@repo/protocol/browser";
import type { EngineDeps } from "./api.ts";
import { fail, type Json, originOf, scrub, size } from "./common.ts";

type ConsoleRow = BrowserToolResult<"browser_console">["entries"][number];
type NetworkRow = BrowserToolResult<"browser_network">["entries"][number];

class Feed<Row extends ConsoleRow | NetworkRow> {
  rows: { index: number; row: Row }[] = [];
  private sequence = 0;
  private readonly cursors = new Map<string, number>();
  private bytes = 0;
  clearCursors() {
    this.cursors.clear();
  }
  push(row: Row) {
    this.sequence += 1;
    this.rows.push({ index: this.sequence, row });
    this.bytes += size(row) + 1;
    this.trim();
  }
  update(row: Row, change: Partial<Row>) {
    this.bytes -= size(row);
    Object.assign(row, change);
    this.bytes += size(row);
    this.trim();
  }
  private trim() {
    while (this.rows.length > 200 || this.bytes > 65_535) {
      const first = this.rows.shift();
      if (!first) {
        break;
      }
      this.bytes -= size(first.row) + 1;
    }
  }
  read(
    cursor: string | undefined,
    limit: number,
    filter: (row: Row) => boolean,
    id: () => string
  ) {
    const position = cursor ? this.cursors.get(cursor) : 0;
    if (position === undefined) {
      fail("stale_ref");
    }
    const entries: Row[] = [];
    let last = position;
    for (const { index, row } of this.rows) {
      if (index <= position) {
        continue;
      }
      if (filter(row)) {
        if (entries.length >= limit || size([...entries, row]) > 16_000) {
          break;
        }
        entries.push({ ...row });
      }
      last = index;
    }
    const nextCursor = id();
    this.cursors.set(nextCursor, last);
    if (this.cursors.size > 200) {
      this.cursors.delete(this.cursors.keys().next().value ?? "");
    }
    return {
      entries,
      gap: position + 1 < (this.rows.at(0)?.index ?? this.sequence + 1),
      nextCursor,
      ok: true as const,
    };
  }
}

function category(text: string): NetworkRow["failure"] {
  if (text.includes("BLOCKED")) {
    return "blocked";
  }
  if (text.includes("NAME_NOT")) {
    return "dns";
  }
  if (text.includes("CONNECTION")) {
    return "connection";
  }
  if (text.includes("CERT") || text.includes("SSL")) {
    return "tls";
  }
  return text.includes("ABORTED") ? "aborted" : "other";
}
export class Feeds {
  console = new Feed<ConsoleRow>();
  network = new Feed<NetworkRow>();
  private lastActivity = 0;
  private readonly loaders = new WeakMap<NetworkRow, string>();
  idle(now: number, loader: string) {
    return (
      now - this.lastActivity >= 500 &&
      ![...this.requests.values()].some(
        (row) => this.loaders.get(row) === loader
      )
    );
  }
  private readonly requests = new Map<string, NetworkRow>();
  record(method: string, p: Json, deps: EngineDeps) {
    const time = new Date(deps.clock.now()).toISOString();
    if (method === "Runtime.consoleAPICalled") {
      const text = (p.args as Json[])
        .map((a) => String(a.value ?? a.description ?? a.type))
        .join(" ");
      const level =
        p.type === "debug" || p.type === "warning" || p.type === "error"
          ? p.type
          : "info";
      this.console.push({ level, text: scrub(text), time });
      return;
    }
    if (
      method === "Network.requestWillBeSent" ||
      method === "Network.loadingFinished" ||
      method === "Network.loadingFailed"
    ) {
      this.lastActivity = deps.clock.now();
    }
    this.networkEvent(method, p, deps, time);
  }
  private networkEvent(
    method: string,
    p: Json,
    deps: EngineDeps,
    time: string
  ) {
    const key = String(p.requestId);
    const row = this.requests.get(key);
    const durationMs = row
      ? Math.max(0, deps.clock.now() - Date.parse(row.time))
      : null;
    if (method === "Network.requestWillBeSent") {
      if (
        row &&
        p.redirectResponse &&
        this.network.rows.some((entry) => entry.row === row)
      ) {
        this.network.update(row, {
          durationMs,
          status: Number((p.redirectResponse as Json).status),
        });
      }
      const request = p.request as Json;
      const next: NetworkRow = {
        durationMs: null,
        failure: null,
        method: String(request.method).slice(0, 32),
        origin: originOf(String(request.url)),
        requestId: deps.id(),
        resourceType: String(p.type),
        status: null,
        time,
      };
      this.loaders.set(next, String(p.loaderId));
      this.network.push(next);
      this.requests.set(key, next);
      if (this.requests.size > 200) {
        this.requests.delete(this.requests.keys().next().value ?? "");
      }
    } else if (row) {
      const complete = [
        "Network.loadingFinished",
        "Network.loadingFailed",
      ].includes(method);
      if (complete) {
        this.requests.delete(key);
      }
      if (!this.network.rows.some((entry) => entry.row === row)) {
        return;
      }
      if (method === "Network.responseReceived") {
        this.network.update(row, {
          status: Number((p.response as Json).status),
        });
      }
      if (complete) {
        this.network.update(row, {
          durationMs,
          failure: p.errorText ? category(String(p.errorText)) : null,
        });
      }
    }
  }
}
