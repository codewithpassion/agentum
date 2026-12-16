import { expect, test } from "bun:test";
import {
  decryptSecretWithFingerprint,
  encryptSecret,
  importSecretsKey,
  keyFingerprint,
} from "../crypto.ts";
import { createEnvelopeCipher } from "./browser-state-cipher.ts";

const key = btoa("a".repeat(32));
const cipher = createEnvelopeCipher(key);
const input = {
  plaintext: new TextEncoder().encode("private"),
  rowId: "r",
  version: 1,
  workspaceId: "w",
};

test("fresh envelopes bind the workspace, row, version and wrapped key", async () => {
  const first = await cipher.seal(input);
  const second = await cipher.seal({ ...input, version: 2 });
  const sealed = { ...input, ...first };
  expect(await cipher.open(sealed)).toEqual(input.plaintext);
  expect((await cipher.seal(input)).bytes).not.toEqual(first.bytes);
  const bytes = first.bytes.slice();
  bytes[0] = (bytes[0] ?? 0) + 1;
  for (const change of [
    { bytes },
    { workspaceId: "other" },
    { rowId: "other" },
    { version: 2 },
    { wrappedKey: second.wrappedKey },
    { version: 2, wrappedKey: second.wrappedKey },
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: assert each independent rejection in order
    await expect(cipher.open({ ...sealed, ...change })).rejects.toThrow();
  }
});

test("unwrapping identifies the key actually used during rotation", async () => {
  const previous = await importSecretsKey(key);
  const current = await importSecretsKey(`${btoa("b".repeat(32))},${key}`);
  const binding = { ...input, field: "origins_enc", table: "browser_states" };
  const stored = await encryptSecret(previous, binding, "[]");
  expect(await decryptSecretWithFingerprint(current, binding, stored)).toEqual({
    keyFingerprint: keyFingerprint(previous),
    plaintext: "[]",
  });
  expect(keyFingerprint(previous)).not.toBe(keyFingerprint(current));
});
