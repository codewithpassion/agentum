import { describe, expect, test } from "bun:test";
import { ProtocolError } from "./errors.ts";
import { SessionChannel } from "./session.ts";

const SESSION = "a".repeat(64);

describe("SessionChannel", () => {
  test("seals with the session and a sequence from 1", () => {
    const channel = new SessionChannel(SESSION);
    expect(channel.seal({ type: "heartbeat" })).toEqual({
      body: { type: "heartbeat" },
      seq: 1,
      session: SESSION,
    });
    expect(channel.seal({ type: "heartbeat" }).seq).toBe(2);
  });

  test("opens frames whose sequence grows by exactly one", () => {
    const channel = new SessionChannel(SESSION);
    expect(channel.open({ body: "one", seq: 1, session: SESSION })).toBe("one");
    expect(channel.open({ body: "two", seq: 2, session: SESSION })).toBe("two");
  });

  test.each([
    ["a replayed sequence", [1, 1]],
    ["a skipped sequence", [1, 3]],
    ["a first sequence other than 1", [2]],
    ["a sequence going back", [1, 2, 1]],
  ])("refuses %s", (_name, seqs) => {
    const channel = new SessionChannel(SESSION);
    const last = seqs.pop() as number;
    for (const seq of seqs) {
      channel.open({ body: null, seq, session: SESSION });
    }
    expect(() =>
      channel.open({ body: null, seq: last, session: SESSION })
    ).toThrow(ProtocolError);
  });

  test("refuses another session", () => {
    expect(() =>
      new SessionChannel(SESSION).open({
        body: null,
        seq: 1,
        session: "b".repeat(64),
      })
    ).toThrow(ProtocolError);
  });

  test("refuses a frame that is not an envelope", () => {
    expect(() => new SessionChannel(SESSION).open("hello")).toThrow(
      ProtocolError
    );
  });
});
