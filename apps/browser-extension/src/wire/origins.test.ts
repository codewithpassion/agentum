import { describe, expect, test } from "bun:test";
import type { Offer } from "./messages.ts";
import {
  grantOrigins,
  originOf,
  pendingOffers,
  urlAllowed,
} from "./origins.ts";

const offer = (epoch: number, expiresMs: number): Offer => ({
  conversationId: "c",
  epoch,
  expiresMs,
  origins: ["https://example.com"],
  pairingCode: "ABCD",
  ready: false,
  reason: "",
  requestId: `r${epoch}`,
});

describe("origins", () => {
  test("normalizes http(s) URLs and refuses the rest", () => {
    expect(originOf("https://Example.com./path?q")).toBe("https://example.com");
    expect(originOf("http://127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080");
    expect(originOf("https://user:pw@example.com/")).toBeNull();
    expect(originOf("chrome://settings")).toBeNull();
    expect(originOf("about:blank")).toBeNull();
    expect(originOf("not a url")).toBeNull();
  });

  test("a tab is allowed only on one of the offer's origins", () => {
    const origins = grantOrigins({
      origins: ["https://example.com", "http://localhost:3000/", "junk"],
    });
    expect([...origins]).toEqual([
      "https://example.com",
      "http://localhost:3000",
    ]);
    expect(urlAllowed("https://example.com/a", origins)).toBe(true);
    expect(urlAllowed("http://example.com/a", origins)).toBe(false);
    expect(urlAllowed("https://evil.example.com/", origins)).toBe(false);
    expect(urlAllowed("http://localhost:3001/", origins)).toBe(false);
  });

  test("pending offers leave out expired ones and the granted epoch", () => {
    const offers = [offer(1, 2000), offer(2, 500), offer(3, 2000)];
    expect(pendingOffers(offers, 1000).map((o) => o.epoch)).toEqual([1, 3]);
    expect(pendingOffers(offers, 1000, 3).map((o) => o.epoch)).toEqual([1]);
  });
});
