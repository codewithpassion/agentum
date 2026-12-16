import { expect, test } from "bun:test";
import { connect } from "node:net";
import { allowed, listenProxy, publicAddress } from "./proxy.ts";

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

test("the proxy rejects CONNECT to loopback even when the hostname rule permits it", async () => {
  const proxy = await listenProxy(() => true);
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(proxy.url).port), "127.0.0.1", () =>
        socket.write(
          "CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n"
        )
      );
      socket.once("data", (data) => {
        socket.destroy();
        resolve(data.toString());
      });
      socket.on("error", reject);
    });
    expect(result).toContain("403");
  } finally {
    proxy.close();
  }
});
