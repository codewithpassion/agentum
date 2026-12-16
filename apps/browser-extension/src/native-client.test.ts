import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { ChromeEvent, NativePort } from "./chrome-api.ts";
import {
  type ClientDeps,
  type ClientStatus,
  type Identity,
  NativeClient,
} from "./native-client.ts";
import { CHUNK_THRESHOLD, encodeBody } from "./wire/chunks.ts";
import type { DaemonBody } from "./wire/messages.ts";

const PROFILE = "0123456789abcdef0123456789abcdef";
const NONCE = "c".repeat(64);
const SESSION = "d".repeat(64);
const KEY_HEX = /^[0-9a-f]{64}$/;

function event<L extends (...args: never[]) => unknown>() {
  const listeners = new Set<L>();
  const api: ChromeEvent<L> = {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
  };
  return { api, listeners };
}

/** A port whose other end the test plays as the daemon. */
class FakePort {
  readonly sent: Record<string, unknown>[] = [];
  disconnected = false;
  private readonly message = event<(message: unknown) => void>();
  private readonly gone = event<() => void>();
  readonly port: NativePort = {
    disconnect: () => {
      this.disconnected = true;
    },
    onDisconnect: this.gone.api,
    onMessage: this.message.api,
    postMessage: (message) =>
      this.sent.push(message as Record<string, unknown>),
  };
  deliver(message: unknown) {
    for (const listener of this.message.listeners) {
      listener(message);
    }
  }
  close() {
    for (const listener of this.gone.listeners) {
      listener();
    }
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const mac = (key: string, nonce: string) =>
  createHmac("sha256", Buffer.from(key, "hex"))
    .update(`agentum-shared-tab/v1|${nonce}|${PROFILE}`)
    .digest("hex");

function setup(
  identity: Identity = { profile: PROFILE },
  extra: Partial<ClientDeps> = {}
) {
  const ports: FakePort[] = [];
  const bodies: DaemonBody[] = [];
  const statuses: ClientStatus[] = [];
  const saved: string[] = [];
  let forgotten = 0;
  const client = new NativeClient({
    connect: () => {
      const port = new FakePort();
      ports.push(port);
      return port.port;
    },
    forgetKey: () => {
      forgotten += 1;
      return Promise.resolve();
    },
    identity: () => Promise.resolve(identity),
    lastError: () => undefined,
    onBody: (body) => bodies.push(body),
    onStatus: (status) => statuses.push(status),
    saveKey: (key) => {
      saved.push(key);
      return Promise.resolve();
    },
    ...extra,
  });
  return {
    bodies,
    client,
    forgotten: () => forgotten,
    port: () => ports.at(-1) as FakePort,
    ports,
    saved,
    statuses,
  };
}

async function readySession(t: ReturnType<typeof setup>) {
  t.client.start();
  await tick();
  t.port().deliver({ nonce: NONCE, paired: false, type: "challenge" });
  await tick();
  t.client.pair("abcd12");
  await tick();
  t.port().deliver({ session: SESSION, type: "ready" });
  await tick();
}

describe("handshake", () => {
  test("hello carries the version and the profile", async () => {
    const t = setup();
    t.client.start();
    await tick();
    expect(t.port().sent[0]).toEqual({
      profile: PROFILE,
      type: "hello",
      version: 1,
    });
  });

  test("an unpaired browser waits for the code, then pairs with a fresh key", async () => {
    const t = setup();
    t.client.start();
    await tick();
    t.port().deliver({ nonce: NONCE, paired: false, type: "challenge" });
    await tick();
    expect(t.client.status.state).toBe("needs_pairing");
    t.client.pair(" abcd12 ");
    await tick();
    const pair = t.port().sent[1] as {
      code: string;
      key: string;
      mac: string;
      type: string;
    };
    expect(pair.type).toBe("pair");
    expect(pair.code).toBe("ABCD12");
    expect(pair.key).toMatch(KEY_HEX);
    expect(pair.mac).toBe(mac(pair.key, NONCE));
    expect(t.saved).toEqual([]);
    t.port().deliver({ session: SESSION, type: "ready" });
    await tick();
    expect(t.saved).toEqual([pair.key]);
    expect(t.client.status.state).toBe("ready");
    t.client.stop();
  });

  test("a paired browser answers the challenge with its stored key", async () => {
    const key = "e".repeat(64);
    const t = setup({ key, profile: PROFILE });
    t.client.start();
    await tick();
    t.port().deliver({ nonce: NONCE, paired: true, type: "challenge" });
    await tick();
    expect(t.port().sent[1]).toEqual({ mac: mac(key, NONCE), type: "auth" });
    t.client.stop();
  });

  test("a refused key is forgotten and the session is dropped", async () => {
    const t = setup({ key: "e".repeat(64), profile: PROFILE });
    t.client.start();
    await tick();
    t.port().deliver({ nonce: NONCE, paired: true, type: "challenge" });
    await tick();
    t.port().deliver({ reason: "auth", type: "refused" });
    await tick();
    expect(t.forgotten()).toBe(1);
    expect(t.port().disconnected).toBe(true);
    expect(t.client.status.state).toBe("offline");
    expect(t.client.status.detail).toContain("Pair again");
    t.client.stop();
  });

  test("messages that arrive together are handled in order", async () => {
    const t = setup();
    t.client.start();
    await tick();
    t.port().deliver({ nonce: NONCE, paired: false, type: "challenge" });
    await tick();
    t.client.pair("ABCD12");
    await tick();
    t.port().deliver({ session: SESSION, type: "ready" });
    t.port().deliver({
      body: { offers: [], type: "offers" },
      seq: 1,
      session: SESSION,
    });
    await tick();
    expect(t.client.status.state).toBe("ready");
    expect(t.bodies).toEqual([{ offers: [], type: "offers" }]);
    t.client.stop();
  });

  test("a second challenge on one connection drops it", async () => {
    const t = setup({ key: "e".repeat(64), profile: PROFILE });
    t.client.start();
    await tick();
    t.port().deliver({ nonce: NONCE, paired: true, type: "challenge" });
    await tick();
    t.port().deliver({ nonce: NONCE, paired: true, type: "challenge" });
    await tick();
    expect(t.port().disconnected).toBe(true);
    t.client.stop();
  });
});

describe("session", () => {
  test("bodies go out sealed with a growing sequence", async () => {
    const t = setup();
    await readySession(t);
    t.client.send({ epoch: 3, reason: "stop", type: "grant_ended" });
    t.client.send({ type: "heartbeat" });
    const sent = t.port().sent.slice(2);
    expect(sent).toEqual([
      {
        body: { epoch: 3, reason: "stop", type: "grant_ended" },
        seq: 1,
        session: SESSION,
      },
      { body: { type: "heartbeat" }, seq: 2, session: SESSION },
    ]);
    t.client.stop();
  });

  test("a replayed frame closes the session", async () => {
    const t = setup();
    await readySession(t);
    const frame = {
      body: { offers: [], type: "offers" },
      seq: 1,
      session: SESSION,
    };
    t.port().deliver(frame);
    await tick();
    t.port().deliver(frame);
    await tick();
    expect(t.bodies.length).toBe(1);
    expect(t.port().disconnected).toBe(true);
    expect(t.client.status.state).toBe("offline");
    t.client.stop();
  });

  test("an unknown body closes the session", async () => {
    const t = setup();
    await readySession(t);
    t.port().deliver({ body: { type: "surprise" }, seq: 1, session: SESSION });
    await tick();
    expect(t.port().disconnected).toBe(true);
    t.client.stop();
  });

  test("a large command arrives in chunks and is reassembled", async () => {
    const t = setup();
    await readySession(t);
    const command: DaemonBody = {
      command: {
        deadlineMs: 1,
        input: { text: "x".repeat(CHUNK_THRESHOLD) },
        operationId: "op",
        scope: {
          backend: "shared_tab",
          conversationId: "c",
          generation: 0,
          grantEpoch: 2,
          runId: "r",
        },
        tool: "browser_type",
      },
      epoch: 2,
      id: "cmd",
      type: "command",
    };
    const parts = encodeBody(command, () => "chunk-id");
    expect(parts.length).toBeGreaterThan(1);
    for (const [index, body] of parts.entries()) {
      t.port().deliver({ body, seq: index + 1, session: SESSION });
    }
    await tick();
    expect(t.bodies).toEqual([command]);
    t.client.stop();
  });

  test("a large result goes out as sealed chunks", async () => {
    const t = setup();
    await readySession(t);
    t.client.send({
      id: "cmd",
      result: {
        new_origins: [],
        outcome: { blob: "y".repeat(CHUNK_THRESHOLD * 2) },
      },
      type: "result",
    });
    const sent = t.port().sent.slice(2) as {
      body: { type: string };
      seq: number;
    }[];
    expect(sent.length).toBe(3);
    expect(sent.map((frame) => frame.seq)).toEqual([1, 2, 3]);
    expect(sent.every((frame) => frame.body.type === "chunk")).toBe(true);
    t.client.stop();
  });

  test("heartbeats go out on the interval", async () => {
    const t = setup({ profile: PROFILE }, { heartbeatMs: 10 });
    await readySession(t);
    await new Promise((resolve) => setTimeout(resolve, 45));
    const beats = t
      .port()
      .sent.filter(
        (frame) =>
          (frame.body as { type?: string } | undefined)?.type === "heartbeat"
      );
    expect(beats.length).toBeGreaterThanOrEqual(2);
    t.client.stop();
  });

  test("a lost port reconnects with a new hello", async () => {
    const t = setup();
    await readySession(t);
    t.port().close();
    expect(t.client.status.state).toBe("offline");
    expect(t.client.send({ type: "heartbeat" })).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(t.ports.length).toBe(2);
    expect(t.port().sent[0]).toMatchObject({ type: "hello" });
    t.client.stop();
  });
});
