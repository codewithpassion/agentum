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
/** Longer lines (minified code) are read up to this many characters. */
const MAX_LINE = 20_000;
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

const INVISIBLE =
  /[\u200B-\u200D\u2060\u2062-\u2064\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const QUOTED = /`[^`]*`|"[^"]*"|\u201C[^\u201D]*\u201D/gu;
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

const decoder = new TextDecoder("utf-8", { fatal: true });

/** The text of a file, or null when it is not UTF-8 text. */
const textOf = (bytes: Uint8Array): string | null => {
  try {
    const text = decoder.decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
};

const quotedSpans = (line: string): [number, number][] =>
  [...line.matchAll(QUOTED)].map((match) => [
    match.index,
    match.index + match[0].length,
  ]);

const insideQuotes = (
  spans: readonly [number, number][],
  start: number,
  end: number
): boolean => spans.some(([from, to]) => start >= from && end <= to);

/** Code pushed off screen behind a long run of blanks, as a known campaign hides loaders in config files. */
const hasPaddedCode = (line: string): boolean => {
  let run = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === " " || char === "\t") {
      run += 1;
      continue;
    }
    if (run >= PADDING_RUN) {
      const tail = line.slice(index);
      if (tail.length >= HIDDEN_TAIL && CODE_WORD.test(tail)) {
        return true;
      }
    }
    run = 0;
  }
  return false;
};

interface Hit {
  group: string;
  reason: string;
  rule: string;
  severity: ScanSeverity;
}

const ruleHit = (
  rule: Rule,
  line: string,
  spans: readonly [number, number][] | null
): Hit | null => {
  const match: RegExpExecArray | null = rule.pattern.exec(line);
  if (
    !(match && (rule.alsoNeeds?.test(line) ?? true)) ||
    rule.unless?.(match, line)
  ) {
    return null;
  }
  const quoted =
    spans !== null &&
    insideQuotes(spans, match.index, match.index + match[0].length);
  return {
    group: rule.group ?? rule.id,
    reason: quoted
      ? `${rule.reason} It is quoted, so it may be an example.`
      : rule.reason,
    rule: rule.id,
    severity: quoted ? LOWER[rule.severity] : rule.severity,
  };
};

/** The hits on one line, the most severe one per group. */
const lineHits = (line: string, kind: FileKind, inFence: boolean): Hit[] => {
  const scanned = line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line;
  const readsAsCode = kind === "code" || inFence;
  const spans = kind === "prose" && !inFence ? quotedSpans(scanned) : null;
  const byGroup = new Map<string, Hit>();
  for (const rule of RULES) {
    if (rule.scope === "code" && !readsAsCode) {
      continue;
    }
    const hit = ruleHit(rule, scanned, spans);
    const kept = hit && byGroup.get(hit.group);
    if (hit && !(kept && RANK[kept.severity] >= RANK[hit.severity])) {
      byGroup.set(hit.group, hit);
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

/** The findings for one file, most severe first, at most `MAX_FINDINGS_PER_FILE`. */
export const scanFile = (file: ScanFile): ScanFinding[] => {
  const extension = extensionOf(file.path);
  const text = textOf(file.bytes);
  if (text === null) {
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
  const lines = (text.startsWith(BOM) ? text.slice(1) : text).split(LINE_BREAK);
  const findings: ScanFinding[] = [];
  let fence: string | null = null;
  for (const [index, line] of lines.entries()) {
    const fenceLine = kind === "prose" ? FENCE.exec(line) : null;
    const marker = fenceLine?.[1] ?? "";
    const opensOrCloses =
      fenceLine !== null &&
      (fence === null ||
        (marker.startsWith(fence) && (fenceLine[2] ?? "").trim() === ""));
    if (opensOrCloses) {
      fence = fence === null ? marker : null;
      continue;
    }
    for (const hit of lineHits(line, kind, fence !== null)) {
      findings.push({
        file: file.path,
        line: index + 1,
        reason: hit.reason,
        rule: hit.rule,
        severity: hit.severity,
      });
    }
  }
  return findings.sort(compareFindings).slice(0, MAX_FINDINGS_PER_FILE);
};

/** The findings for a version's files, most severe first. */
export const scanSkillFiles = (files: readonly ScanFile[]): ScanFinding[] =>
  files.flatMap(scanFile).sort(compareFindings);
