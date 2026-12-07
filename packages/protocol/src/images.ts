// biome-ignore-all lint/suspicious/noBitwiseOperators: image headers are big- and little-endian bit fields
/**
 * The caps on an image a tool hands a model inline, and the cheap checks
 * behind them: the type from the magic bytes and the size from the header.
 * Nothing here decodes pixels, so it runs in a Worker isolate without WASM.
 * The MCP bridge of a cloud run, `library_read`, `artifact_test` and the
 * managed `library_view_image` tool all use it.
 */

const MIB = 1024 * 1024;

/** The image types every model provider takes inline, as pi-durable's `INLINE_IMAGE_TYPES`. */
export type InlineImageType =
  | "image/gif"
  | "image/jpeg"
  | "image/png"
  | "image/webp";

/**
 * The most base64 one image may take: pi-durable's `DEFAULT_IMAGE_LIMITS.maxBytes`,
 * under Anthropic's 5 MB per image. That is 3,538,944 bytes of file.
 */
export const IMAGE_MAX_BASE64 = 4.5 * MIB;

/** The widest and tallest image sent as it is, as pi-durable's `DEFAULT_IMAGE_LIMITS`. */
export const IMAGE_MAX_SIDE = 2000;

/**
 * The most base64 all the images of one tool result may take together.
 * pi-durable stores a tool result as one SQLite row, and a Durable Object
 * refuses a row over 8 MiB (`SQLITE_TOOBIG`), so this leaves room for the text.
 */
export const TOOL_RESULT_IMAGE_BASE64 = 6.5 * MIB;

/** How much base64 to decode to find an image's type and size. A JPEG's size can follow a large EXIF block. */
export const IMAGE_HEADER_BASE64 = 256 * 1024;

/** The length of the base64 of `byteLength` bytes. */
export const base64Length = (byteLength: number): number =>
  Math.ceil(byteLength / 3) * 4;

/** Standard padded base64, 8 KiB at a time: one `fromCharCode` call with megabytes of arguments overflows the stack. */
export const toBase64 = (bytes: Uint8Array): string => {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(""));
};

