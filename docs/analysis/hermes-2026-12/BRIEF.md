# Brief: Agentum vs Hermes Agent feature comparison (phase 1)

You are one of three independent analysts (Claude Opus, Gemini Neon, GPT Sol). Each writes a separate report. You will not see the others' work in this phase.

## Goal

Compare what Agentum offers today with what the latest release of Hermes Agent offers, and list what Agentum should copy from Hermes.

## Checkouts

- Hermes Agent (Nous Research, Python): `/home/roboto/devel/third-party/hermes-agent`, tag `v0.23.6`, commit `a6d60eda2aa6d0bf59189a79647ca8e35600a141` (1 Dec 2026). Read-only.
- Agentum: `/home/roboto/.t3/worktrees/agentum/t3-0988aed2-bfa92642f00972f2`. A multi-tenant agent platform: TanStack Start web app on Cloudflare Workers with D1 (`apps/web`), business logic in `packages/services`, data in `packages/db`, a Rust machine client that runs agents on user machines (`apps/agentum`), A2A (`packages/a2a`), MCP (`packages/mcp`). Read `CLAUDE.md` at the root first. `docs/analysis/openclaw.md` and `docs/analysis/bruce.md` are earlier comparisons in the house style.

## Focus areas (cover all five, in this order)

1. Management of subagents: spawning, delegation, parallelism, isolation, limits, result handoff, cancellation, visibility to the user.
2. Memory: what is remembered, where, who writes it (agent, user, background process), retrieval, scoping (per user, per agent, per workspace), editing and forgetting.
3. Session and context management: session storage, resume, compaction or summarisation, context window handling, search across past sessions, branching.
4. Skills: format, discovery, loading, authoring by the agent itself, versioning, sharing, a hub or catalog, approval.
5. User interactivity across channels: web, Slack, WhatsApp, and any others Hermes has (Telegram, Discord, Signal, email, voice, CLI/TUI). Cover approvals, interrupts, streaming, attachments, identity mapping between channels.

After those five, add a short section on anything else in Hermes that is clearly worth copying (for example cron/scheduling, tool approval, sandboxed terminals, plugins), but keep it short.

## Rules

- Hermes is read-only. Do not install it, run it, or edit it. Do not edit Agentum except your own output file. Do not commit.
- Every factual claim about either system needs a `path:line` citation (Hermes paths relative to the Hermes root, Agentum paths relative to the Agentum root). If you cannot read the Hermes checkout, stop and say so. Do not answer from memory of Hermes.
- For Agentum, separate shipped code from specs. Files in `docs/` (for example `docs/v3/subagents.md`, `docs/v4/memory-format.md`, `docs/v4/build-plan.md`) describe intent, not proof. Mark every Agentum capability as **shipped** (code exists and is wired up, cite the code), **planned** (spec or task file only, cite the doc), or **absent**.
- Hermes is a single-operator Python daemon. Agentum is multi-tenant (Clerk organisations as workspaces), runs on Workers plus a Rust client on user machines, and has authorization rules in `CLAUDE.md`. Judge fit against that.

## Output

Write your report to `/home/roboto/.t3/worktrees/agentum/t3-0988aed2-bfa92642f00972f2/docs/analysis/hermes-2026-12/{MODEL}.md` using exactly this template:

```
# Hermes vs Agentum: {MODEL}

Hermes: v0.23.6 (a6d60eda). Agentum: <git rev-parse --short HEAD>.

## Summary
<5-10 sentences: where Hermes is ahead, where Agentum is ahead.>

## 1. Subagents
### Hermes
### Agentum (shipped / planned / absent)
### Gap

## 2. Memory
(same three subsections)

## 3. Sessions and context
## 4. Skills
## 5. Channels and interactivity
## 6. Other things worth copying

## Candidates to copy
| # | Feature | Hermes evidence | Agentum today | Value (H/M/L) | Fit (H/M/L) | Effort (S/M/L/XL) | Notes |

## Things Agentum should NOT copy
<with reasons>
```

Value is how much Agentum users would gain. Fit is how well it maps onto multi-tenant Workers plus the Rust client and the CLAUDE.md authorization rules. Effort is rough build size.

Write plain prose: active voice, short sentences, no em dashes, no marketing words. When done, reply with the output path and a 5-line summary.
