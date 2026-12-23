# DSA Recovery Patch Series (`VER-DSA-RECOVERY-001`, rebased onto `pi-durable-subagents@1.8.2`)

Ordered, repository-owned unified diffs for pristine `pi-durable-subagents@1.8.2` carrying Vertebral's compatibility behaviors and residual recovery/observability fixes that upstream 1.8.2 does not cover.

## Baseline and prerequisites

- **Package:** Pristine `pi-durable-subagents@1.8.2` at `<agent-dir>/vendor/pi-durable-subagents` (upstream: [purboo/pi-durable-subagents](https://github.com/purboo/pi-durable-subagents), MIT; Node `>=22.19`).
- **Tarball integrity pin:** SHA-256 `ecf591de4f41565cd6a39e8920c27615ca9f3a310f280844f12fc9f76d04a2ad` (536,019 bytes; SRI `sha512-AhB8gUtaID/j2RpfvhozwA6lzwJB9LfwBh7P5ucQxXZXgQcXWuoWsm3UwMky+O5XonipGNyIlzZYGeMhuyZzCg==`).
- **Prerequisite patch:** [`patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch`](../harness-windows-hide/durable-subagents-1.8.2-winhide.patch) (applied via `node scripts/apply-harness-patches.mjs`), which adds `windowsHide: true` across 19 sites in 13 files and merges the Win32 `-c core.longpaths=true` Git worktree flag in `dist/orchestrator/executor/effects/prepare.js`.
- `scripts/apply-dsa-recovery-patches.mjs` verifies that `durable-subagents-1.8.2-winhide.patch` is already applied and leaves all `winhide` hunks intact so `node scripts/apply-harness-patches.mjs --check` continues to pass afterward.

## What upstream 1.8.2 covers (dropped) vs retained local delta

| Bug / Area | Covered by upstream 1.8.2 (dropped from local patches) | Retained local delta in this series |
| --- | --- | --- |
| **Compat (4 behaviors)** | Not upstream. | `win32-longpaths` merged into `durable-subagents-1.8.2-winhide.patch`; `durable-session`, `worker-agent-dir`, and `journal-cache-recovery` (rewritten for 1.8.2's `JournalCorrupt` path/byte) in **`00`**. |
| **BUG-001 (torn journals / writer lifecycle)** | `Engine.close()` independent teardown, `Store.close()` `Promise.allSettled`, `main.js` fatal teardown + `process.exit(1)`, `JournalCorrupt(path, byte)`, open-handle pre-write `statHandleIdentity` check & handle poisoning in `reopen()`, and upstream aside (`journal.jsonl.corrupt-*`) + terminal replacement journal + `quarantine-exec` quarantine model. | **`01`**: `OsLock` helper-loss `alive()`/`lost`, revocation across `main`/`Engine`/`Store`/`Executor`/`EventLog`/`EventPump`, open-time growth & tail-repair authority guards, exclusive brand-new event log creation (`createExclusive`), and `replacePath` `beforeRename` checks (including `quarantineJournal` renames). **`02`**: single upstream quarantine model extended to lazy-journal corruption (`Store.quarantineLazy`, `Engine.decide`, `Engine.pruneWorkflow`), command attempt scan (`#3+`) + Windows Job Object `gateJobProcesses` on `command:` fences, `writerEnded()` `JournalCorrupt` guard, and advisory `wf-quarantined` ledger entry for ledger-only status. |
| **BUG-002 (duplicate slot holds)** | `quarantine-exec` fencing/release in `Executor.recover()` and `sweep.js`. | **`03`**: cross-journal ledger-only orphan reconciliation in `finishRecovery()`/`recover()` (never double-fencing or prematurely releasing unfenced `quarantine-exec`), call-level fence parking (`callFailingFence`), strictly newer epoch allocation (`nextExecEpoch`), independent orphan retries (`retryOrphans`), `ensureHold`, and own-hold-aware admission across local and router gates. |
| **BUG-005 (Windows fence 15 s / 0 scans)** | Safer shutdown order only. | **`04`**: 8 s `WIN_PROCESS_ROWS_TIMEOUT_MS` default, fresh fence scans decoupled from stalled observer scans in `ProcessTable.listRaw`, per-scan `AbortSignal`/budget in `Containment.fence`, closed-journal guards in `sweep.js`, `ended.js` (`beforeKill`), and `executor/index.js`. |
| **BUG-006 (event-log interior CRC)** | Open-time corrupt-aside/new-epoch failover + quarantine watermark/`doneWids` repair in `EventPump.open()`. | **`05`**: strict committed-byte interior CRC + header validation in `EventLog.compact()`, writer acquisition before compaction catch so `flush()`/`prune` never succeed before new-epoch backfill, and lazy-journal quarantine on `JournalCorrupt` during `pass()`/`compact()` while preserving upstream `doneWids` repair. |
| **BUG-007 (live RPC without progress)** | Not covered. | **`06`**: `k.readyMs` config validation, `handshake:<call>` alert vs post-ready `noprogress`/`stall`, silent-tool suppression, per-exec `execPhases`/`subphase` projection in `snapshot.js`, and exec-scoped `live.json` (`readLive`). |
| **BUG-008 (crash loop invisible in status)** | Per-WID quarantine avoids this one crash loop; `orchestratorView` still returns `{}` for dead PIDs. | **`02`**: `startupFailures` streak folding in `ledger.js` / `reader-ledger.js` (checkpoint v2), ledger-only `statusView`/`statusBrief`/`statusDetail` (idle / recovering / failed + `queuedNotAdmitted` / ready-with-quarantines / global ledger corrupt), per-WID reader fallback on unrecovered `JournalCorrupt`, and `--background` exponential starter backoff in agent + CLI + service templates. |

## Apply order and patch rationales

Apply strictly in numerical order (`00` through `06`):

1. **`00-vertebral-compat.patch` (Vertebral compatibility layer):**
   Ports Vertebral's split durable-session reader/tail/fork support (`dist/compat/durable-session.js`, `dist/orchestrator/executor/session.js`, `dist/ui/session.js`, `dist/orchestrator/origin.js`) — serializing per-path session refreshes to prevent concurrent duplicate mutations, projecting native durable ancestry before filtering so non-message leaves (e.g. `pi.compaction`, `coding-agent.tree-label`, `coding-agent.context-edit`, `branchSummary`, `pi.reset`, `pi.system`) resolve cleanly, applying the contextual filter on uncompacted durable branches so `branch_summary`, non-receipt `custom_message`, and applicable `context_edit` entries survive while flat sessions keep the 1.2 plain rule unchanged, projecting headless/imported compaction summaries (`coding-agent.custom` `compactionSummary` without `head` and headless `pi.compaction`) plus `coding-agent.legacy-message` as message contributions rather than cutoffs, while genuinely missing or sibling leaves still reject — plus worker profile isolation (`workerAgentDir` / `DSA_WORKER_AGENT_DIR` / `workerProfileEnv` in `dist/orchestrator/config.js`, `dist/orchestrator/executor/index.js`) and same-inode stale-cache self-healing (`dist/kernel/journal.js`, adapted to 1.8.2's `JournalCorrupt` with exact `path` and `byte`).

2. **`01-single-writer-and-journal-guard.patch` (BUG-001 writer-authority residuals):**
   Extends `OsLock.tryAcquire()` (`dist/platform/lock.js`) with `pid`, `alive()`, and `lost`, and wires a per-process writer `authority` across `dist/orchestrator/main.js`, `dist/orchestrator/engine.js`, `dist/orchestrator/store.js`, `dist/orchestrator/executor/index.js`, `dist/kernel/journal.js`, `dist/kernel/fsx.js`, `dist/events/log.js`, and `dist/events/pump.js`. Preserves upstream 1.8.2's `Engine.close()`, `Store.close()`, `main.js` fatal teardown, and `reopen()` open-handle `statHandleIdentity` verification while adding lock-loss revocation (stopping new work immediately while keeping `Executor.shutdown()` drain-before-close intact), open-time growth/truncation authority checks, `createExclusive` event-log publishing, and `replacePath` `beforeRename` checks (including `Store.quarantineJournal` renames).

3. **`02-per-wid-quarantine-and-startup-status.patch` (BUG-001 lazy quarantine + BUG-008 startup status & backoff):**
   Keeps upstream 1.8.2's single aside + replacement + `quarantine-exec` quarantine model and extends it for corruption first found on a lazy (settled) journal (`Store.quarantineLazy` with shared per-WID in-flight deduplication so overlapping prune and event backfill never overwrite the corrupt aside, `Engine.decide`, `Engine.pruneWorkflow` pre-prune target verification even when fully watermarked), fail-closed command attempt `#3+` discovery (only `ENOENT` treated as absence; other `readdir` errors fail closed before publishing an incomplete replacement) + Windows Job Object `gateJobProcesses` on `command:` fences, and `JournalCorrupt` conservation in `Executor.writerEnded()`. Adds `startupFailures` streak folding and advisory `wf-quarantined` tracking in `dist/orchestrator/ledger.js` and `dist/orchestrator/reader-ledger.js` (checkpoint v2), surfaces idle/recovering/failed/ready-with-quarantines and `queuedNotAdmitted` in ledger-only `statusView`/`statusBrief`/`statusDetail` (`dist/orchestrator/snapshot.js`), isolates unrecovered per-WID `JournalCorrupt` in readers (`dist/agent/main/snapshots.js`, `dist/orchestrator/snapshot.js`), and wires `--background` startup-failure backoff through `dist/agent/main.js`, `dist/cli/control.js`, `dist/cli/main.js`, and `dist/cli/service.js`.

4. **`03-slot-reconciliation-and-idempotent-hold.patch` (BUG-002 slot reconciliation + `quarantine-exec` integration):**
   Adds cross-journal ledger-only orphan reconciliation in `dist/orchestrator/executor/index.js` (`finishRecovery()` and non-batch `recover()`) while respecting upstream `quarantine-exec` claims without double-fencing or premature release. Parks the entire call (`parkWhileFailingFence` / `callFailingFence`) before preparation, early seals, or epoch allocation while any orphan fence for that call is failing — distinguishing `stop-intent` from shutdown so a stopped parked orphan call seals `stopped` once the fence succeeds before preparation and releases any held writer lock — defers sealing and writer release in `reconcileOrphanHolds()`, `settleStoppedInactive()`, `fence()`, `parked()`, `finish()`, `finishCalls()`, `releaseQuarantinedWriter()`, and `writerFenced()`/`writerEnded()` using durable `fence-failed`/`fenced` records (`hasUnresolvedFenceFailure` / `hasUnresolvedCallFenceFailure`, so attention only reports state rather than defining it, and successful re-fences append a newer `fenced` record after `fence-failed`), rebuilds pending settlement candidates from durable `stop-intent` (for both journaled executions and ledger-only orphans) and sealed/retired calls still holding a writer lock on recovered open journals even when no holds remain after an interrupted sweep or recovery, routes inactive stopped-call sealing and writer-lock release through one idempotent `settleStoppedInactive()` path shared by `stop()`, `retryOrphans()`, `reconcileOrphanHolds()`, and ordinary-sweep `swept()` completions (including `wasFenced` re-fence completions, skipping only the redundant slot release), allocates strictly newer epochs (`nextExecEpoch`), runs `retryOrphans()` independently of `sweepExecutions()` observer scans, and enforces idempotent `ensureHold` + own-hold-aware `memHeldExcluding`/`originWipFull` across all three admission gates.

5. **`04-windows-fence-scan-bounds-and-sweep-shutdown.patch` (BUG-005 bounded Windows fence scans & closed-journal guards):**
   Bounds Windows `winProcessRows()` to 8 s (`WIN_PROCESS_ROWS_TIMEOUT_MS` in `dist/platform/windows.js`), isolates `{ fresh: true }` fence scans from stalled observer scans in `dist/platform/proctable.js`, propagates per-scan `AbortSignal`/budget in `dist/platform/containment.js`, passes `commandTracked` (`gateJobProcesses`) to the sweep, and guards sweep hooks and `fenceAgent` `beforeKill` (`dist/orchestrator/executor/ended.js`) against closed journals.

   The sweep marks all observed-live executions as call-level blockers before processing any completion. It carries observed PID/start identities into the fresh fence and later retries so a parent exiting between scans cannot hide an untagged child. A decoded journal records those identities for startup rechecks. If the append fails, the sweep still attempts the fence but keeps the blocker and defers settlement and hold release until identity persistence and a fresh fence both succeed. Quarantine uses the same writer-release guard as ordinary settlement and retries release after any successful re-fence, even when the slot is already free. At startup, `recheckRecoveredFences()` verifies historical fences of unsealed stopped calls and writer-holding calls before settlement and writer release. An empty sweep observation cannot clear a failed recheck.

   Startup routes corruption found when decoding a lazy journal through `Store.quarantineLazy()`: during executor recovery, outbox cleanup for settled calls, or pending `revise-intent` replay. Healthy workflows continue to recover; unrelated errors still propagate.

   Settlement and sweep replay use the latest durable `fence-failed` versus `fenced` (or `gate`) outcome. `attention-resolved` never clears a durable failure. Once retirement is durable, a rejected alert resolution does not keep the fence blocked or prevent settlement. The sweep closes stale alerts with a durable retirement without another scan or fence. Rejected alert resolutions, repairs, and fence-outcome hooks are logged per target and do not skip other journals. `settled.js` invalidates older cache records so they cannot hide either replay case.

6. **`05-event-log-interior-crc-failover.patch` (BUG-006 derived event-log interior CRC failover):**
   Enforces strict committed-byte interior CRC and header checks in `EventLog.compact()` (`dist/events/log.js`), preserves 1.8.2's `doneWids`/`missingQuarantinedDone` repair in `EventPump.open()` (`dist/events/pump.js`), compares reopened epoch against the previous epoch in `EventPump.writer()` (so a retry after post-publication handle failure still rejects `flush()` and triggers full backfill even when `created: false`), acquires the writer inside `pass()`'s retry handler (and schedules retries on transient `compact()` reopen errors) while still propagating epoch-replacement rejections to `flush()`/`prune` callers, and quarantines lazy journals via `store.quarantineLazy()` if interior `JournalCorrupt` surfaces during `pass()` or `compact()`.

7. **`06-exec-phase-timestamps-and-stall-distinction.patch` (BUG-007 per-exec phase timestamps & stall distinction):**
   Tracks `modelReady` and `firstOutputAt` in `dist/orchestrator/executor/observe.js`, adds `handshake:<call>` (`config.k.readyMs`, registered in `dist/orchestrator/config.js`) resolving with `resolution: "model-ready"`, suppresses premature pre-readiness `stall`/`noprogress` alerts while preserving silent-tool suppression and no-auto-kill safety, projects `execPhases` and `subphase` in `dist/orchestrator/snapshot.js`, and scopes `live.json` (`dist/agent/child/live.js`, `dist/ui/data.js`) by `exec`.

## Apply and verify

From the repository root, with Node and `git` on `PATH` and `pi-durable-subagents@1.8.2` installed:

```bash
node scripts/apply-harness-patches.mjs
node scripts/apply-dsa-recovery-patches.mjs --dry-run
node scripts/apply-dsa-recovery-patches.mjs
node scripts/apply-dsa-recovery-patches.mjs --check
node scripts/apply-harness-patches.mjs --check
```

### Verification test suites

- **Fixture-free smoke checks (no workspace build required):** `node --test scripts/apply-harness-patches.test.mjs scripts/apply-dsa-recovery-patches.test.mjs`
- **Pinned 1.8.2 acceptance suite (requires `npm run build` for Vertebral session-context reconstruction tests; fails closed if fixture is missing; zero skips):**
  ```bash
  npm run build
  PI_DSA_182_TGZ=/path/to/pi-durable-subagents-1.8.2.tgz node --test scripts/apply-harness-patches.test.mjs scripts/dsa-recovery.test.mjs scripts/apply-dsa-recovery-patches.test.mjs
  ```

Pass `--agent-dir <dir>` in any mode to target a staged or isolated agent directory. The script verifies `pi-durable-subagents@1.8.2`, confirms `durable-subagents-1.8.2-winhide.patch` is applied, stages touched files in a temp directory for exact forward/reverse validation before modifying the target, supports clean partial-prefix resume, and exits non-zero on any conflict without partial writes.

## Refreshing existing scheduled starter services

Applying patch `02` updates `install-service` templates to invoke `start --background`, opting scheduled starters into startup-failure exponential backoff while keeping interactive `pi-durable-subagents start` immediate. Hosts with already-installed services must refresh them:

- **All platforms (recommended):** re-run `pi-durable-subagents install-service` (with the same `DSA_HOME` / `DSA_PI_BIN` environment):
  - **Linux (`systemd --user`):** updates `~/.config/systemd/user/pi-durable-subagents.service` and runs `systemctl --user daemon-reload` + `enable --now pi-durable-subagents.timer`.
  - **macOS (`launchd`):** updates `~/Library/LaunchAgents/pi-durable-subagents.plist`; run `uninstall-service` then `install-service` (or `launchctl bootout` + `bootstrap`) to reload `ProgramArguments`.
  - **Windows (Task Scheduler):** updates `%USERPROFILE%\.pi\durable-subagents-service\start.cmd` and re-registers the `pi-durable-subagents` scheduled task with `/F`.

## Honest limits and unproven items

- **Original interior-tear trigger & non-atomic pre-write `stat` (BUG-001):** The exact external or process-level trigger that created the 2026-12-18/19/20 interior tears is unproven from retained backups alone. Pre-write identity checking is defense-in-depth, not an atomic kernel write-if-unchanged primitive; mutual exclusion still relies on holding the OS exclusive lock across open, append, event-log mutation, quarantine renames, and drain-before-release.
- **No automatic online salvage of interior tears (BUG-001):** Upstream 1.8.2's aside + terminal replacement model preserves damaged bytes intact as `journal.jsonl.corrupt-*` rather than auto-truncating or renumbering interior frames, and retains slot/writer holds via `quarantine-exec` until containment proves process retirement.
- **Pre-`model-ready` RPC wait root cause (BUG-007):** Why the 2026-12-19 RPC workers remained alive without reporting `model-ready` remains unproven. Patch `06` isolates handshake stalls from post-readiness progress stalls and scopes `live.json` by `exec`, without unsafe auto-kill.
- **Host-wide WMI wedging (BUG-005):** Patch `04` bounds per-scan timeouts and isolates fresh fence scans from stalled observer scans, but if Windows WMI stays wedged across the full fence deadline, fencing still fails closed and parks the call rather than risking duplicate live workers.
- **Slot release after a committed fence (BUG-002):** If the ledger rejects the slot `release` append after fencing commits, the slot can stay held until restart reconciles it. This pre-existing availability limitation fails closed.
