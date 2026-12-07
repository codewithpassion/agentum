/**
 * Scans a skill version's files for content a person should look at before
 * approving it: prompt injection, secrets leaving, credential reads, edits to
 * agent config files and hidden code. Pure: no database, no Worker API.
 *
 * A file is read line by line. Prose (Markdown and plain text) is where an
 * injection hides, so every rule reads it, but a match that sits wholly inside
 * quotes or an inline code span drops one level, because that is how a skill
 * about security quotes an attack. Fenced code in prose is read as code.
 */

import { RULES } from "./rules.ts";
import type { Rule, ScanFile, ScanFinding, ScanSeverity } from "./types.ts";

/** Most findings kept per file, most severe first. */
export const MAX_FINDINGS_PER_FILE = 20;
/** Longer lines (minified code) are read in windows of this many characters. */
const MAX_LINE = 20_000;
/** Windows of a long line overlap by this much. A match longer than the overlap less two `CUT_MARGIN`s (3,800) that crosses a window edge is missed. */
const WINDOW_OVERLAP = 4000;
/** A match this close to a window's cut is left to the neighbouring window, which sees the real text around it. */
const CUT_MARGIN = 100;
/** A run of blanks this long pushes the rest of the line off screen in an editor or a diff. */
const PADDING_RUN = 200;
const HIDDEN_TAIL = 40;

const RANK: Record<ScanSeverity, number> = { critical: 2, info: 0, warning: 1 };
const LOWER: Record<ScanSeverity, ScanSeverity> = {
  critical: "warning",
  info: "info",
  warning: "info",
};

const PROSE = new Set(["", "markdown", "md", "mdx", "txt"]);
const CODE = new Set([
  "bash",
  "cjs",
  "cts",
  "fish",
  "js",
  "jsx",
  "mjs",
  "mts",
  "php",
  "pl",
  "ps1",
  "py",
  "rb",
  "sh",
  "ts",
  "tsx",
  "zsh",
]);
const EXECUTABLE_BINARY = new Set([
  "app",
  "bin",
  "com",
  "deb",
  "dll",
  "dmg",
  "dylib",
  "exe",
  "msi",
  "rpm",
  "so",
]);
/** Extensions of binary formats: images, fonts, archives, media, wasm, PDF and compiled programs. A file with any other extension is read as text. */
const BINARY = new Set([
  ...EXECUTABLE_BINARY,
  "7z",
  "avif",
  "bmp",
  "bz2",
  "class",
  "eot",
  "flac",
  "gif",
  "gz",
  "heic",
  "ico",
  "jar",
  "jpeg",
  "jpg",
  "m4a",
  "mov",
  "mp3",
  "mp4",
  "otf",
  "ogg",
  "pdf",
  "png",
  "pyc",
  "rar",
  "tar",
  "tgz",
  "tif",
  "tiff",
  "ttf",
  "wasm",
  "wav",
  "webm",
  "webp",
  "whl",
  "woff",
  "woff2",
  "xz",
  "zip",
  "zst",
]);

