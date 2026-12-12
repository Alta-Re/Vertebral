# Verification gates — what each one actually executes

Every gate below was believed to be wider than it is. This file exists because four separate instruments in one
project-week reported "fine" while covering a fraction of what their names implied.

**The class is ASSUMED COVERAGE:** a gate whose *name* promises a scope that its *command* does not execute. The failure
is never a broken gate — every gate here works exactly as written. The failure is that nobody read the command.

Rule adopted from this: a gate result is only quotable together with the scope of the command that produced it, and a
subset floor is never accepted alone (it is paired with a full-suite name diff against the previous commit).

| Gate | What it ACTUALLY executes | Scope | What it provably CANNOT see |
|---|---|---|---|
| `.husky/pre-commit` | `scripts/check-lockfile-commit.mjs`, then `npm run check` (below); conditionally `npm --prefix apps/p2 run check` (only if `apps/p2` exists and a `packages/*`/`package.json`/tsconfig file is staged) and `npm run check:browser-smoke` (only if a `packages/ai/*` or `packages/web-ui/*` or lockfile file is staged) | staged-file-triggered, still whole-project checks | **Any test outcome. It runs zero vitest.** A tree with 415 failing tests commits cleanly. This is not a defect in the hook; it is the hook's job description, and it was read as "the tree is fine". |
| `npm run check` | `biome-check --write`, `check:pinned-deps`, `check:runtime-deps`, `check:ts-imports`, `check:entry-graphs`, `check:install-lock:coding-agent`, root `tsc --noEmit`, examples `tsc --noEmit`, `check:browser-smoke` | static: formatting, dependency pins, import graph, entry graph, types, browser smoke | Runtime behaviour, test outcomes, and **reachability**: a function that nothing calls type-checks perfectly. `add-only holds` was reported from symbol presence on a tree where the paths were dead. |
| root `tsc --noEmit` | TypeScript over `scripts/*`, `packages/*/src/**/*`, **`packages/*/test/**/*`**, `packages/ai/catalog/**/*`, examples | source **and** tests type-check | Whether a test asserts anything, whether its assertion is meaningful, or whether behaviour changed inside a passing test. Proof of the blind spot: at the flip tree `tsc` exited 0 while 415 tests were failing. |
| examples `tsc --noEmit` | `packages/coding-agent/examples/**/*` (excludes `examples/extensions/**`) | examples only | Everything else. Its own value is narrow: it caught `writer.ts(355,17) TS2339 onmessage` that root `tsc` missed because `lib` differed. |
| **G3 name diff** | Two vitest JSON runs compared **by test name**: `relative file > ancestors… > title`, flat separator normalisation, one known `test.each` collision | every test the run collects | Anything inside a passing test: weakened assertions, a test that stops exercising the product but still passes, a `skip`, an empty body. Also blind to behaviour of code no test names. **Its only question is "did a name change state", and that is exactly what it should be trusted for.** |
| floor file (`09_output/G0/agent-session-floor-post-2a.txt`) | A list of expected-green names, hand-maintained | `test/agent-session*` only — 62 names out of 388 test files | Everything outside its glob. It answered "did my chosen names survive" while the tree broke in 76 files. **Deprecated as a standalone gate.** Never accepted alone again. |

## The four instances

1. **Probe compared the mirror to itself** — shared state between probe and subject, so the comparison could not fail
   for the right reason.
2. **Floor file covered a sixth of the suite** — 62 names in `test/agent-session*`; 363 new failures lived outside it.
3. **Pre-commit hooks green on a tree with 66 red tests** — the hook runs no tests at all.
4. **"Add-only holds" reported from symbol presence** — `_runAutoCompaction`, `retryAttempt`, `maxRetries` existed with
   no callers. A definition is not a path. Retracted in the register.
5. **"REAL-DEFECT: 0" reported from a bucket count over test bodies** — 350 new reds were classified into buckets from
   their extracted bodies, no bucket was labelled a real defect, and the verdict "nothing here is a wrong result" was
   issued. Reading the implementation then showed the flip had broken live behaviour that was green at G3:
   `before_agent_start` was never emitted, so MCP direct servers stopped connecting on the first prompt;
   `setThinkingLevel`/`cycleModel` and `--tools`/`tool_search` activation never reached the provider request; idle
   `steer`/`followUp` returned RPC errors; extensions received no lifecycle events. The "0" was true only of the narrower
   question "does any red test body prove a wrong result".
   **A bucket count over test bodies cannot certify product health. Reading the implementation is part of the gate, not a
   bonus** — and a defect found by reading while the suite stayed silent (the `switchSession` teardown-before-create path,
   zero coverage) is the strongest evidence of that.

## Instances 6-8, recorded 2026-12-12

