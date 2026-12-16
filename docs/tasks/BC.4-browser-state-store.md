---
id: BC.4
title: "Saved browser state store, captures and the browser tick jobs"
milestone: BC
size: M
status: done
depends_on: [BC.1]
branch: task/BC.4-browser-state-store
lane: services-browser-state
executor: codex
---

Spec: `docs/v4/browser-control.md`, sections "Saved browser state" (Whose login, Visited origins, Encryption, Versions, Rotation, Lifetime, Tests) and "Destination policy and data" (Captures), plus open item 11. It wins over anything else.

## Scope
Fill the BC.1 stubs in `packages/services/src/browser/browser-state*.ts` and `captures*.ts`:
- Envelope encryption with a fresh data key per save, AD `[workspaceId, "browser_states", rowId, String(version)]`, wrapped by `encryptSecret`; a key fingerprint helper in `crypto.ts` so a caller knows which key unwrapped a value.
- Versions: pending insert, put, conditional promote on generation and expected pending version, current and previous kept, Forget bumps generation, reads try current then previous, delete only when both fail authentication, transient errors answer `session_lost`.
- Rotation: rewrap current and previous data keys and `origins_enc` (override, open item 11) when a call extends `expires_at` and the fingerprint is the previous key's. Bound `origins_enc` to 512 origins; beyond it the oldest drop and count in `trimmed`.
- Expiry refused on every read. Tick job in `apps/web/src/server/tick/registry.ts` and `tick/jobs.ts`: delete expired states, versions, objects and captures, pending versions older than an hour, orphan R2 objects; queue machine tombstones through an injected port.
- Captures: write to `BROWSER_STATE` under `captures/`, `browser_captures` row with 24-hour expiry, an authorized route for members who can read the conversation, "Keep" copying into the library at `agents/<slug>/browser-captures/<file>`.

## Check
The unit tests the spec's "Tests" paragraph lists under "Unit" (round trip, tampered ciphertext, wrong row, replayed version, wrong-version wrapped key, rewrap of current and previous and origins, 8 MiB cap handling at the store boundary, crash before and after promotion, Forget racing a save, previous-version fallback, transient error keeps the state, expiry on read with the cron off), plus capture expiry on read and Keep. `bun run check`, `bun run test`.

## Log
- 16 Dec 2026: dispatched
- 17 Dec 2026: Opus review, 2 must-fix fixed (rotation blocking open, generation reset after Forget). Merged 6a44fa0d. Open nits: tombstone queue not wired in compose/tick (BC.7), sweep starvation, promote overwrites trimmed.
