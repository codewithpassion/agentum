// The saved browser state format (docs/v4/browser-control.md, "Saved browser
// state", "Format"): Playwright's storage state with its IndexedDB section and
// value serializer, plus the open tabs. It only ever exists inside an
// encrypted blob; nothing here is stored or logged in the clear.

/** A cookie as Playwright's `storageState` writes it. `expires` is -1 for a session cookie. */
export interface SavedCookie {
  domain: string;
  expires: number;
  httpOnly: boolean;
  name: string;
  partitionKey?: string;
  path: string;
  sameSite: "Strict" | "Lax" | "None";
  secure: boolean;
  value: string;
}

/**
 * A value as Playwright's serializer encodes it, so typed IndexedDB values
 * (dates, typed arrays, maps of objects, cycles) survive the round trip.
 * `id` and `ref` encode shared and cyclic references.
 */
export type SerializedValue =
  | string
  | number
  | boolean
  | { v: "undefined" | "null" | "NaN" | "Infinity" | "-Infinity" | "-0" }
  | { d: string }
  | { u: string }
  | { bi: string }
  | { e: { m: string; n: string; s: string } }
  | { r: { f: string; p: string } }
  | { a: SerializedValue[]; id: number }
  | { o: { k: string; v: SerializedValue }[]; id: number }
  | { ref: number }
  | { ta: { b: string; k: TypedArrayKind } };

export type TypedArrayKind =
  | "i8"
  | "ui8"
  | "ui8c"
  | "i16"
  | "ui16"
  | "i32"
  | "ui32"
  | "f32"
  | "f64"
  | "bi64"
  | "bui64";

export interface SavedIndexedDbIndex {
  keyPath?: string;
  keyPathArray?: string[];
  multiEntry: boolean;
  name: string;
  unique: boolean;
}

/** One record. Out-of-line keys are stored in `key`; a key or value that is not plain JSON goes in its `*Encoded` form. */
export interface SavedIndexedDbRecord {
  key?: unknown;
  keyEncoded?: SerializedValue;
  value?: unknown;
  valueEncoded?: SerializedValue;
}

export interface SavedIndexedDbStore {
  autoIncrement: boolean;
  indexes: SavedIndexedDbIndex[];
  keyPath?: string;
  keyPathArray?: string[];
  name: string;
  records: SavedIndexedDbRecord[];
}

export interface SavedIndexedDb {
  name: string;
  stores: SavedIndexedDbStore[];
  version: number;
}

export interface SavedOrigin {
  indexedDB?: SavedIndexedDb[];
  localStorage: { name: string; value: string }[];
  origin: string;
}

export interface SavedTab {
  /** Full URL; it lives only inside the blob. */
  url: string;
}

export const SAVED_STATE_FORMAT = 1;

/** Everything a save writes into a blob. sessionStorage, forms, history and scroll position are not kept. */
export interface SavedBrowserState {
  cookies: SavedCookie[];
  /** Index into `tabs` of the current tab, or null with no tabs. */
  currentTab: number | null;
  format: typeof SAVED_STATE_FORMAT;
  origins: SavedOrigin[];
  tabs: SavedTab[];
  /** Origins, records and non-extractable keys left out, as a count. */
  trimmed: number;
  /** Every origin the conversation visited; drives export, restore and the new-destination rule. */
  visitedOrigins: string[];
}

/** Caps an export applies, in the order cookies, localStorage, then IndexedDB origin by origin. */
export const SAVED_STATE_LIMITS = {
  maxBlobBytes: 8 * 1024 * 1024,
  maxRecordBytes: 1024 * 1024,
} as const;
