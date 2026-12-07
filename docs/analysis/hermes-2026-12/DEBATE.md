# Debate brief: what Agentum must take from Hermes

Three models (Claude Opus, Gemini Neon, GPT Sol) each wrote a comparison of Hermes Agent v0.23.6 and Agentum. Their reports were merged into `report.md` in this folder. Now the three of you argue over which features Agentum **absolutely should** add.

Folder: `/home/roboto/.t3/worktrees/agentum/t3-0988aed2-bfa92642f00972f2/docs/analysis/hermes-2026-12/`
Hermes checkout (read-only): `/home/roboto/devel/third-party/hermes-agent` at `v0.23.6`.
Agentum checkout (read-only except your output file): `/home/roboto/.t3/worktrees/agentum/t3-0988aed2-bfa92642f00972f2`.

## Round 1: your position

Read `report.md`, then your own phase-1 report, then the two other phase-1 reports (`opus.md`, `gemini-neon.md`, `gpt-sol.md`). Check code where you doubt a claim. Then write your position to `round1-{MODEL}.md`:

```
# Round 1: {MODEL}

## Must add (at most 5, ranked)
For each: the candidate number from report.md (or "new"), one paragraph on why Agentum's users need it now, the smallest version worth building, and the risk if we skip it.

## Should not be on the must list
Candidates from report.md that others may push but you think are overrated, too costly, or wrong for Agentum. Say why, concretely.

## Errors in report.md
Any claim you checked and found wrong, with path:line.
```

Be opinionated. "All of them matter" is not a position. Cite code (`path:line`) for any factual claim. Plain prose, active voice, no em dashes. Do not edit any other file. Do not commit. Reply with the output path and your ranked list in one line each.

## Round 2: rebuttal

(Only when your task says round 2.) Read the other two `round1-*.md` files and your own. Write `round2-{MODEL}.md`:

```
# Round 2: {MODEL}

## Concessions
Points from the others that changed your mind, and how.

## Rebuttals
Points you still reject, with evidence.

## Final must list (at most 5, ranked)
One line each, with the candidate number.
```
