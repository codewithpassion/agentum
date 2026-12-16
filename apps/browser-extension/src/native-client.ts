// The native messaging client: handshake, session envelope, chunking,
// heartbeat and reconnect (wire contract section 3). It reaches Chrome only
// through ClientDeps, so the tests drive it with a fake port.
import type { NativePort } from "./chrome-api.ts";
import { encodeBody, Reassembler } from "./wire/chunks.ts";
import { ProtocolError } from "./wire/errors.ts";
import { randomHex } from "./wire/hex.ts";
import { pairingMac } from "./wire/hmac.ts";
import {
  type DaemonBody,
  daemonBodySchema,
  type ExtensionBody,
  handshakeReplySchema,
  PROTOCOL_VERSION,
} from "./wire/messages.ts";
import { SessionChannel } from "./wire/session.ts";

export const HOST_NAME = "io.agentum.browser";
export const HEARTBEAT_MS = 5000;
const BACKOFF_FIRST_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

export type ClientState =
  | "connecting"
  | "needs_pairing"
  | "pairing"
  | "ready"
  | "offline";

export interface ClientStatus {
  /** Why the last connection ended or was refused, in plain words. */
  detail?: string;
  state: ClientState;
}

export interface Identity {
  /** 64 hex characters: the pairing key, once paired. */
  key?: string;
  /** 32 hex characters, random per Chrome profile. */
  profile: string;
}

export interface ClientDeps {
  connect: () => NativePort;
  forgetKey: () => Promise<void>;
  heartbeatMs?: number;
  identity: () => Promise<Identity>;
  lastError: () => string | undefined;
  onBody: (body: DaemonBody) => void;
  onStatus: (status: ClientStatus) => void;
  saveKey: (key: string) => Promise<void>;
}

type Phase =
  | { kind: "idle" }
  | { kind: "hello"; identity: Identity }
  | { identity: Identity; kind: "awaiting_code"; nonce: string }
  | { identity: Identity; kind: "authenticating"; pairingKey?: string }
  | { channel: SessionChannel; kind: "ready"; reassembler: Reassembler };

const REFUSALS: Record<string, string> = {
  auth: "The agentum daemon did not accept this browser's key. Pair again.",
  pair: "The pairing code was not accepted. Run agentum browser-pair for a new one.",
  uid: "The agentum daemon runs as another user than Chrome.",
  version: "The agentum daemon speaks another protocol version.",
};

export class NativeClient {
  private readonly deps: ClientDeps;
  private port?: NativePort;
  private phase: Phase = { kind: "idle" };
  private heartbeat?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private backoff = BACKOFF_FIRST_MS;
  private pendingCode?: string;
  private detail?: string;
  private stopped = false;
  status: ClientStatus = { state: "offline" };

  constructor(deps: ClientDeps) {
    this.deps = deps;
  }

  /** Read through a method: an await can change it, which narrowing cannot see. */
  private isStopped(): boolean {
    return this.stopped;
  }

  /** Connects unless a connection is up or being made. */
  start(): void {
    this.stopped = false;
    if (this.port) {
      return;
    }
    clearTimeout(this.retry);
    this.retry = undefined;
    this.open().catch((error: unknown) => this.drop(String(error)));
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.drop();
  }

  /** Takes the code from `agentum browser-pair` and pairs at the next challenge. */
  pair(code: string): void {
    this.pendingCode = code.trim().toUpperCase();
    if (this.phase.kind === "awaiting_code") {
      this.sendPair(this.phase.identity, this.phase.nonce).catch(
        (error: unknown) => this.drop(String(error))
      );
      return;
    }
    this.start();
  }

  /** Sends one body in the session; false when no session is up. */
  send(body: ExtensionBody): boolean {
    if (this.phase.kind !== "ready" || !this.port) {
      return false;
    }
    const { channel } = this.phase;
    for (const part of encodeBody(body, () => crypto.randomUUID())) {
      this.port.postMessage(channel.seal(part));
    }
    return true;
  }

  private setStatus(state: ClientState) {
    this.status = this.detail ? { detail: this.detail, state } : { state };
    this.deps.onStatus(this.status);
  }