/** The bytes of the first `maxChars` characters of `base64`, or none when it is not base64. */
export const decodeBase64Head = (
  base64: string,
  maxChars = IMAGE_HEADER_BASE64
): Uint8Array => {
  const head = base64.slice(
    0,
    Math.floor(Math.min(base64.length, maxChars) / 4) * 4
  );
  try {
    return Uint8Array.from(atob(head), (char) => char.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
};

const ascii = (bytes: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...bytes.subarray(start, end));

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** The type the magic bytes name, or null for anything but PNG, JPEG, GIF and WebP. */
export const sniffImageType = (bytes: Uint8Array): InlineImageType | null => {
  if (PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  const gif = ascii(bytes, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") {
    return "image/gif";
  }
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
};

interface Size {
  height: number;
  width: number;
}

const u16be = (b: Uint8Array, i: number) =>
  ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
const u16le = (b: Uint8Array, i: number) =>
  (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, i: number) =>
  u16le(b, i) | ((b[i + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, i: number) =>
  u16be(b, i) * 65_536 + u16be(b, i + 2);

const pngSize = (b: Uint8Array): Size | null =>
  b.length >= 24 && ascii(b, 12, 16) === "IHDR"
    ? { height: u32be(b, 20), width: u32be(b, 16) }
    : null;

const gifSize = (b: Uint8Array): Size | null =>
  b.length >= 10 ? { height: u16le(b, 8), width: u16le(b, 6) } : null;

// Start-of-frame markers carry the size: C0 to CF, except C4 (Huffman), C8 (reserved) and CC (arithmetic).
const isStartOfFrame = (marker: number) =>
  marker >= 0xc0 &&
  marker <= 0xcf &&
  marker !== 0xc4 &&
  marker !== 0xc8 &&
  marker !== 0xcc;
// Markers with no length after them: TEM, SOI and the restart markers.
const isStandalone = (marker: number) =>
  marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7);

const jpegSize = (b: Uint8Array): Size | null => {
  let i = 2;
  while (i + 9 <= b.length) {
    if (b[i] !== 0xff) {
      return null;
    }
    const marker = b[i + 1] ?? 0;
    if (marker === 0xff) {
      // Fill byte before a marker.
      i += 1;
    } else if (isStartOfFrame(marker)) {
      return { height: u16be(b, i + 5), width: u16be(b, i + 7) };
    } else if (isStandalone(marker)) {
      i += 2;
    } else {
      i += 2 + u16be(b, i + 2);
    }
  }
  return null;
};

const webpSize = (b: Uint8Array): Size | null => {
  const chunk = ascii(b, 12, 16);
  if (chunk === "VP8 " && b.length >= 30) {
    return { height: u16le(b, 28) & 0x3f_ff, width: u16le(b, 26) & 0x3f_ff };
  }
  if (chunk === "VP8L" && b.length >= 25) {
    const b1 = b[22] ?? 0;
    const b2 = b[23] ?? 0;
    const b3 = b[24] ?? 0;
    return {
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      width: 1 + (((b1 & 0x3f) << 8) | (b[21] ?? 0)),
    };
  }
  if (chunk === "VP8X" && b.length >= 30) {
    return { height: 1 + u24le(b, 27), width: 1 + u24le(b, 24) };
  }
  return null;
};

/** The size the header gives, or null when the bytes at hand do not reach it. */
export const imageDimensions = (
  bytes: Uint8Array,
  type: InlineImageType
): Size | null => {
  switch (type) {
    case "image/png":
      return pngSize(bytes);
    case "image/gif":
      return gifSize(bytes);
    case "image/jpeg":
      return jpegSize(bytes);
    default:
      return webpSize(bytes);
  }
};

const megabytes = (base64Chars: number): string =>
  `${(base64Chars / MIB).toFixed(1)} MB`;

/** An image that may go to the model, or the reason it may not, for an `[image omitted: ...]` line. */
export type ImageCheck =
  | ({ ok: true; type: InlineImageType } & Size)
  | { ok: false; reason: string };

/** Why an image of `base64Chars` base64 is too large, or null when it is not. Lets a caller refuse before reading the file. */
export const oversizeReason = (base64Chars: number): string | null =>
  base64Chars > IMAGE_MAX_BASE64
    ? `${megabytes(base64Chars)} as base64, larger than the ${megabytes(IMAGE_MAX_BASE64)} limit`
    : null;

/**
 * Checks an image against the per-image caps. `head` is the start of the file
 * (all of it, or `decodeBase64Head` of its base64), `base64Chars` the length of
 * its whole base64. An image whose size cannot be read is refused, as Pi's
 * `read` refuses it: a provider that rejects a block would fail every request
 * after it, because the block stays in the transcript.
 */
export const checkImage = (
  head: Uint8Array,
  base64Chars: number
): ImageCheck => {
  const type = sniffImageType(head);
  if (type === null) {
    return { ok: false, reason: "not a PNG, JPEG, GIF or WebP image" };
  }
  const oversize = oversizeReason(base64Chars);
  if (oversize !== null) {
    return { ok: false, reason: oversize };
  }
  const size = imageDimensions(head, type);
  if (size === null) {
    return { ok: false, reason: "its width and height cannot be read" };
  }
  if (size.width > IMAGE_MAX_SIDE || size.height > IMAGE_MAX_SIDE) {
    return {
      ok: false,
      reason: `${size.width}x${size.height}, larger than ${IMAGE_MAX_SIDE}x${IMAGE_MAX_SIDE}`,
    };
  }
  return { ok: true, type, ...size };
};

/** What the model reads in place of an image it does not get. */
export const imageOmitted = (reason: string): string =>
  `[image omitted: ${reason}]`;

/** The reason for a model that takes no images. */
export const NO_VISION_REASON = "this model cannot view images";
