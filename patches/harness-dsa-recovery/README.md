# DSA Recovery Patch Series (`VER-DSA-RECOVERY-001`)

Ordered, repository-owned unified diffs for `pi-durable-subagents@1.8.1` addressing single-writer admission, torn interior journals, duplicate slot holds, Windows fence scan timeouts, derived event-log interior CRC failover, RPC handshake/progress observability, and orchestrator startup crash-loop visibility.

## Baseline and prerequisites

- **Package:** `pi-durable-subagents@1.8.1` at `<agent-dir>/vendor/pi-durable-subagents` (upstream: [purboo/pi-durable-subagents](https://github.com/purboo/pi-durable-subagents), MIT).
- **Required baseline:** Installed `pi-durable-subagents@1.8.1` **plus** the four machine-local vendor patches recorded in its `PATCH_NOTES.md` (`durable-session.patch`, `worker-agent-dir.patch`, `win32-longpaths-worktree.patch`, `journal-cache-recovery.patch`) **plus** the repo-owned Windows console-hiding patch [`patches/harness-windows-hide/durable-subagents-1.8.1-winhide.patch`](../harness-windows-hide/durable-subagents-1.8.1-winhide.patch).
- Apply `node scripts/apply-harness-patches.mjs` before applying this series. `scripts/apply-dsa-recovery-patches.mjs` verifies that `durable-subagents-1.8.1-winhide.patch` is already applied and leaves all `winhide` hunks intact so `node scripts/apply-harness-patches.mjs --check` continues to pass afterward.

## Apply order and patch rationales

Apply strictly in numerical order (`01` through `06`):

1. **`01-single-writer-and-journal-guard.patch` (BUG-001 — lock-loss watchdog and pre-write journal guard):**
   Extends `OsLock.tryAcquire()` (`dist/platform/lock.js`) to expose `alive()`, `lost`, and helper `pid`, and wires a per-process writer `authority` in `dist/orchestrator/main.js` and `dist/orchestrator/store.js`. If the OS lock helper dies prematurely, the orchestrator revokes writer authority, aborts its loop without writing further records, and shuts down cleanly. In `dist/kernel/journal.js`, `openHandle().append()` verifies both `authority.alive()` and `fstatIdentitySync(target.fd)` (`dev`, `ino`, `size`) immediately before `writeAt(target, bytes, size)`, failing closed with `JournalOwnershipError` instead of interleaving bytes at a stale offset.

2. **`02-per-wid-quarantine-and-startup-status.patch` (BUG-001 per-WID quarantine + BUG-008 startup crash-loop visibility):**
   Isolates interior workflow-journal corruption per workflow ID during `Store.recover()` (`dist/orchestrator/store.js`) by preserving the corrupt file untouched on disk, appending an idempotent `wf-quarantined` ledger entry, refusing dispatch (`send`, `revise`, `stop`, `resume`) against quarantined workflows in `dist/orchestrator/engine.js` (while permitting explicit named `prune` or offline repair + restart unquarantine), and keeping global orchestrator-ledger corruption strictly fail-closed. Folds consecutive startup error exits (`startupFailures`) and `quarantined` WIDs in `dist/orchestrator/ledger.js` and `dist/orchestrator/reader-ledger.js` (checkpoint v2), surfaces startup failures, `queuedNotAdmitted`, and quarantined workflows in ledger-only `statusView`/`statusBrief`/`statusDetail` (`dist/orchestrator/snapshot.js`), skips quarantined WIDs in `dist/agent/main/snapshots.js`, and adds bounded exponential backoff for background starters (`dist/agent/main.js`, `dist/cli/control.js`) while keeping explicit user actions immediate.

3. **`03-slot-reconciliation-and-idempotent-hold.patch` (BUG-002 — orphan-hold reconciliation and single-hold admission):**
   Adds cross-journal orphan-hold reconciliation in `dist/orchestrator/executor/index.js` (`finishRecovery()` and single-workflow `recover()`), fencing and releasing ledger holds whose workflow is pruned, settled-lazy, missing `JT.exec`, or already fenced/sealed while conserving holds for quarantined WIDs and retrying failed orphan fences on sweep. Introduces an idempotent `ensureHold(pool, exec)` guard across both local (`admitLocal`) and external router (`proceed`) admission paths so a single `exec` can hold at most one non-reserved slot per pool and never admits a duplicate slot while an earlier orphan fence is failing.

4. **`04-windows-fence-scan-bounds-and-sweep-shutdown.patch` (BUG-005 — bounded Windows fence scans and shutdown sweep guard):**
   Bounds default Windows `winProcessRows()` scans to 8 s (`WIN_PROCESS_ROWS_TIMEOUT_MS` in `dist/platform/windows.js`), isolates `{ fresh: true }` fence scans in `dist/platform/proctable.js` so they never queue behind a stalled non-fresh observer scan, and propagates per-scan `AbortSignal` and timeout budgets from `Containment.fence()` (`dist/platform/containment.js`) so a single hung scan aborts and retries within the 15 s fence deadline without relaxing C2/C3 fail-closed invariants. Guards sweep and fence hooks (`dist/orchestrator/executor/sweep.js`, `dist/orchestrator/executor/index.js`) against `closed || journal.closed` so in-flight sweeps never throw `Journal closed` during shutdown or prune.

5. **`05-event-log-interior-crc-failover.patch` (BUG-006 — derived event-log interior CRC failover):**
   Makes `EventLog.compact()` (`dist/events/log.js`) fail closed with `LogCorrupt` (and mark the writer broken without rewriting over the file) whenever an interior unparseable/CRC-invalid record or header violation is encountered within committed bytes. Updates `EventPump` (`dist/events/pump.js`) to trigger immediate archive-and-new-epoch failover when compaction detects corruption and to skip quarantined WIDs during open, derivation passes, and compaction without touching authoritative worker journals.

6. **`06-exec-phase-timestamps-and-stall-distinction.patch` (BUG-007 — per-exec phase timestamps and stall distinction):**
   Tracks `modelReady` and `firstOutputAt` in `dist/orchestrator/executor/observe.js`, adds a dedicated `handshake:<call>` stall alert (`config.k.readyMs`, default 120 s) that resolves with `resolution: "model-ready"` once readiness arrives while suppressing premature generic `noprogress`/`stall` alerts before `model-ready` (and preserving silent-tool suppression and no-auto-kill safety). Projects per-exec `execPhases` (`selectedAt`, `launchedAt`, `modelReadyAt`, `firstOutputAt`, `lastActivityAt`, `lastStreamAt`) and `subphase` into `dist/orchestrator/snapshot.js`, and scopes `live.json` sidecar writes (`dist/agent/child/live.js`) and reads (`dist/ui/data.js`) by `exec`.

## Apply and verify

From the repository root, with Node and `git` on `PATH` and `patches/harness-windows-hide` already applied:

```bash
node scripts/apply-dsa-recovery-patches.mjs --dry-run
node scripts/apply-dsa-recovery-patches.mjs
node scripts/apply-dsa-recovery-patches.mjs --check
```

Pass `--agent-dir <dir>` in any mode to target a staged or isolated agent directory. The script verifies the exact package name and version (`pi-durable-subagents@1.8.1`), confirms `durable-subagents-1.8.1-winhide.patch` is applied, pre-flights the ordered series on an isolated temporary copy of the touched files before modifying the target, and exits non-zero on any conflict without partial writes.

## Upstream follow-up

All six changes belong upstream in [purboo/pi-durable-subagents](https://github.com/purboo/pi-durable-subagents) as TypeScript source fixes in `src/platform/{lock,windows,proctable,containment}.ts`, `src/kernel/journal.ts`, `src/orchestrator/{main,ledger,reader-ledger,store,engine,snapshot}.ts`, `src/orchestrator/executor/{index,sweep,observe}.ts`, `src/events/{log,pump}.ts`, `src/agent/{main,main/snapshots,child/live}.ts`, `src/cli/control.ts`, and `src/ui/data.ts`. No upstream PRs have been filed yet.

## Honest limits and unproven items

- **Original interior-tear trigger (BUG-001):** The exact external or process-level trigger that created the 2026-12-18/19/20 interior tears is unproven from retained backups alone. Lock-loss revocation and pre-write `fstat` verification prevent concurrent/stale-offset writes from DSA handles and fail closed on external mutation, but cannot stop an unrelated external process from mutating files on disk.
- **No automatic online salvage of interior tears (BUG-001):** Interior corruption is quarantined fail-closed with exact bytes preserved on disk rather than auto-truncated or renumbered, because missing interior records can own fences, cursors, or side effects. Slot holds of a quarantined WID stay conserved until operator reconciliation or explicit `prune`.
- **Pre-`model-ready` RPC wait root cause (BUG-007):** Why the 2026-12-19 RPC workers remained alive without reporting `model-ready` remains unproven. Patch 06 isolates handshake stalls from post-readiness progress stalls and scopes `live.json` by `exec`, and intentionally does not auto-kill on stall alerts alone.
- **Host-wide WMI wedging (BUG-005):** Whether host memory/CPU load caused Windows WMI latency is unproven. Patch 04 bounds per-scan timeouts and decouples fresh fence scans from stalled observer scans, but if WMI remains wedged across the full fence deadline, fencing still fails closed and parks the call rather than risking duplicate live workers.
- **No compiled Windows process-table helper:** Patch 04 keeps the bounded PowerShell/WMI query path rather than introducing a new compiled `.NET` process-table binary, preserving exact field parity and avoiding unverified Win32 `NtQueryInformationProcess` edge cases.