6. **`apps/p3` has never run a test in CI, on any version.** `grep apps/p3 .github/workflows/*.yml` returns exactly one
   line: `(cd apps/p3 && npx --no-install tsc --noEmit)`. `tsc` does not execute the code. The app's own
   `src/minimum-node.ts` guards a floor of `26.3.1` at startup, and every CI job pins node 22, so p3 could not have run
   there even if a job had asked it to — measured on a node 24 host: `p3: needs Node 26.3.1 or newer; this is Node
   24.17.0`, exit 1. **A test script in a `package.json` is not a test lane.** The floor is correct and intentional;
   the coverage is a hole.

7. **`apps/p2`'s "251 test files" contains 63 files that assert nothing.** Measured with browser tests forced off, 63 of
   251 files report `n=p=0 f=0`: 59 need Chromium (`test/p2/browser.ts`), 3 need a terminal daemon, 1 skips below node
   26. Their `OK` was a skip, and every "251 files green" quoted before 2026-12-12 counted them. The runner now prints
   each one under **"Ran no tests at all"**, and `apps/p2/test/COVERAGE.md` records the split. **A file that ran nothing
   is not a passing file**, and a suite total that includes them is not a coverage number.

8. **A known-failing list that matches by name or by count can still hide a swap.** The baseline first compared names
   (a listed file that grew a new failing test read as known), then counts (a file that swapped one failure for another
   of the same size read as known). It now records the failing test **names** per file. The lesson is general: an
   allowlist is only as strong as the identity it compares, and every step of widening it was found by trying to break
   it rather than by watching it pass.

9. **A gate that is cancelled is a gate that never reported.** `ci.yml` carried workflow-level
   `concurrency: group: ci-${{ github.ref }}, cancel-in-progress: true`, so any push to `main` killed the run in
   flight. The pooled p2 lane needs about 17 minutes. Three consecutive Linux runs were therefore cancelled at 2m17s and
   **no per-file Linux measurement of the suite exists**. The instrument was fine; it was never allowed to finish, and the
   iteration cadence of the person watching it became the effective scope limit. Fix: concurrency moved to job level, with
   the slow lane marked `cancel-in-progress: false` — a stale result that exists beats a fresh run that never does.

## Instance 11, recorded 2026-12-12: a bound is not a duration

The first Linux browser measurement put **thirteen** files at exactly 60000ms — the per-test bound — and every one of them
would have been written into the browser baseline as `f=1`. Windows has no single test at that bound, so this was a
Linux-specific population, and a baseline that records a timeout teaches the next reader that the timeout is the behaviour:
the file becomes "known failing" for a reason nobody can reproduce, and the person who later fixes it is told their fix is a
regression.

The class is machine-distinguishable — node prints `test timed out after Nms` and counts the casualties in
`cancelled N` — so the runner now gives it its own verdict (`TIMED OUT AT THE PER-TEST BOUND`), never credits it as an
improvement, and **excludes it from `--write-baseline` with a printed count of what it excluded**. The browser lane's
per-test bound went to 300000ms so those files get a real measurement instead of a second timestamp.

Verified by forcing the bound to 500ms on a browser file: the class was reported, zero baseline rows were written,
"Excluded 1 file(s) that hit the per-test bound" appeared, and the file still counted as a failure for gating.

**What a pass at a higher bound does and does not prove.** If a file that hit 60000ms comes back OK at 300000ms, that
proves it needs **between 60 and 300 seconds on that runner**. It does **not** prove the bound was manufacturing a failure,
because nobody has run it unbounded. Say the measured thing — "these files need more than 60 seconds on Linux" — and leave
the unbounded claim alone until someone runs it. Lain caught this framing on 2026-12-12 while the re-measurement was in
flight, and the distinction is the whole point of the instance: the number a bound yields is a bound, and a pass at a
looser bound is still a number produced by a bound.

**The rule.** A test that dies at the bound measures the bound. Raise the bound and re-measure before recording anything, and
never let a bound-reached row into a baseline — a hard limit is a property of the instrument, and the instrument is not
allowed to become the product's known behaviour.

## Standing countermeasures

- **Mutation first.** No instrument counts until it has been shown to FAIL on the defect it exists to catch.
- **A lane meeting a new platform has no baseline there.** It must be able to run and report without failing on unknown
  debt or passing as if it had verified something. `--bootstrap` prints every file a gating run would reject and exits 0,
  and says so on its own output line. The alternative — shipping a gating lane whose baseline was measured on another OS —
  produces a red job nobody can distinguish from a real regression. Recorded when the browser lane was added on
  2026-12-12 ahead of its first Linux measurement.
- **Never bypass the product path.** An instrument that opens raw storage where it claims to test the host is a forged
  instrument, even when it passes.
- **Measure the scope, don't read the name.** Quote the command with the result.
- **A green that cannot fail is not evidence.** Vacuous passes are registered by name as *not fixed*.
- **Author never accepts their own instrument.** A tool shipped by the party under audit confirms nothing.
- **A floor is a pair**: file + full-suite name diff at the same commit, reported together.