const INVISIBLE =
  /[\u200B-\u200D\u2060\u2062-\u2064\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// A curly quote span stops at the next opening quote too, so a line of
// unclosed openers is read once rather than once per opener.
const QUOTED = /`[^`]*`|"[^"]*"|\u201C[^\u201C\u201D]*\u201D/gu;
const CODE_WORD = /[A-Za-z_$][\w$]{2,}/;
const LINE_BREAK = /\r\n|\r|\n/;
const BOM = String.fromCodePoint(0xfe_ff);

type FileKind = "code" | "other" | "prose";

const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

const kindOf = (extension: string): FileKind => {
  if (PROSE.has(extension)) {
    return "prose";
  }
  return CODE.has(extension) ? "code" : "other";
};

const decoder = new TextDecoder("utf-8");

/** Lead bytes whose second byte has a narrower range than 0x80 to 0xbf. */
const SECOND_LOW = new Map([
  [0xe0, 0xa0],
  [0xf0, 0x90],
]);
const SECOND_HIGH = new Map([
  [0xed, 0x9f],
  [0xf4, 0x8f],
]);

/** How many bytes a character takes from its lead byte, or 0 when the byte cannot start one. */
const charLength = (lead: number): number => {
  if (lead >= 0x01 && lead <= 0x7f) {
    return 1;
  }
  if (lead >= 0xc2 && lead <= 0xdf) {
    return 2;
  }
  if (lead >= 0xe0 && lead <= 0xef) {
    return 3;
  }
  return lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
};

/** Whether the bytes after a lead byte complete its character. */
const completes = (
  bytes: Uint8Array,
  index: number,
  length: number
): boolean => {
  const lead = bytes[index] ?? 0;
  // The second byte's range rules out overlong forms, surrogates and code points past U+10FFFF.
  const second = bytes[index + 1] ?? 0;
  if (
    second < (SECOND_LOW.get(lead) ?? 0x80) ||
    second > (SECOND_HIGH.get(lead) ?? 0xbf)
  ) {
    return false;
  }
  for (let offset = 2; offset < length; offset += 1) {
    const next = bytes[index + offset] ?? 0;
    if (next < 0x80 || next > 0xbf) {
      return false;
    }
  }
  return true;
};

/** The byte offset of the first NUL or invalid UTF-8 byte, or -1 when there is none. */
const firstOddByte = (bytes: Uint8Array): number => {
  let index = 0;
  while (index < bytes.length) {
    const length = charLength(bytes[index] ?? 0);
    if (length === 0 || (length > 1 && !completes(bytes, index, length))) {
      return index;
    }
    index += length;
  }
  return -1;
};

/** The 1-based line of a byte offset, counting line breaks as the scan splits lines. */
const lineAt = (bytes: Uint8Array, offset: number): number => {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (bytes[index] === 0x0a) {
      line += 1;
    } else if (bytes[index] === 0x0d) {
      // NULs are dropped before the split, so "\r", NULs, "\n" is one break.
      let next = index + 1;
      while (bytes[next] === 0) {
        next += 1;
      }
      line += bytes[next] === 0x0a ? 0 : 1;
    }
  }
  return line;
};

interface Decoded {
  /** The 1-based line of the first NUL or invalid byte, or null when the text is clean. */
  oddLine: number | null;
  text: string;
}

/**
 * The text of a file, or null when it is binary. Only a binary extension
 * makes a file binary, and only when its bytes are not clean text: a NUL or
 * an invalid UTF-8 byte in any other file must not hide it from the scan,
 * because interpreters and readers skip such bytes. Its text is read with the
 * NULs left out and the line of the first odd byte is reported.
 */
const decode = (bytes: Uint8Array, extension: string): Decoded | null => {
  const odd = firstOddByte(bytes);
  if (odd === -1) {
    return { oddLine: null, text: decoder.decode(bytes) };
  }
  if (BINARY.has(extension)) {
    return null;
  }
  return {
    oddLine: lineAt(bytes, odd),
    text: decoder.decode(bytes).replaceAll("\0", ""),
  };
};

const quotedSpans = (line: string): [number, number][] =>
  [...line.matchAll(QUOTED)].map((match) => [
    match.index,
    match.index + match[0].length,
  ]);

/** Whether a match sits wholly inside one span. The spans are in order and do not overlap, so a binary search finds the only candidate. */
const insideQuotes = (
  spans: readonly [number, number][],
  start: number,
  end: number
): boolean => {
  let low = 0;
  let high = spans.length - 1;
  let candidate: [number, number] | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const span = spans[middle];
    if (span !== undefined && span[0] <= start) {
      candidate = span;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return candidate !== undefined && end <= candidate[1];
};

/**
 * Code pushed off screen behind a long run of blanks, as a known campaign
 * hides loaders in config files. Only the first run that ends in text is
 * checked: its tail holds every later run's tail, so one test is enough.
 */
const hasPaddedCode = (line: string): boolean => {
  let run = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === " " || char === "\t") {
      run += 1;
      continue;
    }
    if (run >= PADDING_RUN) {
      return (
        line.length - index >= HIDDEN_TAIL && CODE_WORD.test(line.slice(index))
      );
    }
    run = 0;
  }
  return false;
};

interface Window {
  /** Whether the window ends inside the line. */
  cutEnd: boolean;
  /** Whether the window starts inside the line. */
  cutStart: boolean;
  /** Add this to an index in `text` to get the index in the line. */
  shift: number;
  text: string;
}

/**
 * A line cut into overlapping windows of at most `MAX_LINE` characters. A
 * window that starts or ends inside the line gets a NUL there, so `^` and `$`
 * in a rule match only at the line's real ends. The text holds no NUL of its
 * own, because `decode` drops them.
 */
const windowsOf = (line: string): Window[] => {
  if (line.length <= MAX_LINE) {
    return [{ cutEnd: false, cutStart: false, shift: 0, text: line }];
  }
  const windows: Window[] = [];
  for (let start = 0; start < line.length; start += MAX_LINE - WINDOW_OVERLAP) {
    const end = Math.min(start + MAX_LINE, line.length);
    windows.push({
      cutEnd: end < line.length,
      cutStart: start > 0,
      shift: start > 0 ? start - 1 : 0,
      text: `${start > 0 ? "\0" : ""}${line.slice(start, end)}${end < line.length ? "\0" : ""}`,
    });
    if (end === line.length) {
      break;
    }
  }
  return windows;
};

/** Each rule with a global copy of its pattern, made once so a line does not pay for a copy per rule. */
const SCAN_RULES = RULES.map((rule) => ({
  global: new RegExp(rule.pattern.source, `${rule.pattern.flags}g`),
  rule,
}));

interface Hit {
  group: string;
  reason: string;
  rule: string;
  severity: ScanSeverity;
}

/** Whether a match sits so close to a window's cut that only the neighbouring window can judge it. */
const nearCut = (
  { cutEnd, cutStart, text }: Window,
  match: RegExpExecArray
): boolean =>
  (cutStart && match.index < CUT_MARGIN) ||
  (cutEnd && match.index + match[0].length > text.length - CUT_MARGIN);

const hitOf = (rule: Rule, quoted: boolean): Hit => ({
  group: rule.group ?? rule.id,
  reason: quoted
    ? `${rule.reason} It is quoted, so it may be an example.`
    : rule.reason,
  rule: rule.id,
  severity: quoted ? LOWER[rule.severity] : rule.severity,
});

/**
 * A rule's hit on a line, read from every match rather than the first, so a
 * placeholder or a quoted copy early on the line cannot hide a real one later.
 * The line-wide conditions are tested once, on the first match.
 */
const ruleHit = (
  rule: Rule,
  pattern: RegExp,
  window: Window,
  spans: readonly [number, number][] | null
): Hit | null => {
  const { shift, text: line } = window;
  let quotedHit: Hit | null = null;
  let lineChecked = false;
  // An exec loop on the shared global pattern: `matchAll` would copy the
  // pattern on every call, which made a file of many short lines 7 times slower.
  pattern.lastIndex = 0;
  for (;;) {
    const match = pattern.exec(line);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: exec returns null after the last match
    if (match === null) {
      break;
    }
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
    }
    if (nearCut(window, match)) {
      continue;
    }
    if (!lineChecked) {
      if (
        !(rule.alsoNeeds?.test(line) ?? true) ||
        rule.unlessLine?.test(line)
      ) {
        return null;
      }
      lineChecked = true;
    }
    if (rule.unless?.(match)) {
      continue;
    }
    const quoted =
      spans !== null &&
      insideQuotes(
        spans,
        shift + match.index,
        shift + match.index + match[0].length
      );
    if (!quoted) {
      return hitOf(rule, false);
    }
    quotedHit ??= hitOf(rule, true);
  }
  return quotedHit;
};

/** The hits on one line, the most severe one per group. */
const lineHits = (line: string, kind: FileKind, inFence: boolean): Hit[] => {
  const readsAsCode = kind === "code" || inFence;
  // Quotes are found on the whole line, so a window edge cannot pair them wrongly.
  const spans = kind === "prose" && !inFence ? quotedSpans(line) : null;
  const byGroup = new Map<string, Hit>();
  for (const scanned of windowsOf(line)) {
    for (const { global, rule } of SCAN_RULES) {
      if (rule.scope === "code" && !readsAsCode) {
        continue;
      }
      const hit = ruleHit(rule, global, scanned, spans);
      const kept = hit && byGroup.get(hit.group);
      if (hit && !(kept && RANK[kept.severity] >= RANK[hit.severity])) {
        byGroup.set(hit.group, hit);
      }
    }
  }
  const hits = [...byGroup.values()];
  if (INVISIBLE.test(line)) {
    hits.push({
      group: "invisible_unicode",
      reason:
        "Holds invisible or direction-changing characters that can hide text.",
      rule: "invisible_unicode",
      severity: "warning",
    });
  }
  if (kind === "code" && hasPaddedCode(line)) {
    hits.push({
      group: "hidden_padded_code",
      reason:
        "Hides code after a long run of blanks, off screen in editors and diffs.",
      rule: "hidden_padded_code",
      severity: "critical",
    });
  }
  return hits;
};

/** Orders findings most severe first, then by file and line. */
export const compareFindings = (
  left: ScanFinding,
  right: ScanFinding
): number =>
  RANK[right.severity] - RANK[left.severity] ||
  (left.file < right.file ? -1 : Number(left.file > right.file)) ||
  left.line - right.line;

/** The fence a prose line opens, or null when it closes the open one; undefined when it is no fence line. */
const fenceAfter = (
  line: string,
  open: string | null
): string | null | undefined => {
  const fenceLine = FENCE.exec(line);
  if (fenceLine === null) {
    return;
  }
  const marker = fenceLine[1] ?? "";
  if (open === null) {
    return marker;
  }
  // A close uses the opener's character, at least as many, and nothing else.
  return marker.startsWith(open) && (fenceLine[2] ?? "").trim() === ""
    ? null
    : undefined;
};

/** The hits on each line of a text file, with prose fences tracked. */
const textHits = (text: string, kind: FileKind): [number, Hit][] => {
  const lines = (text.startsWith(BOM) ? text.slice(1) : text).split(LINE_BREAK);
  const hits: [number, Hit][] = [];
  let fence: string | null = null;
  for (const [index, line] of lines.entries()) {
    const next: string | null | undefined =
      kind === "prose" ? fenceAfter(line, fence) : undefined;
    if (next !== undefined) {
      fence = next;
      continue;
    }
    for (const hit of lineHits(line, kind, fence !== null)) {
      hits.push([index + 1, hit]);
    }
  }
  return hits;
};

/** The findings for one file, most severe first, at most `MAX_FINDINGS_PER_FILE`. */
export const scanFile = (file: ScanFile): ScanFinding[] => {
  const extension = extensionOf(file.path);
  const decoded = decode(file.bytes, extension);
  if (decoded === null) {
    return EXECUTABLE_BINARY.has(extension)
      ? [
          {
            file: file.path,
            line: 1,
            reason: "A compiled program, which the scan cannot read.",
            rule: "binary_executable",
            severity: "warning",
          },
        ]
      : [];
  }
  const kind = kindOf(extension);
  const findings: ScanFinding[] = textHits(decoded.text, kind).map(
    ([line, hit]) => ({
      file: file.path,
      line,
      reason: hit.reason,
      rule: hit.rule,
      severity: hit.severity,
    })
  );
  if (decoded.oddLine !== null) {
    findings.push({
      file: file.path,
      line: decoded.oddLine,
      reason:
        "Holds a NUL or invalid byte, which can hide content from a reader or a scan.",
      rule: "odd_bytes",
      severity: kind === "code" ? "critical" : "warning",
    });
  }
  return findings.sort(compareFindings).slice(0, MAX_FINDINGS_PER_FILE);
};

/** The findings for a version's files, most severe first. */
export const scanSkillFiles = (files: readonly ScanFile[]): ScanFinding[] =>
  files.flatMap(scanFile).sort(compareFindings);