  private async open() {
    this.setStatus("connecting");
    const identity = await this.deps.identity();
    if (this.isStopped() || this.port) {
      return;
    }
    const port = this.deps.connect();
    this.port = port;
    this.phase = { identity, kind: "hello" };
    // One message at a time, in arrival order: handshake steps await.
    let queue = Promise.resolve();
    port.onMessage.addListener((message) => {
      queue = queue.then(() => this.handleMessage(port, message));
    });
    port.onDisconnect.addListener(() => {
      if (this.port !== port) {
        return;
      }
      const reason = this.deps.lastError();
      this.drop(
        reason ? `The agentum native host is unavailable: ${reason}` : undefined
      );
    });
    port.postMessage({
      profile: identity.profile,
      type: "hello",
      version: PROTOCOL_VERSION,
    });
  }

  private async handleMessage(port: NativePort, message: unknown) {
    if (this.port !== port) {
      return;
    }
    try {
      await this.receive(message);
    } catch (error) {
      this.drop(
        error instanceof ProtocolError
          ? `The connection broke the protocol: ${error.message}.`
          : String(error)
      );
    }
  }

  private async receive(message: unknown) {
    const { phase } = this;
    if (phase.kind === "ready") {
      this.receiveSession(phase, message);
      return;
    }
    const parsed = handshakeReplySchema.safeParse(message);
    if (!parsed.success) {
      throw new ProtocolError("unexpected handshake message");
    }
    const reply = parsed.data;
    if (reply.type === "refused") {
      await this.refused(reply.reason);
      return;
    }
    if (reply.type === "challenge" && phase.kind === "hello") {
      await this.challenged(phase.identity, reply.nonce, reply.paired);
      return;
    }
    if (reply.type === "ready" && phase.kind === "authenticating") {
      await this.ready(reply.session, phase.pairingKey);
      return;
    }
    throw new ProtocolError(`${reply.type} out of turn`);
  }

  private receiveSession(
    phase: Extract<Phase, { kind: "ready" }>,
    message: unknown
  ) {
    const body = phase.reassembler.push(phase.channel.open(message));
    if (body === undefined) {
      return;
    }
    const parsed = daemonBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new ProtocolError("unknown body");
    }
    this.deps.onBody(parsed.data);
  }

  private async refused(reason: string) {
    if (reason === "auth") {
      await this.deps.forgetKey();
    }
    this.detail =
      REFUSALS[reason] ?? "The agentum daemon refused the connection.";
    this.drop(this.detail);
  }

  private async challenged(identity: Identity, nonce: string, paired: boolean) {
    if (paired && identity.key) {
      this.phase = { identity, kind: "authenticating" };
      this.port?.postMessage({
        mac: await pairingMac(identity.key, nonce, identity.profile),
        type: "auth",
      });
      return;
    }
    this.phase = { identity, kind: "awaiting_code", nonce };
    if (this.pendingCode) {
      await this.sendPair(identity, nonce);
      return;
    }
    this.detail = undefined;
    this.setStatus("needs_pairing");
  }

  private async ready(session: string, pairingKey: string | undefined) {
    // The session is live before the key is saved, so frames that follow
    // `ready` at once are read as session frames.
    this.phase = {
      channel: new SessionChannel(session),
      kind: "ready",
      reassembler: new Reassembler(),
    };
    if (pairingKey) {
      await this.deps.saveKey(pairingKey);
    }
    this.backoff = BACKOFF_FIRST_MS;
    this.detail = undefined;
    this.heartbeat = setInterval(
      () => this.send({ type: "heartbeat" }),
      this.deps.heartbeatMs ?? HEARTBEAT_MS
    );
    this.setStatus("ready");
  }

  private async sendPair(identity: Identity, nonce: string) {
    const code = this.pendingCode;
    if (!code) {
      return;
    }
    this.pendingCode = undefined;
    const key = randomHex(64);
    this.phase = { identity, kind: "authenticating", pairingKey: key };
    this.setStatus("pairing");
    this.port?.postMessage({
      code,
      key,
      mac: await pairingMac(key, nonce, identity.profile),
      type: "pair",
    });
  }

  /** Ends the connection and schedules the next attempt. */
  private drop(detail?: string) {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    const { port } = this;
    this.port = undefined;
    this.phase = { kind: "idle" };
    if (detail) {
      this.detail = detail;
    }
    port?.disconnect();
    this.setStatus("offline");
    if (this.isStopped() || this.retry) {
      return;
    }
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.start();
    }, wait);
  }
}
