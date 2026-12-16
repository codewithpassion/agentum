// The logic of one machine's relay, kept free of `cloudflare:workers` so bun
// can test it with fake sockets and storage. `relay.ts` wraps it in the
// Durable Object. The relay is transport only: runs live in D1, and the one
// thing the relay owns is the socket and the proof that it is still alive.
import {
  CLOSE_CODES,
  type DoctorProblem,
  daemonFrameSchema,
  FEATURE_LIBRARY_LIVE,
  FEATURE_PARALLEL_RUNS,
  FEATURE_STEER,
  LEASE_SECONDS,
  type RelayFrame,
} from "@repo/protocol/machine";
import type {
  MachinePrincipal,
  MachinesService,
} from "@repo/services/machines";

/** The headers the Worker stamps on the upgrade it hands the relay. */
export const RELAY_HEADER_MACHINE_ID = "x-hm-machine-id";
export const RELAY_HEADER_WORKSPACE_ID = "x-hm-workspace-id";
/** Which role's socket this is: `daemon`, `computer` or `viewer`. Only the Worker sets it. */
export const RELAY_HEADER_ROLE = "x-hm-role";
/** The signed-in person behind a `viewer` socket. Only the Worker sets it. */
export const RELAY_HEADER_VIEWER_USER = "x-hm-viewer-user";
/** The run whose display a `viewer` socket watches, checked by the Worker. Absent for the base desktop. */
export const RELAY_HEADER_VIEWER_PROFILE = "x-hm-viewer-profile";
export const RELAY_HEADER_VIEWER_RUN = "x-hm-viewer-run";
export const RELAY_ROLES = ["daemon", "computer", "viewer"] as const;
export type RelayRole = (typeof RELAY_ROLES)[number];

/** A machine that sends nothing for this long is offline. Same span as a run lease. */
export const PRESENCE_TIMEOUT_MS = LEASE_SECONDS * 1000;

/**
 * Pings arrive every 20 seconds, and `last_seen_at` only has to be good enough
 * to read on a page, so a ping writes it at most this often. The `status`
 * column is what says whether a machine is there.
 */
export const LAST_SEEN_WRITE_MS = 120_000;

/**
 * How long a steer waits for the daemon's `steer_result`. A daemon that does
 * not answer in time did not take it, and the message is queued instead.
 */
export const STEER_TIMEOUT_MS = 2000;

/** The machine named by the Worker's headers. Both roles of one machine share it. */
export const IDENTITY_KEY = "identity";
const LAST_PING_KEY = "lastPingAt";
const LAST_WRITE_KEY = "lastSeenWrittenAt";

export interface RelaySocket {
  close: (code?: number, reason?: string) => void;
  deserializeAttachment: () => unknown;
  send: (data: string | ArrayBuffer) => void;
  serializeAttachment: (value: unknown) => void;
}

/** A run the relay offers to its daemon. */
interface OfferedRun {
  agentId: string;
  liveRunLimit?: number;
  runId: string;
  subagent?: boolean;
}

/** What the socket keeps about its daemon. It survives hibernation. */
interface SocketAttachment {
  features: string[];
}

const isSocketAttachment = (value: unknown): value is SocketAttachment =>
  typeof value === "object" &&
  value !== null &&
  "features" in value &&
  Array.isArray(value.features) &&
  value.features.every((feature) => typeof feature === "string");

/** The part of `DurableObjectStorage` the relay uses. */
export interface RelayStorage {
  delete: (key: string) => Promise<unknown>;
  deleteAlarm: () => Promise<void>;
  get: <T>(key: string) => Promise<T | undefined>;
  getAlarm: () => Promise<number | null>;
  put: <T>(key: string, value: T) => Promise<void>;
  setAlarm: (at: number) => Promise<void>;
}

export interface RelayCoreDeps {
  machines: Pick<
    MachinesService,
    "markOffline" | "markOnline" | "pendingOffers"
  >;
  /** A fresh id for a steer. Defaults to a random UUID. */
  newId?: () => string;
  /** Epoch milliseconds. */
  now: () => number;
  sockets: () => RelaySocket[];
  /** How long a steer waits for its answer. Defaults to `STEER_TIMEOUT_MS`. */
  steerTimeoutMs?: number;
  storage: RelayStorage;
}

/** A steer sent to the daemon's sockets and not answered yet. */
interface PendingSteer {
  finish: (taken: boolean) => void;
  /** Sockets that have not answered. */
  waiting: number;
}

const logFailure = (what: string, error: unknown) => {
  console.error(`MachineRelay: ${what} failed`, error);
};

