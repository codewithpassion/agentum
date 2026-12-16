import { expect, test } from "bun:test";
import { authorizeHeaders, type Claim } from "./policy.ts";
import { allowed, publicAddress } from "./proxy.ts";

test("public addresses only, including mapped IPv4 and metadata", () => {
  for (const address of [
    "0.0.0.0",
    "127.1.2.3",
    "10.1.2.3",
    "100.64.0.1",
    "172.31.1.1",
    "192.168.3.4",
    "169.254.169.254",
    "168.63.129.16",
    "::1",
    "::ffff:7f00:1",
    "fd00::1",
    "fe80::1",
    "::",
    "bad",
  ]) {
    expect(publicAddress(address)).toBe(false);
  }
  for (const address of ["8.8.8.8", "2606:4700:4700::1111"]) {
    expect(publicAddress(address)).toBe(true);
  }
  expect(allowed(new URL("https://a.example.test."), ["*.example.test"])).toBe(
    true
  );
  expect(allowed(new URL("https://badexample.test"), ["*.example.test"])).toBe(
    false
  );
});
const origin = "https://account.test";
const claim: Claim = { hosts: ["account.test", "other.test"], token: "real" };
const base = {
  authorized: false,
  headers: { Accept: "*/*", "X-AGENTUM-Egress-Token": "forged" },
  origin,
  type: "Fetch",
  url: origin,
};
test.each([
  ["hostile POST", { origin: "https://evil.test" }],
  ["hostile WebSocket", { type: "WebSocket" }],
  ["third party script", { type: "Script", url: "https://other.test" }],
  ["outside form targets a named frame", { type: "Document" }],
  [
    "redirect to a decoy",
    { authorized: true, type: "Document", url: "https://decoy.test" },
  ],
  [
    "unintercepted port",
    { authorized: true, type: "Document", url: `${origin}:8443` },
  ],
  ["stale document", { origin: undefined }],
] as const)("%s gets no token", (_, extra) => {
  expect(authorizeHeaders({ ...base, ...extra }, claim)).toEqual([
    { name: "Accept", value: "*/*" },
  ]);
});
test("background conversation with no claim cannot borrow another run", () => {
  expect(authorizeHeaders(base)).toEqual([{ name: "Accept", value: "*/*" }]);
});
test("same-origin fetch and authorized navigation replace a forged token", () => {
  for (const input of [base, { ...base, authorized: true, type: "Document" }]) {
    expect(authorizeHeaders(input, claim).map((h) => h.value)).toEqual([
      "*/*",
      "real",
    ]);
  }
});
