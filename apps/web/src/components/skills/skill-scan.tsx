import { Badge } from "#/components/ui/badge.tsx";
import {
  findingPlace,
  type ScanFindings,
  scanSummary,
} from "./skills-logic.ts";

type Finding = NonNullable<ScanFindings>[number];

const SEVERITY_VARIANT: Record<
  Finding["severity"],
  "destructive" | "outline" | "secondary"
> = {
  critical: "destructive",
  info: "outline",
  warning: "secondary",
};

const SEVERITY_LABEL: Record<Finding["severity"], string> = {
  critical: "Critical",
  info: "Note",
  warning: "Warning",
};

/**
 * What the content scan found in a skill version, most severe first. Advisory:
 * it never blocks approval. Shows nothing for a version made before the scan.
 * `limit` keeps a card short; the skill's History shows the full list.
 */
export function SkillScanFindings({
  findings,
  limit,
}: {
  findings: ScanFindings;
  limit?: number;
}) {
  const summary = scanSummary(findings);
  if (findings === null || summary === null) {
    return null;
  }
  const shown = limit === undefined ? findings : findings.slice(0, limit);
  const hidden = findings.length - shown.length;
  return (
    <section className="flex flex-col gap-1.5 text-sm" data-testid="skill-scan">
      <p className="font-medium">{summary}</p>
      {shown.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {shown.map((finding) => (
            <li
              className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
              data-testid="skill-scan-finding"
              key={`${finding.file}:${finding.line}:${finding.rule}`}
            >
              <Badge variant={SEVERITY_VARIANT[finding.severity]}>
                {SEVERITY_LABEL[finding.severity]}
              </Badge>
              <span className="break-all font-mono text-xs">
                {findingPlace(finding)}
              </span>
              <span className="text-muted-foreground">{finding.reason}</span>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 ? (
        <p className="text-muted-foreground text-xs">
          {hidden} more in the skill's History.
        </p>
      ) : null}
      <p className="text-muted-foreground text-xs">
        The scan is advisory. It never blocks approval.
      </p>
    </section>
  );
}
