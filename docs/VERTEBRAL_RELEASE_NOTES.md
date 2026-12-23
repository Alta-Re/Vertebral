# Vertebral — Release Notes and Known Limitations (Dual-Tree Prep)

This file records the tree-agnostic release notes, known platform defects, and verification boundaries that apply to both the fallback candidate (`d9b5dda31`) and the durable-flip branch (`feat/agent-session-durable-flip`).

## Scope (v1 lite)

- Durable-hosted coding-agent session with codemode enabled by default and coding-agent tools (`read`, `bash`, `edit`, `write`, `find`, `grep`, `ls`, and `powershell` on Windows).
- Configuration, transcripts/history, built CLI bundle (`packages/coding-agent/dist/bundle/cli.js`), clean-clone build instructions (`docs/VERTEBRAL_BUILD_AND_RUN.md`), and upstream MIT license preserved intact (`LICENSE`).
- Version: `1.8.0` (lockstep with vendored `@vertebral/*` packages).

## Known limitations

### 1. Windows: aborting `bash` does not kill grandchild processes (`ALT-VERT-011`)

On Windows (`win32`), aborting a running `bash` tool call does **not** terminate grandchild processes spawned inside the bash subshell (for example, `sleep.exe` remained alive 2,013.6 ms after abort during P2 verification).

- This reproduces with plain `bash.exe` + `taskkill /F /T` without `pi-durable` or `Harness`; the defect sits below the durable bridge in `packages/coding-agent/src/core/tools/bash.ts` and `packages/coding-agent/src/utils/shell.ts`.
- Upstream already skips `signal-terminated commands` on `win32` (`packages/coding-agent/test/exec.test.ts`).
- The P2 abort test assertion (e) in `packages/coding-agent/test/durable-tools.test.ts` is marked `skipIf(win32)` with reason `ALT-VERT-011`.

### 2. Clean-clone `npm run check` fails on live upstream model-catalogue drift

On a clean clone whose model data is freshly hydrated, `npm run check` exits `1` during root `tsc --noEmit` on:

```text
packages/ai/test/baseten-models.test.ts(18,30): error TS2345: Argument of type '"zai-org/GLM-5.2-Fast"' is not assignable to parameter of type ...
```

- Cause: `packages/ai/src/providers/data/baseten.json` is generated from live upstream data during hydration/build, and upstream removed `zai-org/GLM-5.2-Fast` from the Baseten catalogue while the upstream test still asserts it as a compile-time literal.
- Scope: affects `npm run check` (`tsc --noEmit` over `packages/ai/test/**`). Does **not** affect `npm run build`, `npm run build:offline`, or `npm run check:package-install`.
- `packages/ai` is consume-only and intentionally left unmodified.

### 3. First build requires network egress; `build:offline` fails closed before hydration

- `packages/ai/src/providers/data/` is gitignored and not committed as a snapshot.
- A first build on a clean clone contacts five third-party hosts (`models.dev` ×2, `integrate.api.nvidia.com`, `openrouter.ai`, `ai-gateway.vercel.sh`, `radius.pi.dev`).
- Running `npm run build:offline` before hydration fails closed by design; see `docs/VERTEBRAL_BUILD_AND_RUN.md`.

### 4. Windows test runner (`./test.sh`)

- Root `./test.sh` strips `PI_OFFLINE` via `env -i` and stops after `test:scripts` on Windows. Run `cd packages/coding-agent && PI_OFFLINE=1 npx vitest --run` instead.

### 5. Non-fatal npm install warnings

- `EBADENGINE` on `apps/p3` (`node >= 26.3.1` vs the documented `>= 22.19.0` floor).
- `Unknown project config "min-release-age-exclude"` from `.npmrc` under npm 11.x.

### 6. Legacy compaction is deprecated

- The pre-durable compaction path (`AgentSession._checkCompaction` in `packages/coding-agent/src/core/agent-session.ts`) is **deprecated as of 1.8.3**, with removal targeted for **1.9**. It is retained in 1.8.x for the scheduled migration and is not called by durable runs.
- The replacement is the durable path in `packages/coding-agent/src/core/durable/` (`compaction.ts`, `host.ts`, `hooks.ts`, `history.ts`, `events.ts`). Both paths funnel through the same low-level `compact()`, so behaviour is already shared; what changes is which path is supported.
- No behaviour change accompanies this notice. Anything reaching into the legacy path directly should move to the durable surface before 1.9.

## Corrections since 1.8.2

- **Limitation 2 no longer applies.** The model catalogue is committed and checked by `npm run check:model-data-drift`, and the 41 fixture `TS2345` failures it describes were repaired in 1.8.2 behind a compiler-checked model-id constant. A clean-clone `npm run check` no longer fails on upstream catalogue drift.
- **Limitation 3 changed shape.** `packages/ai`'s `build` is now an alias of `build:offline` and no longer regenerates the tracked catalogue, so a build cannot mutate committed files. Hydration is the explicit `generate-models` step.

## Release status

- **Released to GitHub, not published to npm, not yet accepted.** Tags `v1.8.1` (commit `6775a8544`), `v1.8.2` (`c7466da64`) and `v1.8.3` are pushed to `github.com/Alta-Re/Vertebral` with `main` tracking the newest. No workflow performs an `npm publish`, and no npm credentials exist on the build machine, so the npm registry still serves the previous version until the owner publishes deliberately.
- `v1.8.1` shipped with a red `npm run check`: pre-existing, unrelated to the 13 fix items. `v1.8.2` repaired both causes (41 fixture `TS2345` errors and the stale `coding-agent/install-lock`) and its gate is green (`npm run check` exit 0, 0 `tsc` errors).
- **Acceptance is still outstanding and remains the owner's call** against the chosen release tree (Gate A / Gate B). Nothing in this file asserts acceptance.
- P10 package-level bin/config rebranding (`packages/coding-agent/package.json` `bin.vertebral` + `piConfig` + `install-lock` regeneration + `U7-FLIP` / `U7-P10` tests) is tracked outside these docs and must land with its paired test and lockfile updates.
