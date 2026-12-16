import { describe, expect, test } from "bun:test";
import { browserErrorSchema } from "@repo/protocol/browser";
import {
  commitEnds,
  destinationVerdict,
  detachReason,
  failure,
} from "./engine-host.ts";

const origins = new Set(["https://app.example.com"]);

describe("destination policy", () => {
  test("granted origins are always allowed", () => {
    expect(
      destinationVerdict("https://app.example.com", "navigation", origins, true)
    ).toBe("allow");
  });

  test("the agent cannot leave the granted origins", () => {
    for (const kind of [
      "navigation",
      "redirect",
      "history",
      "popup",
    ] as const) {
      expect(
        destinationVerdict("https://other.example", kind, origins, true)
      ).toBe("deny");
    }
  });

  test("the person's own navigation goes ahead and its commit ends the grant", () => {
    expect(
      destinationVerdict("https://other.example", "navigation", origins, false)
    ).toBe("allow");
    expect(commitEnds("https://other.example/", origins)).toBe(true);
  });

  test("frames and subresources of the page are not the grant's business", () => {
    expect(
      destinationVerdict("https://cdn.example", "subresource", origins, true)
    ).toBe("allow");
  });
});

describe("grant ends", () => {
  test("commits on granted origins and error pages keep the grant", () => {
    expect(commitEnds("https://app.example.com/next", origins)).toBe(false);
    expect(commitEnds("chrome-error://chromewebdata/", origins)).toBe(false);
    expect(commitEnds("about:blank", origins)).toBe(true);
  });

  test("detach reasons", () => {
    expect(detachReason("target_closed")).toBe("closed");
    expect(detachReason("canceled_by_user")).toBe("detach");
  });

  test("failures match the protocol's error shape", () => {
    for (const code of ["unsupported", "denied", "session_lost"] as const) {
      expect(browserErrorSchema.safeParse(failure(code)).success).toBe(true);
    }
  });
});
