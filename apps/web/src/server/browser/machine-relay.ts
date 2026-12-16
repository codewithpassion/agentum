import {
  type BrowserEndRequest,
  ClientOpRequestSchema,
  isBrowserOp,
} from "@repo/protocol/computer";
import type { ComputerOutcome } from "@repo/services/machines/types";
import type { RelayStorage } from "../relay-core.ts";

interface Hold {
  expiresAt: number;
  userId: string;
}
interface PendingEnd {
  frame: BrowserEndRequest;
  next: string | null;
}
const head = "browser-end-head";
const leaseKey = (id: string) => `browser-lease:${id}`;
const denied: ComputerOutcome = {
  code: null,
  message: "Browser unavailable or held by another user.",
  ok: false,
  reason: "forbidden",
};

// Serialize the persistent queue and display ownership across awaits. A tombstone
// is linked before acknowledging the RPC, and unlinked only after Rust confirms.
export function browserRelay({
  storage,
  now,
  dispatch,
  ready,
  load,
  clear,
  background,
}: {
  storage: RelayStorage;
  now: () => number;
  ready: () => boolean;
  load: () => Promise<void>;
  dispatch: (message: Record<string, unknown>) => Promise<ComputerOutcome>;
  clear: Record<string, unknown>;
  background: (work: Promise<unknown>) => void;
}) {
  let tail = Promise.resolve();
  function serial<T>(work: () => Promise<T>) {
    const result = tail.then(load).then(work);
    tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  async function flush() {
    let key = await storage.get<string>(head);
    while (key) {
      if (!ready()) {
        return false;
      }
      // biome-ignore lint/performance/noAwaitInLoops: the next tombstone is linked from this one
      const item: PendingEnd | undefined = await storage.get<PendingEnd>(key);
      if (!item) {
        return false;
      }
      const result = await dispatch({
        ...item.frame,
        deadline_ms: now() + 30_000,
      });
      // Rust refuses an end it can never accept as `bad_request`. Retrying it
      // would block every later open on this machine, so drop it. Any other
      // failure keeps it queued.
      if (
        !(
          result.ok ||
          (result.reason === "client_error" && result.code === "bad_request")
        )
      ) {
        return false;
      }
      if (item.next) {
        await storage.put(head, item.next);
      } else {
        await storage.delete(head);
      }
      await storage.delete(key);
      key = item.next ?? undefined;
    }
    return true;
  }
  const replay = () => background(serial(flush));
  const held = async (profile: string, userId: string) => {
    await load();
    const lease = await storage.get<Hold>(leaseKey(profile));
    return ready() && lease?.userId === userId && lease.expiresAt > now();
  };
  // Who holds the display, read from storage so it answers with the machine
  // offline. A lease being released or past its expiry has no holder.
  const holder = async (profile: string) => {
    const lease = await storage.get<Hold>(leaseKey(profile));
    return lease?.userId && lease.expiresAt > now() ? lease.userId : null;
  };
  async function release(profile: string) {
    const key = leaseKey(profile);
    if (!(await storage.get(key))) {
      return true;
    }
    await storage.put(key, { expiresAt: 0, userId: "" });
    if (!ready()) {
      return false;
    }
    const result = await dispatch({ ...clear, browser_profile: profile });
    if (!result.ok && result.code !== "desktop_unavailable") {
      return false;
    }
    await storage.delete(key);
    return true;
  }
  const lease = (profile: string, userId: string | null, expiresAt: number) =>
    serial(async () => {
      if (!userId) {
        return release(profile);
      }
      const current = await storage.get<Hold>(leaseKey(profile));
      if (!ready() || expiresAt <= now()) {
        return false;
      }
      if (current && current.expiresAt > now()) {
        return current.userId === userId;
      }
      if (current && !(await release(profile))) {
        return false;
      }
      await storage.put(leaseKey(profile), { expiresAt, userId });
      return true;
    });
  async function enqueue(frame: BrowserEndRequest) {
    const profile = frame.profile_id;
    const key = `browser-end:${crypto.randomUUID()}`;
    await storage.put(key, {
      frame,
      next: (await storage.get<string>(head)) ?? null,
    });
    await storage.put(head, key);
    await storage.delete(leaseKey(profile));
    replay();
  }
  const request = (raw: unknown): Promise<ComputerOutcome> =>
    serial(async () => {
      const parsed = ClientOpRequestSchema.safeParse(raw);
      if (
        !(
          parsed.success &&
          isBrowserOp(parsed.data.op) &&
          "profile_id" in parsed.data
        )
      ) {
        return denied;
      }
      const frame = parsed.data;
      const profile = frame.profile_id;
      if (frame.op === "browser_end") {
        await enqueue(frame);
        return { ok: true, resultJson: "{}" };
      }
      if (!(ready() && (await flush()))) {
        return denied;
      }
      const current = await storage.get<Hold>(leaseKey(profile));
      if (current && (current.expiresAt > now() || !(await release(profile)))) {
        return denied;
      }
      if (frame.deadline_ms <= now() || !ready()) {
        return denied;
      }
      return dispatch({ ...frame, timeout_ms: frame.deadline_ms - now() });
    });
  const display = (
    profile: string,
    userId: string,
    message: Record<string, unknown>
  ) =>
    serial(async () => {
      if (
        !(
          (await held(profile, userId)) &&
          [
            "desktop_screenshot",
            "desktop_input",
            "desktop_clipboard_set",
            "desktop_clipboard_get",
          ].includes(String(message.op))
        )
      ) {
        return denied;
      }
      return dispatch({ ...message, browser_profile: profile });
    });
  return { display, held, holder, lease, replay, request };
}
