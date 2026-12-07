# HX.4 review

Status: **review clean after round 4.** Ready to merge.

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

## Round 2, commit 0c23ebf1: must-fix (fixed in round 3)

1. `scan.ts`, the `QUOTED` regex: an unclosed curly quote scans to the end of the line, so the scan is quadratic. A prose line of 20,000 opening curly quotes takes 0.67 s under V8, and a 5 MB file would take about 60 s. Fix: bound the span, for example `{0,500}`.
2. `scan.ts`, `hasPaddedCode`: it reads the whole line, not the line cut to `MAX_LINE`, and runs `CODE_WORD` on the rest of the line after every run of 200 blanks. A 2 MB line takes 10 s. Because the script tool now rescans on every call, this cost repeats on each run. Fix: cut the line first, and test only a bounded tail.
3. `scan.ts`, `MAX_LINE`: nothing past 20,000 characters on a line is scanned or reported. Code padded past that point keeps the run's secrets. Fix: scan long lines in overlapping windows, or report a finding (critical in code) for any line that was cut.
4. `scan.ts`, `decode`: a file with an extension outside `TEXT`, such as `.rst` or `.prompt`, still disappears from the scan because of one odd byte. The hard rule holds, because the sandbox runs only script extensions, but files the agent reads as instructions can hide injection. Fix: treat only known binary extensions (images, fonts, archives, wasm) as binary and read everything else, or report an "unreadable file" finding.

Round 2 nits:
- Bump `SCANNER_VERSION`, because the rules changed after 1170ac76.
- `odd_bytes` points at an earlier, valid U+FFFD instead of the bad byte.
- Only the first match on a line counts. A placeholder token earlier on a line hides a real token later on it, and in prose a quoted copy of an injection lowers a later unquoted copy on the same line.
- `delete_root_or_home` misses `rm --recursive --force /`.

## Round 3, fix commit 13438eff

All four round 2 must-fix findings and the four nits are fixed in `scan.ts`, `rules.ts` and `types.ts`:

1. `QUOTED`: a curly quote span now also stops at the next opening quote, so a line of unclosed openers is read once. Under Bun the old regex took 2.9 s on 3,000 openers. The new test takes about 2 ms.
2. `hasPaddedCode`: it checks only the first run of blanks that ends in text, because that tail holds every later tail. One pass over the line, one `CODE_WORD` test. A code line of 4,000 padding runs took 1.0 s before and about 110 ms now, most of it the windowed rule scan.
3. `MAX_LINE`: a longer line is scanned in windows of 20,000 characters that overlap by 4,000. A window cut inside the line gets a NUL at the cut, so `^` and `$` match only at the line's real ends. Quote spans are found once on the whole line, so a window edge cannot pair quotes wrongly. `hasPaddedCode` and the invisible-character check read the whole line.
4. `decode`: only a known binary extension (images, fonts, archives, media, wasm, PDF, compiled programs) makes a file binary, and only when its bytes are not clean UTF-8. Every other file is read with an `odd_bytes` finding.

Nits:
- `SCANNER_VERSION` is now `agentum-skill-scan-2`, so findings from the old scanner are not reused.
- `odd_bytes` comes from a byte-level UTF-8 check that returns the offset of the first NUL or invalid byte. The line is counted from that offset, so a U+FFFD written earlier in the text no longer moves it.
- Every match of a rule on a line is read, not just the first. A placeholder token or a quoted copy earlier on the line no longer hides a real one later. Line-wide conditions (`alsoNeeds`, and the new `unlessLine` for the two rules whose exception reads the whole line) are tested once per line, and the quote lookup is a binary search, so many matches on one line stay linear.
- `delete_root_or_home` accepts `--recursive`.

Tests: "inputs that took quadratic time before round 3" times the crafted curly-quote and padding lines plus two many-match lines, with a 500 ms bound; run against the round 2 scanner, the first two fail at 2.9 s and 1.0 s. "what round 2 missed" covers each other fix. The UTF-8 check was compared against `TextDecoder` with `fatal: true` on 20,000 random short byte strings with no mismatch.

