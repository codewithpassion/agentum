export const SCAN_SEVERITIES = ["info", "warning", "critical"] as const;
export type ScanSeverity = (typeof SCAN_SEVERITIES)[number];

/** Changes whenever a rule changes, so findings from an older scanner are not reused for new versions. */
export const SCANNER_VERSION = "agentum-skill-scan-2";

/** One thing the scan found. Advisory: a finding never blocks approval or publication. */
export interface ScanFinding {
  /** Path of the file inside the skill, as the version stores it. */
  file: string;
  /** 1-based line. */
  line: number;
  reason: string;
  rule: string;
  severity: ScanSeverity;
}

/** One file to scan, path relative to the skill folder. */
export interface ScanFile {
  bytes: Uint8Array;
  path: string;
}

/** Which files a rule reads. Prose rules also read prose files' fenced code. */
export type RuleScope = "any" | "code";

export interface Rule {
  /** The line must also match this, anywhere. */
  alsoNeeds?: RegExp;
  /** Rules in a group report once per line: the most severe one that matched. */
  group?: string;
  id: string;
  pattern: RegExp;
  reason: string;
  scope?: RuleScope;
  severity: ScanSeverity;
  /** Drops a match the pattern alone cannot rule out. It sees only the match, so it stays cheap on a line with many matches. */
  unless?: (match: RegExpExecArray) => boolean;
  /** Drops every match on a line that also matches this, anywhere. */
  unlessLine?: RegExp;
}
