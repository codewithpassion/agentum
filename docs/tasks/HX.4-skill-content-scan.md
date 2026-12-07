---
id: HX.4
title: "Advisory content scan of skill versions"
milestone: HX
size: M
status: done
depends_on: []
branch: null
lane: skills
executor: claude
---

From the Hermes comparison (`docs/analysis/hermes-2026-12/report.md`, consensus item 3). Agentum checks a skill version's paths, file count and size, nothing about content. Hermes scans every install with `tools/skills_guard.py` (`skills-guard-v16`, MIT licence, in `~/devel/third-party/hermes-agent`) for prompt injection, credential reads, exfiltration and edits to agent config files.

## Scope

1. A pure TypeScript scanner in `packages/services` (its own module, no Worker or database imports) that takes a version's files and returns findings: rule id, severity (`info`, `warning`, `critical`), file, line and a short reason. Port the useful rule ideas from Hermes's `skills_guard.py` and `approval/threat_patterns.py`, rewritten in TypeScript. Hermes is MIT; credit it in a comment at the top of the rules file. Keep false positives low: a skill that documents a security topic should mostly get `info` or `warning`, not `critical`.
2. Scan every new version: agent `create_skill` and `commit_skill` proposals, GitHub imports and upstream updates, `.skill` archive imports, and person publications (which skip approval). Prefer computing findings at version creation and storing them with the version. If you can avoid a schema change cleanly (for example findings computed on read from the stored tree, fast enough), do that instead and say why in the review file.
3. Findings are advisory. They never block approval or publication. Show them where a person decides: the skill approval card in Needs you and the skill version view in the web app, and a one-line count on the Slack approval card if one exists for skills.
4. One hard rule. `run_skill_script` (`apps/web/src/server/skill-scripts/run-skill-script.ts`) can run an unapproved version with the run's granted secrets. When that version has any `critical` finding, run it with no secrets and say so in the tool result.

## Rules

- If this task needs a migration and `git merge main` brings a conflicting one (HX.2 also adds one), drop yours, regenerate it on top, and rerun the db tests.

## Check

- Scanner unit tests: each rule with a positive and a negative case, a security-docs skill that must not get `critical`.
- Tests that each creation path stores or shows findings, and that the test tool drops secrets for a critical unapproved version but keeps them for an approved one.
- `bun run check`, `bun run test` and `bun run build` pass.

## Log
- 2026-12-08: added by controller from the Hermes comparison debate.
- 2026-12-08: dispatched to an Opus agent.
- 2026-12-08: blocked after two must-fix rounds (regex blowups, unscanned long lines, odd-byte files); a third agent fixed them, clean after review round 4. Merged at 388bc1fd, migration renumbered to 0065.