Review of 13438eff: **must-fix**. All round 2 findings were confirmed closed, with one new problem:

1. `ruleHit` called `line.matchAll(pattern)` for every rule on every line. `matchAll` copies the pattern on each call, so a file of many short lines got about 7 times slower: 200,000 empty lines took 1.7 s under V8, against 0.25 s for 5e3b7329. At 5 MB of newlines that is about 43 s of Worker CPU per version and per script run.

Nits: the NUL at a window cut satisfies `\b` and negative look-arounds, so a benign line over 20,000 characters could get a false critical; the `WINDOW_OVERLAP` comment claimed it covered every match, though several rules use unbounded `\s+` or `\w+`; the two many-match timing tests passed against naive code too; one long line can now cost about 0.7 s per MB under V8 for the worst shapes; `odd_bytes` put a NUL inside `\r\n` on the next line.

## Round 4, fix commit 8db5e589

- `ruleHit` runs an `exec` loop on one global copy of each pattern, made once at module load, and resets `lastIndex` first. 200,000 empty lines take 0.27 s under Bun again (1.4 s for 100,000 with `matchAll`).
- A match that starts within 100 characters of a window's start cut or ends within 100 of its end cut is skipped. The neighbouring window holds it with the real text around it, because the overlap is 4,000.
- The overlap comment now says a longer match across an edge is missed.
- The many-match tests use 1 MB lines, where a per-match line test or a linear span search would take seconds. A new test times 100,000 empty lines; it fails against 13438eff at 1.4 s.
- `odd_bytes` counts a `\r`, NULs, `\n` run as one break, as the scan does.

Review of 8db5e589: **clean**. The `matchAll` slowdown is gone (200,000 empty lines: 255 ms on 5e3b7329, 1772 ms on 13438eff, 223 ms on 8db5e589, under V8), and the new tests fail on 13438eff. The hard rule is unchanged: `withheldSecretsNote` still filters on `critical`, and `scanFile` sorts before it trims.

Nits taken after the clean review: the overlap comment and the known limit now say about 3,800 characters, and the line-wide condition test uses `webhook.site` repeated over 1 MB, which a per-match `alsoNeeds` test turns into 1.5 s.

Nits left open:
- `alsoNeeds` and `unlessLine` read a whole window, and an unbounded lookahead can read past the cut margin. On a line over 20,000 characters, a secret name cut at a window edge (`$API_TOKEN` from `$API_TOKENIZER`) can raise a capture-service warning to a false critical. That withholds secrets from a benign unapproved version. It never hides a real finding.
- After an empty match, `lastIndex` steps by one code unit. No rule can match empty or uses the `u` flag. A future rule that does both could loop forever on an astral character, so step by a code point if one is added.

## Known limits to keep

These are advisory by design, and a line-based regex scan cannot close them:
- Splitting a string (`"~/.aws/" + "credentials"`) gets past the rules.
- A dump and a send on separate lines get only a warning.
- Quoting in prose lowers a finding by one level.
- An agent sees its own findings and can rewrite a version until it has no criticals.
- On a line longer than 20,000 characters, a match longer than about 3,800 characters (the 4,000-character overlap less a 100-character margin at each cut) that crosses a window edge is missed, and `alsoNeeds` and the line-wide exceptions see only one window.
- A file with a known binary extension whose bytes are not clean UTF-8 is not scanned.
- One long line is now read to its end, so its cost grows with its length. The worst shapes cost about 0.7 s per MB under V8 (about 3.5 s for a 5 MB line), the same per character as before. Round 2 stopped at 20,000 characters and missed the rest.
- On the Linux VM, the outbound credential proxy covers the whole session, not each command. So a withheld version still gets proxy credentials there, as the agent's own shell commands do.

## Steps for Dom

Once HX.4 is unblocked and merged, run `wrangler d1 migrations apply DB --remote` for staging and production. Migration `0063` adds a nullable column. Versions made before the deploy show no scan in the UI. The script tool still scans them at run time.
