// biome-ignore-all lint/suspicious/noBitwiseOperators: GIF bit packing and RGB332 quantization
import {
  type BrowserToolInput,
  BROWSER_LIMITS as limits,
} from "@repo/protocol/browser";
import type { EngineResult } from "./commands.ts";
import { Fault, fail } from "./common.ts";
import type { Tab } from "./tab.ts";

// GIF89a with a fixed RGB332 global palette. Encode each frame as it
// arrives so the host never retains a sequence of uncompressed viewports.
export class Gif {
  private readonly data = new Uint8Array(limits.maxGifBytes);
  private offset = 0;
  private write(...bytes: number[]) {
    if (this.offset + bytes.length > this.data.length) {
      fail("too_large");
    }
    this.data.set(bytes, this.offset);
    this.offset += bytes.length;
  }
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.write(
      71,
      73,
      70,
      56,
      57,
      97,
      width,
      width >> 8,
      height,
      height >> 8,
      247,
      0,
      0
    );
    for (let i = 0; i < 256; i += 1) {
      this.write(
        ((i >> 5) * 255) / 7,
        (((i >> 2) & 7) * 255) / 7,
        (i & 3) * 85
      );
    }
    this.write(
      33,
      255,
      11,
      ...new TextEncoder().encode("NETSCAPE2.0"),
      3,
      1,
      0,
      0,
      0
    );
  }
  frame(pixels: string) {
    this.write(
      33,
      249,
      4,
      4,
      100 / limits.gifFps,
      0,
      0,
      0,
      44,
      0,
      0,
      0,
      0,
      this.width,
      this.width >> 8,
      this.height,
      this.height >> 8,
      0,
      8
    );
    let bits = 0,
      buffer = 0,
      width = 9;
    let block = this.offset;
    this.write(0);
    const byte = (value: number) => {
      if (this.offset === block + 256) {
        this.data[block] = 255;
        block = this.offset;
        this.write(0);
      }
      if (this.offset >= this.data.length) {
        fail("too_large");
      }
      this.data[this.offset] = value;
      this.offset += 1;
    };
    const emit = (code: number) => {
      buffer |= code << bits;
      bits += width;
      while (bits >= 8) {
        byte(buffer & 255);
        bits -= 8;
        buffer >>>= 8;
      }
    };
    // The decoder adds a dictionary entry one code later than the encoder.
    const dict = new Map<number, number>();
    let next = 258;
    emit(256);
    let prefix = pixels.charCodeAt(0);
    for (let i = 1; i < pixels.length; i += 1) {
      const suffix = pixels.charCodeAt(i);
      const key = prefix * 256 + suffix;
      const match = dict.get(key);
      if (match !== undefined) {
        prefix = match;
        continue;
      }
      emit(prefix);
      if (next === 1 << width && width < 12) {
        width += 1;
      }
      if (next === 4096) {
        emit(256);
        dict.clear();
        width = 9;
        next = 258;
      } else {
        dict.set(key, next);
        next += 1;
      }
      prefix = suffix;
    }
    emit(prefix);
    if (next === 1 << width && width < 12) {
      width += 1;
    }
    emit(257);
    if (bits) {
      byte(buffer);
    }
    this.data[block] = this.offset - block - 1;
    this.write(0);
  }
  finish() {
    this.write(59);
    return this.data.slice(0, this.offset);
  }
}

