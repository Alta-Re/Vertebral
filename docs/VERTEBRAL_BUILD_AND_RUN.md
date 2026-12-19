# Vertebral — Clean-Clone Build and Run Guide

This document covers how to install, build, and run Vertebral from a clean clone of this repository. It applies to both the fallback candidate (`d9b5dda31`) and the durable-flip branch (`feat/agent-session-durable-flip`).

## Prerequisites

- **Node.js**: `>= 22.19.0` (declared in root `package.json`, `packages/coding-agent/package.json`, and `packages/durable/package.json`).
- **git**: required only to clone the repository; not required during the build itself.
- **No developer machine state**: the build requires no local caches, no prebuilt `dist/` directories, and no credentials or `HOME` configuration.

Non-fatal install warnings you may see on Node 22–24:

- `EBADENGINE` for `@vertebral/p3` (`node >= 26.3.1`): `apps/p3` is outside the root package build and does not affect building or running the coding-agent CLI.
- `Unknown project config "min-release-age-exclude"`: pre-existing `.npmrc` entry ignored by npm 11.x.

## 1. Install dependencies (one command)

```bash
npm ci --ignore-scripts
```

(Or `npm install --ignore-scripts`.)

- Contacts `https://registry.npmjs.org` only.
- `--ignore-scripts` skips dependency lifecycle scripts and skips root `prepare` (`husky`), so `.git/hooks` is not installed on a clean clone.

## 2. Build from a clean clone (one command)

### First build (requires network)

```bash
npm run build:vertebral
```

`build:vertebral` runs `npm run hydrate:model-data && npm run build:offline`:

1. `npm run hydrate:model-data` populates the gitignored model-catalogue JSON files under `packages/ai/src/providers/data/` without rewriting the tracked `packages/ai/src/models.generated.ts`.
2. `npm run build:offline` compiles all 11 workspace packages and emits the coding-agent bundle (`packages/coding-agent/dist/bundle/cli.js`).

Alternatively, `npm run build` refreshes model data via `packages/ai`'s `generate-models` (which writes both `packages/ai/src/providers/data/*.json` and `packages/ai/src/models.generated.ts`) and builds all 11 packages.

#### Network hosts required for model-data hydration

The first build on a clean clone **requires network egress**. Model-data generation (`packages/ai/catalog/generate.ts --strict`) makes **six HTTP requests to five third-party hosts**:

1. `https://models.dev/experimental/v2.0/api.json` (`models.dev`, request 1 — catalog API)
2. `https://models.dev/models.json?type=decision` (`models.dev`, request 2 — decision models)
3. `https://integrate.api.nvidia.com/v1/models` (`integrate.api.nvidia.com` — NVIDIA NIM)
4. `https://openrouter.ai/api/v1/models` (`openrouter.ai` — OpenRouter)
5. `https://ai-gateway.vercel.sh/v1/models` (`ai-gateway.vercel.sh` — Vercel AI Gateway)
6. `https://radius.pi.dev/v1/config` (`radius.pi.dev` — `DEFAULT_RADIUS_GATEWAY` in `packages/ai/src/providers/radius-config.ts`)

At runtime, when a provider is used, the CLI also lazily overlays catalog data from `https://pi.dev/api/models/providers/<id>` into `models-store.json`.

### Offline rebuilds (after hydration)

```bash
npm run build:offline
```

- Works without network access **only after** `packages/ai/src/providers/data/` has been hydrated by `npm run hydrate:model-data` or `npm run build`.
- On a never-hydrated clone, `npm run build:offline` **fails closed by design** (`Model data is missing or stale. Run 'npm run hydrate:model-data' from the repository root.`). Generated model data is intentionally gitignored rather than committed as a snapshot that silently goes stale.
- Running from sources (`./pi-test.sh`) on a never-hydrated clone also fails with `ERR_MODULE_NOT_FOUND` on `packages/ai/src/providers/data/amazon-bedrock.json`; run `npm run hydrate:model-data` first.

## 3. Run the CLI

After building, verify the built bundle version:

```bash
node packages/coding-agent/dist/bundle/cli.js --version
```

Or via the root script (once the root `package.json` script hunk is applied):

```bash
npm run vertebral -- --version
```

Current built bundle version: `0.1.0` (lockstep with the vendored `@vertebral/*` workspace packages).

### Session storage and compaction

- Session state and compaction run through `packages/coding-agent/src/core/durable/`. The older `sessionManager`-backed compaction path (`AgentSession._checkCompaction`) is **deprecated as of 1.8.3** and targeted for removal in 1.9; see `docs/VERTEBRAL_RELEASE_NOTES.md` §6. Nothing in a normal build or run needs to touch that path.
- A build no longer regenerates the model catalogue: `packages/ai`'s `build` is an alias of `build:offline`, and hydration is the explicit `generate-models` step. `npm run check:model-data-drift` fails if the committed catalogue, its manifest hashes, the generated bindings or the build script disagree.

## 4. Credentials and configuration

- **No credentials are stored in this repository.** Supply your own provider API keys via environment variables or log in interactively with `/login`.
- Running with no provider credentials configured exits non-zero with `No models available. Use /login to log into a provider via OAuth or API key.`
- **Config isolation target (P10 / U7)**: once `packages/coding-agent/package.json` applies `piConfig.name = "vertebral"` and `piConfig.configDir = ".vertebral-cli"`, Vertebral stores its own auth and config in `~/.vertebral-cli/agent` (overridable via `VERTEBRAL_CODING_AGENT_DIR`), expects a fresh login, and does not import existing `~/.pi/agent` sessions. Until that manifest change is applied, the built CLI reads `piConfig.configDir = ".pi"` (`~/.pi/agent`, overridable via `PI_CODING_AGENT_DIR`).

## 5. Running the coding-agent test suite (offline / Windows)

Root `./test.sh` is not suitable for offline coding-agent runs on Windows (`env -i` strips `PI_OFFLINE`, and `test:scripts` runs first). Use:

```bash
cd packages/coding-agent && PI_OFFLINE=1 npx vitest --run
```

## 6. License and upstream provenance

This repository is a fork of `github.com/earendil-works/pi` pinned at `2126569de40d5595dd3f41f7af126001f04c1de0`. The upstream MIT license and copyright notice (`LICENSE`, Copyright (c) 2026 Earendil Inc.) are preserved unmodified. See `UPSTREAM_PIN.md` for consume-only package rules and update policy.

## 7. Local harness extension patches

The four third-party harness extensions are not part of this repository. Antigravity Bridge, Claude Bridge, and NotebookLM are installed locally under `~/.vertebral/agent/npm/node_modules`; Durable Subagents is under `~/.vertebral/agent/vendor/pi-durable-subagents`.

The [Windows console-hiding patch series](../patches/harness-windows-hide/README.md) explains how to apply and verify the two repo-owned diffs; the installed packages, their settings, and the other vendor patches remain local-only. `apply-harness-patches.mjs` defaults to `~/.vertebral/agent`, ignores `PI_CODING_AGENT_DIR` and `VERTEBRAL_CODING_AGENT_DIR`, and accepts `--agent-dir <dir>` for a different harness root.
