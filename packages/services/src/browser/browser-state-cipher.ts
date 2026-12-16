import {
  CryptoError,
  decryptSecret,
  encryptSecret,
  fromBase64Url,
  importSecretsKey,
  keyFingerprint,
  sha256Bytes,
  toBase64Url,
} from "../crypto.ts";
import type { EnvelopeCipher } from "./browser-state.ts";

interface Binding {
  rowId: string;
  version: number;
  workspaceId: string;
}
const binding = ({ workspaceId, rowId, version }: Binding) => ({
  field: `data_key:${version}`,
  rowId,
  table: "browser_states",
  workspaceId,
});
const params = (
  { workspaceId, rowId, version }: Binding,
  iv: Uint8Array<ArrayBuffer>
) => ({
  additionalData: new TextEncoder().encode(
    JSON.stringify([workspaceId, "browser_states", rowId, String(version)])
  ),
  iv,
  name: "AES-GCM",
});
const dataKey = (raw: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

export const createEnvelopeCipher = (spec: string): EnvelopeCipher => {
  const wrap = async (key: CryptoKey, input: Binding, plaintext: string) => ({
    keyFingerprint: keyFingerprint(key),
    wrappedKey: await encryptSecret(key, binding(input), plaintext),
  });
  return {
    currentFingerprint: async () =>
      keyFingerprint(await importSecretsKey(spec)),
    open: async (input) => {
      const key = await importSecretsKey(spec);
      const raw = fromBase64Url(
        await decryptSecret(key, binding(input), input.wrappedKey)
      );
      if (raw?.length !== 32) {
        throw new CryptoError("Invalid browser data key.");
      }
      const aes = await dataKey(raw);
      try {
        return new Uint8Array(
          await crypto.subtle.decrypt(
            params(input, input.bytes.slice(0, 12)),
            aes,
            input.bytes.subarray(12) as Uint8Array<ArrayBuffer>
          )
        );
      } catch (cause) {
        throw new CryptoError("Browser state authentication failed.", {
          cause,
        });
      }
    },
    rewrap: async (input) => {
      const key = await importSecretsKey(spec);
      return wrap(
        key,
        input,
        await decryptSecret(key, binding(input), input.wrappedKey)
      );
    },
    seal: async (input) => {
      const key = await importSecretsKey(spec);
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        params(input, iv),
        await dataKey(raw),
        input.plaintext as Uint8Array<ArrayBuffer>
      );
      const bytes = new Uint8Array(iv.length + ciphertext.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(ciphertext), iv.length);
      return {
        bytes,
        sha256: await sha256Bytes(bytes),
        ...(await wrap(key, input, toBase64Url(raw))),
      };
    },
  };
};
