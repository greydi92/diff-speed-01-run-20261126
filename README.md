[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/greydi92/diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/greydi92/diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

Join make.fun with referral code `qgn48q27`: https://make.fun/r/qgn48q27

# Diff two texts faster — a faster drop-in for makefun-diff 1.0.0

An entry for [Diff two texts faster, 27 November 2026](https://make.fun/bounty/diff-speed-01-run-20261126): `solve.js` answers every case exactly as make.fun's own makefun-diff 1.0.0 does — byte-identical patches — but in about a sixth of the CPU time.

## What it does

`run(input)` takes `{ old, new }`, two texts, and returns make.fun's own patch of the old text into the new one, as one JSON string: a header line `makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I`, then per hunk `@ os ol ns nl` and one line per covered line (`=` kept, `-` deleted, `+` inserted), with up to 3 kept lines of context around each change run and runs at most 6 kept lines apart sharing a hunk. Lines split after every `\n` only; a last line with no `\n` is a line too, written with one and followed by a `%` line. Identical texts are the header line alone.

The edit script is Myers's greedy search with make.fun's exact rule: common prefix kept, then common suffix of what is left; between them the search keeps on each diagonal the path reaching furthest into the old text, ties between a deletion and an insertion reaching the same point going to the deletion, never past either text's end, no edge-diagonal pruning, following every run of equal lines as far as it goes; the first path to reach both ends is the script.

## How it is faster

The reference spends its time allocating a path object per `(d, k)` step of the search and comparing line strings in its snakes. This entry does the same search, but:

- **Lines are interned once** — the common prefix/suffix are stripped on the raw lines first, then every distinct line body of the middle region becomes a small integer id (a line with and without its trailing newline get different ids), so all ~7 million comparisons in a case's search are single `Int32Array` compares instead of string compares. Near-identical huge texts pay almost no interning. Every middle line but the last is known to end with a newline, so its id flag is set without a per-line check; and when one side of the middle region is empty the script is forced (all insertions or all deletions), so no search runs at all.
- **The search runs on typed arrays with no allocation in the hot loop** — each level's V array is stored as `x+1` (0 meaning no path reached that diagonal, so no fill is needed) in a reusable segmented trace store (levels held back to back across segments, so growing the trace never copies and never allocates one giant array), the two edge diagonals are hoisted out of the inner loop, the inner loop runs on running pointers and is unrolled ×4 with the V loads threaded (the insertion candidate of one diagonal is the deletion candidate of the next, so one load serves two), and snakes stop on sentinel ids instead of bounds checks. The exact path is recovered afterwards by backtracking through the stored V levels, replaying the same deletion-preferred tie-break, so the script — and therefore the patch — is identical to the reference's.
- **The patch is built with plain pushes and one join**, with no per-line string concatenation.

Measured on this machine, interleaved rounds over the practice set (4 cases, ~21k–32k lines each, 9 rounds, median): **~6.2x faster than the house baseline** (~266 ms vs ~1,637 ms per set). Correctness was verified against the vendor reference on all 4 practice cases and on 3,143 fuzz cases (empty texts, single lines, no trailing newline, CRLF, huge common prefix/suffix, repeated lines, moved blocks, identical texts, one empty/one huge) with 0 mismatches, plus 11 adversarial cases (massive moved blocks, D ≈ 10k–20k, near-identical 40k-line texts, highly repetitive lines, 70k lines, empty vs 30k lines) — all byte-identical to the reference: ~2.0–7.3x faster than the baseline in steady state on the non-degenerate ones, ~255x on empty-vs-30k (the empty-side fast path), ~1.0x on near-identical 40k-line texts (no search to win on). A cold first run of the practice set in a fresh process takes ~456 ms; the full V trace is ~23–30 MB per practice case (Uint16; Int32 above 65,533 lines).

## Files

- `solve.js` — the entry: `run(input)` returns makefun-diff's patch. Dependency-free ES module.
- `main.ts` — the harness driver (the house baseline's driver, kept as-is): reads every case from `/input/cases.json`, answers each with `run`, writes `/output/answers.json`.
- `LICENSE` — MIT.

## Run it

```sh
MAKEFUN_INPUT_DIR=./practice/input MAKEFUN_OUTPUT_DIR=./out node main.ts
```

`main.ts` runs on Node 22.18 or later (Node 22 runs its TypeScript as-is).
