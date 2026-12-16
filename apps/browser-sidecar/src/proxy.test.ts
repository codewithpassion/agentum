import { expect, test } from "bun:test";
import { allowed, publicAddress } from "./proxy.ts";

test("deny nonpublic answers and intersect exact origins", () => {
  for (const ip of [
    "127.0.0.1",
    "::1",
    "169.254.169.254",
    "::ffff:10.0.0.1",
    "fc00::1",
    "192.168.1.1",
  ]) {
    expect(publicAddress(ip)).toBe(false);
  }
  expect(publicAddress("1.1.1.1")).toBe(true);
  expect(
    allowed(new URL("https://x.example.org."), ["https://x.example.org"])
  ).toBe(true);
  expect(
    allowed(new URL("https://x.example.org:8443"), ["https://x.example.org"])
  ).toBe(false);
});
