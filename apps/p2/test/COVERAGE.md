# What the p2 suite actually covers

Measured, not remembered. This file exists because "251 test files pass" was repeated — by me — while 63 of those files
ran no tests at all and were recorded as OK.

## Before any measurement: which node

The gate runs **node 22** (.github/workflows/p2-verify.yml); this host runs node 24. They are not the same engine for
timing-dependent code, and one recorded "Linux failure" was nothing of the kind: harness-models waited for a bound with
AbortSignal.timeout, whose timer is unref'd, so on node 22 a call waiting for a model configuration was the only pending
work, node drained the loop instead of firing the bound, and the reporter failed the test at 1.6 ms with "Promise
resolution is still pending but the event loop has already resolved". Node 24 hid it for the whole campaign.

A local measurement is a measurement on node 24 unless it says otherwise. To measure what the gate measures:

    npx -y node@22 --import ./src/source.ts --test --test-concurrency=1 --test-timeout=120000 --test-force-exit       --test-reporter=spec test/p2/<file>.test.ts

State the major with every number in this file. A "Linux only" or "CI only" failure gets this run before any diagnosis.

## Measured 2026-12-12, node 24, no Chromium on the host, browser tests off

| | files |
|---|---|
| run at least one test | **188** |
| run no tests at all | **63** |
| — because they need a browser (`test/p2/browser.ts`) | 59 |
| — because a terminal daemon is `unavailable` | 3 |
| — because they skip below node 26 | 1 |

The 63 are **not** passing. They prove nothing either way, and `scripts/test-suite.mjs` names each one under
"Ran no tests at all" so a green run cannot quietly absorb them.

## The three classes

**Browser (59 files).** `browserTests` (`test/p2/browser.ts:17`) is true only where Chromium exists at `CHROMIUM_BIN`,
`$PREFIX/lib/chromium/chrome` or `/usr/bin/chromium`. Where it does not exist the suite's browser sections are skipped.
74 files import `browser.ts`; 15 of those also carry non-browser tests, which do run. These files are **unmeasured** in
this lane and need their own job with Chromium installed and longer timeouts. Evidence they are not merely idle:
`chat-mode-ui.test.ts` fails in ~7s on Linux where Chromium exists (measured by Lain on run 48971535120, 32 files in).

**Terminal daemon (3 files).** `terminal-agent-host`, `terminal-tool`, `terminals-host` skip when the terminal daemon is
`unavailable` on the host. The un-skip path is **read from the code, not yet run**: `plugins/terminals/daemon.ts:30-38`
resolves candidates in this order — `P2_TERMINAL_DAEMON`, `daemon/target/<target>/release/pi-env`,
`daemon/target/release/pi-env` (native only), `daemon/target/debug/pi-env` (native only),
`bin/pi-env-<system>/pi-env`. `packages/env/package.json` has `build:daemon`
= `cargo build --manifest-path daemon/Cargo.toml --locked`, which produces the **debug** binary, and debug is a valid
candidate on a native machine — so on `ubuntu-latest` that one step should make all three run. It does not need
`--release`; only a non-native target does. **Nothing here has been measured yet**: no lane builds the daemon today, so
these three have never executed on any platform, and they drive a real pty.
`daemon.ts:29` throws `Terminals are not supported on Windows yet`, so the Windows column for these three will always be
empty and an empty Windows column is not a pass. Treat any lane that builds the daemon as a **new lane needing its own
baseline**, exactly like the browser lane.

**Node version (1 file).** `tui-radius.test.ts` skips when
`Number(process.versions.node.split(".")[0]) < 26`. This host runs 24 and CI pins 22, so the file has been
green-by-skip everywhere it has ever run. **One job can carry two debts:** `apps/p3` declares `node >=26.3.1` with
`src/minimum-node.ts` exiting 1 below that, and p3's own suite has never run in CI on any version — its only CI line today
is `tsc --noEmit`. A single node-26 job therefore measures p3's never-run tests *and* the p2 file that has never run above
node 24. p3 also has `pretest: build:daemon`, so that job needs the same cargo build as the terminal-daemon lane above —
which is a reason to build the daemon once in one place rather than twice.

## Reproducing this count

```bash
cd apps/p2
node scripts/test-suite.mjs --jobs=4 --tsv=/tmp/run.tsv
# every file with n=p=0 f=0 in the TSV ran no tests
```

The runner passes `P2_BROWSER_TESTS=0` to every child so that the lane means the same thing on every OS, rather than
depending on which host happens to have Chromium.

## The browser suite, measured 2026-12-12 on Windows with the system Chrome (`CHROMIUM_BIN`), `--jobs=2`

Run for the first time, because until today this host had no Chromium and these files silently ran nothing.

| | files | OK | FAIL | test time | wall |
|---|---|---|---|---|---|
| browser-only (ran nothing without a browser) | 59 | 34 | **25** | 1815s | 916s |
| mixed (browser + non-browser tests) | 14 | 8 | 6 | 274s | 169s |

Wall per file: median 16s, max 162s, two files over 120s (`ui-command-menu-workspace` 162s,
`ui-sidebar` 148s). **25 of 59 browser files fail on first contact** — the suite has never been run on this host, so
this is unmeasured debt being measured for the first time, not a regression.

**The 14 mixed files do not need splitting.** Nine of them ran more tests with a browser than without (e.g.
`telemetry-traces` 3 → 5 passed, `web-protocol-mismatch` 1 → 3), and the other five kept their non-browser passes while
gaining a failing browser test. So one invocation with `P2_BROWSER_TESTS=1` carries both modes; the reason to keep the
browser lane separate is wall time and a separate baseline, not mechanics.

Reproduce:

```bash
cd apps/p2
CHROMIUM_BIN=/path/to/chrome node scripts/test-suite.mjs --browser --jobs=2 --tsv=/tmp/browser.tsv
```

**Not measured, and not going to be guessed:** Chromium install wall time on `ubuntu-latest`. This host already had
Chrome; there is no Linux here to time an install on. That number decides whether the browser lane fits inside a job
ceiling, and it has to come from a Linux runner.
