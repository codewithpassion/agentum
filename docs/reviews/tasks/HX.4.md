# HX.4 review

Status: **blocked** after two must-fix rounds, as the brief requires. The open findings are listed below. Nothing is merged with main yet.

## What was built

- A pure TypeScript scanner in `packages/services/src/skill-scan/`. It holds `rules.ts`, with the Hermes MIT credit at the top, plus `scan.ts` and `types.ts`. It imports nothing from the database or the Worker. It reports a rule id, a severity (`info`, `warning`, `critical`), the file, the line and a fixed reason. It never stores the matched text, so a token it finds is not echoed back.
- Every new version is scanned in the store's `publish`. That covers agent `create_skill` and `commit_skill` proposals, person commits, GitHub imports and upstream updates, `.skill` archives, dream proposals, reverts and the library migration. The findings are stored in a new `skill_versions.scan` column (migration `0063`). An unchanged file reuses its base version's findings when the same scanner made them.
- Why a schema change rather than scanning on read: the Needs you rail polls `skillStore.proposals`, and scanning on read would fetch every blob of every pending proposal on each poll.
- The findings appear in the Needs you skill card (top three) and in the skill History: a count on each version, and the full list in the review panel. There is no Slack approval card for skills, so there was nothing to add a count to.
- `run_skill_script` runs an unapproved version that has a critical finding with no env secrets and no proxy, and says so in the tool result. It rescans the files it runs instead of trusting the stored scan.

## Round 1, commit 1170ac76: must-fix

1. Two rules could backtrack catastrophically under V8: the `rm` flag loop and the `sed` branch. Fixed in 0c23ebf1. Every open-ended span is now bounded, and a test runs crafted lines through each rule.
2. One NUL byte or invalid UTF-8 byte hid a text file from the scan. Fixed in 0c23ebf1 for the listed text extensions, which now also get an `odd_bytes` finding.

Nits taken in 0c23ebf1:
- A whole-environment dump on a line that also makes a network call is now critical (`env_dump_sent`).
- The script tool always rescans the files it runs.

## Round 2, commit 0c23ebf1: must-fix (open)

1. `scan.ts`, the `QUOTED` regex: an unclosed curly quote scans to the end of the line, so the scan is quadratic. A prose line of 20,000 opening curly quotes takes 0.67 s under V8, and a 5 MB file would take about 60 s. Fix: bound the span, for example `{0,500}`.
2. `scan.ts`, `hasPaddedCode`: it reads the whole line, not the line cut to `MAX_LINE`, and runs `CODE_WORD` on the rest of the line after every run of 200 blanks. A 2 MB line takes 10 s. Because the script tool now rescans on every call, this cost repeats on each run. Fix: cut the line first, and test only a bounded tail.
3. `scan.ts`, `MAX_LINE`: nothing past 20,000 characters on a line is scanned or reported. Code padded past that point keeps the run's secrets. Fix: scan long lines in overlapping windows, or report a finding (critical in code) for any line that was cut.
4. `scan.ts`, `decode`: a file with an extension outside `TEXT`, such as `.rst` or `.prompt`, still disappears from the scan because of one odd byte. The hard rule holds, because the sandbox runs only script extensions, but files the agent reads as instructions can hide injection. Fix: treat only known binary extensions (images, fonts, archives, wasm) as binary and read everything else, or report an "unreadable file" finding.

Round 2 nits:
- Bump `SCANNER_VERSION`, because the rules changed after 1170ac76.
- `odd_bytes` points at an earlier, valid U+FFFD instead of the bad byte.
- Only the first match on a line counts. A placeholder token earlier on a line hides a real token later on it, and in prose a quoted copy of an injection lowers a later unquoted copy on the same line.
- `delete_root_or_home` misses `rm --recursive --force /`.

## Known limits to keep

These are advisory by design, and a line-based regex scan cannot close them:
- Splitting a string (`"~/.aws/" + "credentials"`) gets past the rules.
- A dump and a send on separate lines get only a warning.
- Quoting in prose lowers a finding by one level.
- An agent sees its own findings and can rewrite a version until it has no criticals.
- On the Linux VM, the outbound credential proxy covers the whole session, not each command. So a withheld version still gets proxy credentials there, as the agent's own shell commands do.

## Steps for Dom

Once HX.4 is unblocked and merged, run `wrangler d1 migrations apply DB --remote` for staging and production. Migration `0063` adds a nullable column. Versions made before the deploy show no scan in the UI. The script tool still scans them at run time.
