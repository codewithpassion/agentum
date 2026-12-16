import type { SerializedValue, TypedArrayKind } from "./state-format.ts";

// Self-contained for injection into the isolated storage world. Playwright
// wire tags, including reference IDs and the visible slice of a typed array.
export function codec() {
  const types = {
    bi64: BigInt64Array,
    bui64: BigUint64Array,
    f32: Float32Array,
    f64: Float64Array,
    i8: Int8Array,
    i16: Int16Array,
    i32: Int32Array,
    ui8: Uint8Array,
    ui8c: Uint8ClampedArray,
    ui16: Uint16Array,
    ui32: Uint32Array,
  };
  function typed(value: ArrayBufferView): SerializedValue {
    const k = (Object.keys(types) as TypedArrayKind[]).find(
      (kind) => value instanceof types[kind]
    );
    if (!k) {
      throw new Error("Unsupported view");
    }
    const bytes = new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength
    );
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return { ta: { b: btoa(binary), k } };
  }
  function number(value: number): SerializedValue {
    if (Object.is(value, -0)) {
      return { v: "-0" };
    }
    if (Number.isNaN(value)) {
      return { v: "NaN" };
    }
    if (!Number.isFinite(value)) {
      return { v: value < 0 ? "-Infinity" : "Infinity" };
    }
    return value;
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: exhaustive wire format tag dispatch
  function encode(
    value: unknown,
    seen = new Map<object, number>()
  ): SerializedValue {
    if (value === null) {
      return { v: "null" };
    }
    if (value === undefined) {
      return { v: "undefined" };
    }
    if (typeof value === "string" || typeof value === "boolean") {
      return value;
    }
    if (typeof value === "number") {
      return number(value);
    }
    if (typeof value === "bigint") {
      return { bi: String(value) };
    }
    if (typeof value !== "object") {
      throw new Error("Invalid record");
    }
    if (value instanceof Date) {
      return { d: value.toISOString() };
    }
    if (value instanceof URL) {
      return { u: value.href };
    }
    if (value instanceof RegExp) {
      return { r: { f: value.flags, p: value.source } };
    }
    if (value instanceof Error) {
      return { e: { m: value.message, n: value.name, s: value.stack ?? "" } };
    }
    if (ArrayBuffer.isView(value)) {
      return typed(value);
    }
    const ref = seen.get(value);
    if (ref) {
      return { ref };
    }
    const id = seen.size + 1;
    seen.set(value, id);
    if (Array.isArray(value)) {
      return { a: Array.from(value, (item) => encode(item, seen)), id };
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      throw new Error("Unsupported record");
    }
    return {
      id,
      o: Object.entries(value).map(([k, item]) => ({
        k,
        v: encode(item, seen),
      })),
    };
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: exhaustive wire format tag dispatch
  function decode(
    value: SerializedValue,
    seen = new Map<number, unknown>()
  ): unknown {
    if (typeof value !== "object") {
      return value;
    }
    if ("v" in value) {
      return {
        "-0": -0,
        "-Infinity": Number.NEGATIVE_INFINITY,
        Infinity,
        NaN: Number.NaN,
        null: null,
        undefined,
      }[value.v];
    }
    if ("d" in value) {
      return new Date(value.d);
    }
    if ("u" in value) {
      return new URL(value.u);
    }
    if ("bi" in value) {
      return BigInt(value.bi);
    }
    if ("r" in value) {
      return new RegExp(value.r.p, value.r.f);
    }
    if ("e" in value) {
      return Object.assign(new Error(value.e.m), {
        name: value.e.n,
        stack: value.e.s,
      });
    }
    if ("ta" in value) {
      return new types[value.ta.k](
        Uint8Array.from(atob(value.ta.b), (ch) => ch.charCodeAt(0)).buffer
      );
    }
    if ("ref" in value) {
      return seen.get(value.ref);
    }
    if ("a" in value) {
      const array: unknown[] = [];
      seen.set(value.id, array);
      for (const item of value.a) {
        array.push(decode(item, seen));
      }
      return array;
    }
    const object = {};
    seen.set(value.id, object);
    for (const { k, v } of value.o) {
      Object.defineProperty(object, k, {
        configurable: true,
        enumerable: true,
        value: decode(v, seen),
        writable: true,
      });
    }
    return object;
  }
  return { decode, encode };
}
