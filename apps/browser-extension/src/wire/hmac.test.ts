import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { fromHex, isHex, randomHex, toHex } from "./hex.ts";
import { pairingMac } from "./hmac.ts";

const KEY = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const NONCE = "f".repeat(64);
const PROFILE = "0123456789abcdef0123456789abcdef";

describe("pairingMac", () => {
  test("matches a fixed vector the daemon can test against", async () => {
    expect(await pairingMac(KEY, NONCE, PROFILE)).toBe(
      "3f4721052abe750c61e6754f6f6535e52cfea9fbab9573df8992aeb3938f7400"
    );
  });

  test("is HMAC-SHA256 over the context, nonce and profile, keyed by the key's bytes", async () => {
    for (let round = 0; round < 5; round += 1) {
      const key = randomHex(64);
      const nonce = randomHex(64);
      const profile = randomHex(32);
      const expected = createHmac("sha256", Buffer.from(key, "hex"))
        .update(`agentum-shared-tab/v1|${nonce}|${profile}`)
        .digest("hex");
      // biome-ignore lint/performance/noAwaitInLoops: a few independent rounds
      expect(await pairingMac(key, nonce, profile)).toBe(expected);
    }
  });
});

describe("hex", () => {
  test("round-trips bytes", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
    expect(toHex(bytes)).toBe("00017f80ff");
    expect(fromHex("00017f80ff")).toEqual(bytes);
  });

  test("refuses odd length and uppercase", () => {
    expect(() => fromHex("abc")).toThrow();
    expect(() => fromHex("AB")).toThrow();
  });

  test("random hex has the asked length", () => {
    expect(isHex(randomHex(32), 32)).toBe(true);
    expect(isHex(randomHex(64), 64)).toBe(true);
    expect(randomHex(64)).not.toBe(randomHex(64));
  });
});
