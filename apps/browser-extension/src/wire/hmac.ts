import { fromHex, toHex } from "./hex.ts";

/** Domain separation for the pairing MAC (wire contract section 3, step 3). */
export const MAC_CONTEXT = "agentum-shared-tab/v1";

/**
 * hex(HMAC-SHA256(key, "agentum-shared-tab/v1|" + nonce + "|" + profile)).
 * The key is the 32 bytes the 64 hex characters encode, not the hex text.
 */
export async function pairingMac(
  keyHex: string,
  nonce: string,
  profile: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    fromHex(keyHex),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${MAC_CONTEXT}|${nonce}|${profile}`)
  );
  return toHex(new Uint8Array(signature));
}