// Runs in a fresh isolated world. No elements or image URLs enter the DOM.
async function decode(data: string, width: number, height: number) {
  const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
  const bitmap = await createImageBitmap(
    new Blob([bytes], { type: "image/png" })
  );
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (!context) {
    throw new Error("canvas");
  }
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const rgba = context.getImageData(0, 0, width, height).data;
  const pixels = new Uint8Array(width * height);
  for (let i = 0; i < pixels.length; i += 1) {
    pixels[i] =
      ((rgba[4 * i] ?? 0) & 224) |
      (((rgba[4 * i + 1] ?? 0) >> 3) & 28) |
      ((rgba[4 * i + 2] ?? 0) >> 6);
  }
  let result = "";
  for (let i = 0; i < pixels.length; i += 32_768) {
    result += String.fromCharCode(...pixels.subarray(i, i + 32_768));
  }
  return btoa(result);
}
class Recording {
  readonly id: string;
  private readonly start: number;
  private frames = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private gif?: Gif;
  private pending?: Promise<void>;
  private error?: "sensitive" | "too_large" | "denied";
  private readonly stop = new AbortController();
  readonly tab: Tab;
  constructor(tab: Tab) {
    this.tab = tab;
    this.id = tab.deps.id();
    this.start = tab.deps.clock.now();
  }
  cancel() {
    this.stop.abort();
    clearTimeout(this.timer);
  }
  invalidate() {
    this.cancel();
    this.gif = undefined;
    this.error = "sensitive";
  }
  private async frame() {
    const { tab } = this;
    if (tab.sensitive) {
      fail("sensitive");
    }
    if (!this.gif) {
      const { w, h } = await tab.evaluate<{ w: number; h: number }>(
        "({w:innerWidth,h:innerHeight})"
      );
      const height = Math.round((limits.gifWidth * h) / w);
      if (!(height >= 1 && height <= 4096)) {
        fail("too_large");
      }
      this.gif = new Gif(limits.gifWidth, height);
    }
    const { data } = await tab.send<{ data: string }>(
      "Page.captureScreenshot",
      { captureBeyondViewport: false, format: "png" }
    );
    if (tab.sensitive || this.error) {
      fail("sensitive");
    }
    const { width, height } = this.gif;
    const pixels = await tab.evaluate<string>(
      `(${decode.toString()})(${JSON.stringify(data)},${width},${height})`
    );
    if (tab.sensitive || this.error) {
      fail("sensitive");
    }
    this.gif.frame(atob(pixels));
    this.frames += 1;
  }
  sample() {
    const interval = 1000 / limits.gifFps;
    const now = this.tab.deps.clock.now();
    if (this.stop.signal.aborted || now - this.start >= limits.maxGifMs) {
      return;
    }
    this.pending = this.frame()
      .then(() => {
        if (
          !this.stop.signal.aborted &&
          this.frames * interval < limits.maxGifMs
        ) {
          this.timer = setTimeout(
            () => this.sample(),
            Math.max(0, interval + now - this.tab.deps.clock.now())
          );
        }
      })
      .catch((e: unknown) => {
        const code = e instanceof Fault ? e.outcome.code : "denied";
        this.error ??=
          code === "too_large" || code === "sensitive" ? code : "denied";
      });
    return this.pending;
  }
  async finish() {
    this.cancel();
    await this.pending;
    if (this.error) {
      fail(this.error);
    }
    if (!this.gif) {
      fail("denied");
    }
    return this.gif.finish();
  }
}
export class Recorder {
  private current?: Recording;
  get active() {
    return !!this.current;
  }
  clear() {
    this.current?.cancel();
    this.current = undefined;
  }
  invalidate(tab: Tab) {
    if (this.current?.tab === tab) {
      this.current.invalidate();
    }
  }
  async command(
    tab: Tab,
    { action, recordingId }: BrowserToolInput<"browser_gif">
  ): Promise<EngineResult> {
    const recording = this.current;
    if (action === "start") {
      if (tab.sensitive) {
        fail("sensitive");
      }
      if (recording) {
        fail("busy");
      }
      const next = new Recording(tab);
      this.current = next;
      await next.sample();
      return {
        newOrigins: [],
        outcome: { action, ok: true, recordingId: next.id },
      };
    }
    if (!recording || recording.tab !== tab || recording.id !== recordingId) {
      fail("stale_ref");
    }
    this.clear();
    if (action === "cancel") {
      return { newOrigins: [], outcome: { action, ok: true, recordingId } };
    }
    return {
      capture: {
        bytes: await recording.finish(),
        kind: "gif",
        mimeType: "image/gif",
      },
      newOrigins: [],
      outcome: { action, ok: true },
    };
  }
}
