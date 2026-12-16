import { describe, expect, test } from "bun:test";
import {
  CHUNK_SLICE,
  CHUNK_THRESHOLD,
  type ChunkBody,
  encodeBody,
  MAX_REASSEMBLED,
  Reassembler,
} from "./chunks.ts";
import { ProtocolError } from "./errors.ts";

const ids = () => {
  let next = 0;
  return () => {
    next += 1;
    return `id-${next}`;
  };
};

function bodyOfSize(bytes: number, filler = "a") {
  const base = JSON.stringify({ data: "", type: "result" }).length;
  return { data: filler.repeat(bytes - base), type: "result" };
}

describe("encodeBody", () => {
  test("a body at the threshold goes whole", () => {
    const body = bodyOfSize(CHUNK_THRESHOLD);
    expect(JSON.stringify(body).length).toBe(CHUNK_THRESHOLD);
    expect(encodeBody(body, ids())).toEqual([body]);
  });

  test("a body over the threshold becomes ordered chunks of at most one slice", () => {
    const body = bodyOfSize(CHUNK_THRESHOLD + 1);
    const chunks = encodeBody(body, ids()) as ChunkBody[];
    expect(chunks.length).toBe(Math.ceil((CHUNK_THRESHOLD + 1) / CHUNK_SLICE));
    chunks.forEach((chunk, index) => {
      expect(chunk).toMatchObject({ count: chunks.length, id: "id-1", index });
      expect(atob(chunk.data).length).toBeLessThanOrEqual(CHUNK_SLICE);
    });
    const reassembler = new Reassembler();
    const results = chunks.map((chunk) => reassembler.push(chunk));
    expect(results.slice(0, -1)).toEqual(chunks.slice(1).map(() => undefined));
    expect(results.at(-1)).toEqual(body);
    expect(reassembler.busy).toBe(false);
  });

  test("multi-byte characters split across slices survive reassembly", () => {
    const body = bodyOfSize(CHUNK_THRESHOLD, "é€😀");
    const chunks = encodeBody(body, ids());
    expect(chunks.length).toBeGreaterThan(1);
    const reassembler = new Reassembler();
    let out: unknown;
    for (const chunk of chunks) {
      out = reassembler.push(chunk);
    }
    expect(out).toEqual(body);
  });

  test("a body over 16 MiB is refused", () => {
    expect(() => encodeBody(bodyOfSize(MAX_REASSEMBLED + 10), ids())).toThrow(
      ProtocolError
    );
  });
});

describe("Reassembler", () => {
  const chunks = () =>
    encodeBody(bodyOfSize(CHUNK_SLICE * 3), ids()) as ChunkBody[];

  test("passes plain bodies through", () => {
    expect(new Reassembler().push({ type: "heartbeat" })).toEqual({
      type: "heartbeat",
    });
  });

  test("a gap in the run drops the session", () => {
    const [first, , third] = chunks();
    const reassembler = new Reassembler();
    reassembler.push(first);
    expect(() => reassembler.push(third)).toThrow(ProtocolError);
  });

  test("a run must start at index 0", () => {
    expect(() => new Reassembler().push(chunks()[1])).toThrow(ProtocolError);
  });

  test("another body inside a run drops the session", () => {
    const reassembler = new Reassembler();
    reassembler.push(chunks()[0]);
    expect(() => reassembler.push({ type: "heartbeat" })).toThrow(
      ProtocolError
    );
  });

  test("a chunk of another id inside a run drops the session", () => {
    const reassembler = new Reassembler();
    const [first, second] = chunks();
    reassembler.push(first);
    expect(() => reassembler.push({ ...second, id: "other" })).toThrow(
      ProtocolError
    );
  });

  test("a slice longer than the limit drops the session", () => {
    const data = btoa("a".repeat(CHUNK_SLICE + 1));
    expect(() =>
      new Reassembler().push({
        count: 2,
        data,
        id: "x",
        index: 0,
        type: "chunk",
      })
    ).toThrow(ProtocolError);
  });

  test("a run claiming more than 16 MiB is refused", () => {
    const count = Math.ceil(MAX_REASSEMBLED / CHUNK_SLICE) + 1;
    expect(() =>
      new Reassembler().push({
        count,
        data: "",
        id: "x",
        index: 0,
        type: "chunk",
      })
    ).toThrow(ProtocolError);
  });
});
