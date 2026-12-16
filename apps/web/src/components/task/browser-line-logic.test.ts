import { expect, test } from "bun:test";
import { browserLine } from "./browser-line-logic.ts";

const viewer = { locale: "en-GB", timeZone: "UTC" };

test("the capability line names the backend, durability and expiry", () => {
  expect(
    browserLine(
      {
        backend: "browser_run",
        durability: "durable",
        expiresAt: "2026-12-18T09:13:00.000Z",
      },
      viewer
    )
  ).toBe("Browser on Browser Run · logins saved · kept until 18 Dec, 9:13");
  expect(
    browserLine(
      {
        backend: "vm",
        durability: "degraded",
        expiresAt: "2026-12-18T09:13:00.000Z",
      },
      viewer
    )
  ).toContain("the Linux VM · the last save failed");
});
