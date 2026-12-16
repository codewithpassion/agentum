import { expect, test } from "bun:test";
import { codec } from "./codec.ts";
import type { SavedBrowserState } from "./state-format.ts";
import { capState } from "./storage.ts";

test("Playwright typed values, object references and cycles survive JSON", () => {
  const { encode, decode } = codec();
  const date = new Date(42);
  const row = {
    big: 9876543210123456789n,
    bytes: new Uint16Array([9, 1, 3]).subarray(1),
    date,
    re: /abc/giu,
    values: [undefined, null, Number.NaN, -0, Number.POSITIVE_INFINITY],
  };
  const root: unknown[] = [row, row];
  root.push(root);
  const copy = decode(JSON.parse(JSON.stringify(encode(root)))) as unknown[];
  expect(copy[0]).toEqual(row);
  expect(copy[0]).toBe(copy[1]);
  expect(copy[2]).toBe(copy);
});
test("every typed array kind and encoded keys round-trip; other objects are refused", () => {
  const { encode, decode } = codec();
  const views = [
    new BigInt64Array([-1n]),
    new BigUint64Array([2n ** 63n]),
    new Float32Array([1.5]),
    new Float64Array([Math.PI]),
    new Int8Array([-8]),
    new Int16Array([-16]),
    new Int32Array([-32]),
    new Uint8Array([8]),
    new Uint8ClampedArray([255]),
    new Uint16Array([16]),
    new Uint32Array([32]),
  ];
  for (const view of views) {
    const copy = decode(JSON.parse(JSON.stringify(encode(view))));
    expect(copy).toEqual(view);
    expect(Object.getPrototypeOf(copy)).toBe(Object.getPrototypeOf(view));
  }
  const keys = [new Date(7), [1, "a", new Date(8)], new Uint8Array([1, 2])];
  expect(decode(JSON.parse(JSON.stringify(encode(keys))))).toEqual(keys);
  for (const value of [
    new Map(),
    new Set(),
    new Blob([]),
    new ArrayBuffer(1),
    new DataView(new ArrayBuffer(1)),
  ]) {
    expect(() => encode(value)).toThrow();
  }
});
test("cap keeps cookies, then all local storage, then databases in order", () => {
  const state: SavedBrowserState = {
    cookies: [],
    currentTab: null,
    format: 1,
    origins: ["a", "b"].map((origin) => ({
      indexedDB: [{ name: "x".repeat(400), stores: [], version: 1 }],
      localStorage: [{ name: "n", value: "v".repeat(50) }],
      origin,
    })),
    tabs: [],
    trimmed: 0,
    visitedOrigins: [],
  };
  const capped = capState(state, 900);
  expect(capped.bytes).toBeLessThanOrEqual(900);
  expect(capped.bytes).toBe(
    new TextEncoder().encode(JSON.stringify(capped.state)).length
  );
  expect(capped.state.origins).toHaveLength(2);
  expect(capped.state.origins[0]?.indexedDB).toHaveLength(1);
  expect(capped.state.origins[1]?.indexedDB).toBeUndefined();
  expect(capped.state.trimmed).toBe(1);
  state.cookies.push({
    domain: "a",
    expires: -1,
    httpOnly: true,
    name: "x",
    path: "/",
    sameSite: "Lax",
    secure: true,
    value: "y".repeat(1000),
  });
  expect(() => capState(state, 900)).toThrow();
});
