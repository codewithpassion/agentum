import { base64ToBytes, bytesToBase64 } from "./base64.ts";
import { ProtocolError } from "./errors.ts";

/** A body whose JSON is longer than this travels as chunks (wire contract section 3). */
export const CHUNK_THRESHOLD = 524_288;
/** The most UTF-8 bytes one chunk carries before base64. */
export const CHUNK_SLICE = 393_216;
/** The cap on a reassembled body. */
export const MAX_REASSEMBLED = 16 * 1024 * 1024;
const MAX_CHUNKS = Math.ceil(MAX_REASSEMBLED / CHUNK_SLICE);

export interface ChunkBody {
  count: number;
  data: string;
  id: string;
  index: number;
  type: "chunk";
}

/** Splits a body into the bodies to send: itself, or a run of chunks when its JSON passes the threshold. */
export function encodeBody(body: unknown, newId: () => string): unknown[] {
  const json = JSON.stringify(body);
  const bytes = new TextEncoder().encode(json);
  if (bytes.length <= CHUNK_THRESHOLD) {
    return [body];
  }
  if (bytes.length > MAX_REASSEMBLED) {
    throw new ProtocolError("message is over the 16 MiB cap");
  }
  const id = newId();
  const count = Math.ceil(bytes.length / CHUNK_SLICE);
  const chunks: ChunkBody[] = [];
  for (let index = 0; index < count; index += 1) {
    chunks.push({
      count,
      data: bytesToBase64(
        bytes.subarray(index * CHUNK_SLICE, (index + 1) * CHUNK_SLICE)
      ),
      id,
      index,
      type: "chunk",
    });
  }
  return chunks;
}

function isChunk(
  body: unknown
): body is { type: "chunk" } & Record<string, unknown> {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { type?: unknown }).type === "chunk"
  );
}

interface Pending {
  count: number;
  id: string;
  next: number;
  parts: Uint8Array[];
  size: number;
}

/**
 * Reassembles incoming chunk runs. Chunks of one ID come contiguous and in
 * order; anything else, or a whole over 16 MiB, throws ProtocolError.
 */
export class Reassembler {
  private pending?: Pending;

  get busy(): boolean {
    return this.pending !== undefined;
  }

  /** Returns the complete body, or undefined while a run is still open. */
  push(body: unknown): unknown {
    if (!isChunk(body)) {
      if (this.pending) {
        throw new ProtocolError("a chunk run was interrupted");
      }
      return body;
    }
    const { count, data, id, index } = body;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.length > 96 ||
      !Number.isInteger(count) ||
      (count as number) < 1 ||
      (count as number) > MAX_CHUNKS ||
      !Number.isInteger(index) ||
      typeof data !== "string"
    ) {
      throw new ProtocolError("malformed chunk");
    }
    if (!this.pending) {
      if (index !== 0) {
        throw new ProtocolError("a chunk run must start at index 0");
      }
      this.pending = {
        count: count as number,
        id,
        next: 0,
        parts: [],
        size: 0,
      };
    }
    const run = this.pending;
    if (run.id !== id || run.count !== count || run.next !== index) {
      throw new ProtocolError("chunk out of order");
    }
    let slice: Uint8Array;
    try {
      slice = base64ToBytes(data);
    } catch (error) {
      throw new ProtocolError("chunk data is not base64", { cause: error });
    }
    if (slice.length > CHUNK_SLICE) {
      throw new ProtocolError("chunk slice is too long");
    }
    run.size += slice.length;
    if (run.size > MAX_REASSEMBLED) {
      throw new ProtocolError("reassembled message is over 16 MiB");
    }
    run.parts.push(slice);
    run.next += 1;
    if (run.next < run.count) {
      return;
    }
    this.pending = undefined;
    const whole = new Uint8Array(run.size);
    let offset = 0;
    for (const part of run.parts) {
      whole.set(part, offset);
      offset += part.length;
    }
    let message: unknown;
    try {
      message = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(whole)
      );
    } catch (error) {
      throw new ProtocolError("reassembled message is not JSON", {
        cause: error,
      });
    }
    if (isChunk(message)) {
      throw new ProtocolError("a chunk cannot carry a chunk");
    }
    return message;
  }
}
