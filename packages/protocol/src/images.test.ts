import { describe, expect, test } from "bun:test";
import {
  base64Length,
  checkImage,
  decodeBase64Head,
  IMAGE_MAX_BASE64,
  imageDimensions,
  sniffImageType,
  toBase64,
} from "./images.ts";

const bytes = (...parts: (number[] | string)[]): Uint8Array =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === "string"
        ? [...part].map((char) => char.charCodeAt(0))
        : part
    )
  );
const be32 = (value: number) => [
  Math.floor(value / 16_777_216) % 256,
  Math.floor(value / 65_536) % 256,
  Math.floor(value / 256) % 256,
  value % 256,
];
const be16 = (value: number) => [Math.floor(value / 256), value % 256];
const le16 = (value: number) => [value % 256, Math.floor(value / 256)];
const le24 = (value: number) => [
  value % 256,
  Math.floor(value / 256) % 256,
  Math.floor(value / 65_536),
];

const pngOf = (width: number, height: number): Uint8Array =>
  bytes(
    [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13],
    "IHDR",
    be32(width),
    be32(height),
    [8, 6, 0, 0, 0]
  );

const jpegOf = (width: number, height: number) =>
  bytes(
    [0xff, 0xd8],
    // An APP0 segment before the frame, as most files have.
    [0xff, 0xe0, ...be16(16)],
    "JFIF",
    [0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
    [0xff, 0xc0, ...be16(17), 8, ...be16(height), ...be16(width), 3],
    new Array(9).fill(0)
  );

const gifOf = (width: number, height: number) =>
  bytes("GIF89a", le16(width), le16(height), [0, 0, 0]);

const webpX = (width: number, height: number) =>
  bytes(
    "RIFF",
    [0, 0, 0, 0],
    "WEBPVP8X",
    [10, 0, 0, 0, 0, 0, 0, 0],
    le24(width - 1),
    le24(height - 1)
  );

describe("sniffImageType", () => {
  test("reads the four inline types from their magic bytes", () => {
    expect(sniffImageType(pngOf(1, 1))).toBe("image/png");
    expect(sniffImageType(jpegOf(1, 1))).toBe("image/jpeg");
    expect(sniffImageType(gifOf(1, 1))).toBe("image/gif");
    expect(sniffImageType(webpX(1, 1))).toBe("image/webp");
  });

  test("anything else is not an image", () => {
    expect(sniffImageType(bytes("%PDF-1.7"))).toBeNull();
    expect(sniffImageType(bytes("BM"))).toBeNull();
    expect(sniffImageType(new Uint8Array())).toBeNull();
  });
});

describe("imageDimensions", () => {
  test("reads each format's header", () => {
    expect(imageDimensions(pngOf(1280, 800), "image/png")).toEqual({
      height: 800,
      width: 1280,
    });
    expect(imageDimensions(jpegOf(640, 480), "image/jpeg")).toEqual({
      height: 480,
      width: 640,
    });
    expect(imageDimensions(gifOf(300, 200), "image/gif")).toEqual({
      height: 200,
      width: 300,
    });
    expect(imageDimensions(webpX(4000, 30), "image/webp")).toEqual({
      height: 30,
      width: 4000,
    });
  });

  test("reads lossy and lossless WebP", () => {
    const lossy = bytes(
      "RIFF",
      [0, 0, 0, 0],
      "WEBPVP8 ",
      [0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a],
      le16(1080),
      le16(1350)
    );
    expect(imageDimensions(lossy, "image/webp")).toEqual({
      height: 1350,
      width: 1080,
    });
    // 14 bits each, minus one: width 100 (99), height 50 (49).
    const w = 99;
    const h = 49;
    const lossless = bytes(
      "RIFF",
      [0, 0, 0, 0],
      "WEBPVP8L",
      [0, 0, 0, 0, 0x2f],
      [
        w % 256,
        Math.floor(w / 256) + (h % 4) * 64,
        Math.floor(h / 4) % 256,
        Math.floor(h / 1024),
      ]
    );
    expect(imageDimensions(lossless, "image/webp")).toEqual({
      height: 50,
      width: 100,
    });
  });

  test("a header cut short gives no size", () => {
    expect(
      imageDimensions(pngOf(10, 10).subarray(0, 20), "image/png")
    ).toBeNull();
    expect(
      imageDimensions(bytes([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg")
    ).toBeNull();
  });
});

describe("checkImage", () => {
  test("passes an image within the caps", () => {
    expect(checkImage(pngOf(2000, 2000), 1000)).toEqual({
      height: 2000,
      ok: true,
      type: "image/png",
      width: 2000,
    });
  });

  test("refuses one over 4.5 MB of base64", () => {
    const check = checkImage(pngOf(10, 10), IMAGE_MAX_BASE64 + 4);
    expect(check).toEqual({
      ok: false,
      reason: "4.5 MB as base64, larger than the 4.5 MB limit",
    });
    expect(checkImage(pngOf(10, 10), IMAGE_MAX_BASE64).ok).toBe(true);
  });

  test("refuses one over 2000x2000", () => {
    expect(checkImage(pngOf(2001, 10), 100)).toEqual({
      ok: false,
      reason: "2001x10, larger than 2000x2000",
    });
  });

  test("refuses one whose size cannot be read, and anything not an image", () => {
    expect(checkImage(bytes([0xff, 0xd8, 0xff]), 100)).toEqual({
      ok: false,
      reason: "its width and height cannot be read",
    });
    expect(checkImage(bytes("hello"), 100)).toEqual({
      ok: false,
      reason: "not a PNG, JPEG, GIF or WebP image",
    });
  });
});

describe("base64", () => {
  test("toBase64 and base64Length agree, and the head decodes", () => {
    const png = pngOf(3, 4);
    const encoded = toBase64(png);
    expect(encoded.length).toBe(base64Length(png.byteLength));
    expect(decodeBase64Head(encoded)).toEqual(png);
    expect(decodeBase64Head(encoded, 8)).toEqual(png.subarray(0, 6));
  });

  test("text that is not base64 decodes to nothing", () => {
    expect(decodeBase64Head("!!!!")).toEqual(new Uint8Array());
  });
});