export const createRelayCore = ({
  machines,
  newId = () => crypto.randomUUID(),
  now,
  sockets,
  steerTimeoutMs = STEER_TIMEOUT_MS,
  storage,
}: RelayCoreDeps) => {
  // In memory: a steer's caller holds the Durable Object awake until it is answered.
  const steers = new Map<string, PendingSteer>();

  const identity = async (): Promise<MachinePrincipal | null> => {
    const stored = await storage.get<{
      machineId: string;
      workspaceId: string;
    }>(IDENTITY_KEY);
    return stored ? { kind: "machine", ...stored } : null;
  };

  /** Whether the daemon behind the socket named `feature` in its hello. */
  const takes = (socket: RelaySocket, feature: string): boolean => {
    const attachment = socket.deserializeAttachment();
    return (
      isSocketAttachment(attachment) && attachment.features.includes(feature)
    );
  };

  const send = (socket: RelaySocket, frame: RelayFrame) => {
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // Closed mid-send. The close handler marks the machine offline.
    }
  };

  const closeQuietly = (socket: RelaySocket, code: number, reason: string) => {
    try {
      socket.close(code, reason);
    } catch {
      // Already closing. There is nothing left to tell it.
    }
  };

  const reject = (socket: RelaySocket) => {
    closeQuietly(
      socket,
      CLOSE_CODES.credentialRejected,
      "Credential rejected."
    );
  };

  /**
   * Records that the machine was heard from, keeps an alarm armed one presence
   * window out, and answers whether `last_seen_at` is due a write. The alarm is
   * armed only when none is pending: pushing it out on every ping would stop it
   * from ever firing while pings keep coming, and its handler re-arms itself
   * from the stored last ping.
   */
  const heard = async (at: number, force: boolean): Promise<boolean> => {
    await storage.put(LAST_PING_KEY, at);
    if ((await storage.getAlarm()) === null) {
      await storage.setAlarm(at + PRESENCE_TIMEOUT_MS);
    }
    const lastWrite = (await storage.get<number>(LAST_WRITE_KEY)) ?? 0;
    if (!force && at - lastWrite < LAST_SEEN_WRITE_MS) {
      return false;
    }
    await storage.put(LAST_WRITE_KEY, at);
    return true;
  };

  /**
   * A D1 failure must never cost the machine its socket: the socket is the
   * live thing, and the row is a projection of it. A failed write is logged,
   * and the next ping writes again.
   */
  const markOnline = async (
    who: MachinePrincipal,
    seen: {
      capabilities?: Record<string, unknown>;
      daemonVersion?: string;
      doctor?: DoctorProblem[];
    } = {}
  ): Promise<"failed" | "ok" | "revoked"> => {
    try {
      return await machines.markOnline(who, seen);
    } catch (error) {
      logFailure("marking the machine online", error);
      await storage.delete(LAST_WRITE_KEY);
      return "failed";
    }
  };

  const markOffline = async (
    who: MachinePrincipal,
    reason: "disconnected" | "silent"
  ) => {
    try {
      await machines.markOffline(who, reason);
    } catch (error) {
      logFailure("marking the machine offline", error);
    }
    // The next ping must write `online` again, whatever the throttle says.
    await storage.delete(LAST_WRITE_KEY);
  };

  /**
   * An offer as this socket's daemon reads it: the agent's live run limit
   * only for a daemon that named `parallel-runs`, so an older one keeps its
   * one run per agent.
   */
  const offerFor = (
    socket: RelaySocket,
    { liveRunLimit, ...run }: OfferedRun
  ): RelayFrame => ({
    ...run,
    ...(liveRunLimit !== undefined && takes(socket, FEATURE_PARALLEL_RUNS)
      ? { liveRunLimit }
      : {}),
    type: "offer",
  });

  /** Every queued or offered run of the machine's agents, oldest first. */
  const offerPending = async (socket: RelaySocket, who: MachinePrincipal) => {
    try {
      for (const run of await machines.pendingOffers(who)) {
        send(socket, offerFor(socket, run));
      }
    } catch (error) {
      logFailure("offering queued runs", error);
    }
  };

  /**
   * A new connection from the machine named by the Worker's headers. The old
   * socket is told it was replaced (1012), not that its credential is gone
   * (4401), so a restarted daemon that connects before its old socket's close
   * arrives does not stop itself. Call this before accepting the new socket.
   */
  const connect = async (who: {
    machineId: string;
    workspaceId: string;
  }): Promise<void> => {
    await storage.put(IDENTITY_KEY, who);
    for (const old of sockets()) {
      closeQuietly(
        old,
        CLOSE_CODES.replaced,
        "Replaced by a newer connection."
      );
    }
    const at = now();
    await storage.put(LAST_PING_KEY, at);
    await storage.setAlarm(at + PRESENCE_TIMEOUT_MS);
  };

  const parse = (raw: string) => {
    try {
      const frame = daemonFrameSchema.safeParse(JSON.parse(raw));
      return frame.success ? frame.data : null;
    } catch {
      return null;
    }
  };

  const message = async (
    socket: RelaySocket,
    raw: ArrayBuffer | string
  ): Promise<void> => {
    if (typeof raw !== "string") {
      return;
    }
    const who = await identity();
    const frame = parse(raw);
    // A daemon that speaks nonsense is not worth dropping the socket over: its
    // next ping decides whether it is still there.
    if (!(who && frame)) {
      return;
    }
    const at = now();
    if (frame.type === "hello") {
      socket.serializeAttachment({ features: frame.features ?? [] });
      await heard(at, true);
      const status = await markOnline(who, {
        capabilities: {
          ...frame.capabilities,
          daemonVersion: frame.daemonVersion,
          features: frame.features ?? [],
        },
        daemonVersion: frame.daemonVersion,
        doctor: frame.doctor,
      });
      if (status === "revoked") {
        reject(socket);
        return;
      }
      send(socket, {
        machineId: who.machineId,
        serverTime: new Date(at).toISOString(),
        type: "hello_ack",
      });
      await offerPending(socket, who);
      return;
    }
    if (frame.type === "steer_result") {
      answerSteer(frame.id, frame.taken);
    }
    if ((await heard(at, false)) && (await markOnline(who)) === "revoked") {
      reject(socket);
    }
  };

  /**
   * A kill -9 sends no close frame, so silence is the only signal. The alarm
   * fires one presence window after the last ping and re-arms itself while the
   * machine is still talking.
   */
  const alarm = async (): Promise<void> => {
    const who = await identity();
    if (!who) {
      return;
    }
    const lastPing = (await storage.get<number>(LAST_PING_KEY)) ?? 0;
    const deadline = lastPing + PRESENCE_TIMEOUT_MS;
    if (now() < deadline) {
      await storage.setAlarm(deadline);
      return;
    }
    await markOffline(who, "silent");
  };

  /** The socket closed. The machine is offline only if that was the last one. */
  const closed = async (socket: RelaySocket): Promise<void> => {
    // A replacement connects before the old socket's close is delivered, so
    // the question is "was that the last one?", not "did one close?".
    if (sockets().some((other) => other !== socket)) {
      return;
    }
    const who = await identity();
    if (!who) {
      return;
    }
    await markOffline(who, "disconnected");
    await storage.deleteAlarm();
  };

  /** Offers one run to the open sockets. Idempotent: the claim is a conditional write. */
  const offer = (run: OfferedRun): void => {
    for (const socket of sockets()) {
      send(socket, offerFor(socket, run));
    }
  };

  /** Tells the open sockets whose daemon named `library-live` that these paths changed. */
  const announce = (paths: string[]): void => {
    for (const socket of sockets()) {
      if (takes(socket, FEATURE_LIBRARY_LIVE)) {
        send(socket, { paths, type: "library_changed" });
      }
    }
  };

  /** One socket's answer to a steer. The first `taken` wins; it is refused once every socket said no. */
  const answerSteer = (id: string, taken: boolean): void => {
    const pending = steers.get(id);
    if (!pending) {
      return;
    }
    pending.waiting -= 1;
    if (taken || pending.waiting <= 0) {
      pending.finish(taken);
    }
  };

  /**
   * Hands a message to the run working on the daemon, and resolves to whether
   * the daemon took it. Only a daemon that named `steer` gets the frame. No
   * such socket, every socket saying no, or no answer within the timeout
   * resolves false, and the caller queues the message.
   */
  const steer = (steered: {
    operationId: string;
    runId: string;
    text: string;
  }): Promise<boolean> => {
    const targets = sockets().filter((socket) => takes(socket, FEATURE_STEER));
    if (targets.length === 0) {
      return Promise.resolve(false);
    }
    const id = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(false), steerTimeoutMs);
      const finish = (taken: boolean) => {
        if (steers.delete(id)) {
          clearTimeout(timer);
          resolve(taken);
        }
      };
      steers.set(id, { finish, waiting: targets.length });
      for (const socket of targets) {
        send(socket, { ...steered, id, type: "steer" });
      }
    });
  };

  const cancel = (runId: string): void => {
    for (const socket of sockets()) {
      send(socket, { runId, type: "cancel" });
    }
  };

  /** The credential behind the open sockets is gone. */
  const revoke = (): void => {
    for (const socket of sockets()) {
      reject(socket);
    }
  };

  return {
    alarm,
    announce,
    cancel,
    closed,
    connect,
    message,
    offer,
    revoke,
    steer,
  };
};

export type RelayCore = ReturnType<typeof createRelayCore>;
