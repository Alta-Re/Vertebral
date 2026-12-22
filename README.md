<p align="center">
  <a href="https://github.com/mikelpixel7/Vertebral">
    <img alt="Vertebral logo (upstream pi)" src="https://pi.dev/logo-auto.svg" width="128">
  </a>
</p>
<p align="center">
  <a href="https://discord.com/invite/3cU7Bz4UPx"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@vertebral/cli"><img alt="npm" src="https://img.shields.io/npm/v/@vertebral/cli?style=flat-square" /></a>
</p>

> New issues and PRs from new contributors are auto-closed by default. Maintainers review auto-closed issues daily. See [CONTRIBUTING.md](CONTRIBUTING.md).

# Vertebral

Vertebral is a minimal, extensible agent harness that you can make your own.

Adapt Vertebral to your workflows, not the other way around. Customize Vertebral with [extensions](packages/coding-agent/docs/extensions.md), [skills](packages/coding-agent/docs/skills.md), [prompt templates](packages/coding-agent/docs/prompt-templates.md), and [themes](packages/coding-agent/docs/themes.md). Bundle them as [Vertebral packages](packages/coding-agent/docs/packages.md) and share via npm or git.

Vertebral ships with powerful defaults but skips features like sub-agents and plan mode. Ask Vertebral to build what you want, or install a package that does it your way.

Use Vertebral [interactively](packages/coding-agent/docs/usage.md), automate it in [print or JSON mode](packages/coding-agent/docs/cli.md), control it over [RPC](packages/coding-agent/docs/rpc.md), or build apps with the [Vertebral TypeScript SDK](packages/coding-agent/docs/sdk.md). See [OpenClaw](https://github.com/OpenClaw/OpenClaw) for a real-world integration.

## Getting started

For a step-by-step Windows-first setup guide, known alpha limitations, and bug reporting instructions, see the [Alpha Testing Quickstart](docs/ALPHA_TESTING.md).

Install Vertebral using either a standalone release archive or npm:

### Option 1: Standalone binaries (GitHub Releases)

Download an archive from [Vertebral Releases (`v0.1.3`)](https://github.com/mikelpixel7/Vertebral/releases/tag/v0.1.3) (`pi-windows-x64.zip`, `pi-windows-arm64.zip`, `pi-darwin-arm64.tar.gz`, `pi-darwin-x64.tar.gz`, `pi-linux-x64.tar.gz`, `pi-linux-arm64.tar.gz`, with `SHA256SUMS`), unpack it, and run `pi.exe` (Windows) or `./pi/pi` (macOS/Linux). Windows is currently the supported platform; see [docs/DISTRIBUTION_OWNERSHIP.md](docs/DISTRIBUTION_OWNERSHIP.md).

### Option 2: npm

```bash
npm install -g --ignore-scripts @vertebral/cli
```

Vertebral requires Node.js 22.19 or newer. The npm package provides both `vert` and `pi` commands and does not require dependency lifecycle scripts for a normal installation.

Start Vertebral in the directory where you want it to work:

```bash
cd /path/to/project
vert
```

(You can also run `pi` when installed via npm, or `pi.exe` / `pi` from a standalone release archive.)

For a built-in AI provider, run `/login` inside Vertebral to connect a subscription or API key. Then give Vertebral a task.

See [docs/ALPHA_TESTING.md](docs/ALPHA_TESTING.md) for alpha setup, [packages/coding-agent/docs/usage.md](packages/coding-agent/docs/usage.md) for terminal usage, and [docs/VERTEBRAL_BUILD_AND_RUN.md](docs/VERTEBRAL_BUILD_AND_RUN.md) to build from source. Vertebral is forked from upstream `pi` ([earendil-works/pi](https://github.com/earendil-works/pi), docs and demos at [pi.dev](https://pi.dev)).

## Run with Nix

```bash
nix run github:mikelpixel7/Vertebral/stable
```

`stable` points at the latest Vertebral release. Install it with `nix profile add github:mikelpixel7/Vertebral/stable` and update with `nix profile upgrade pi`. Use a release tag such as `github:mikelpixel7/Vertebral/v0.1.3` to pin a version, or `github:mikelpixel7/Vertebral` for unreleased changes on `main`. Nix builds Vertebral from source.

Supports ARM64 and x86-64 on Linux and macOS (best-effort; Windows is the supported product platform). Use `nix build .` or `nix run .` to build or run your checkout.

Nix builds are offline, so the bundled model data comes from an upstream `pi.dev` model catalog revision pinned in `nix/model-catalog.json`. At runtime, Vertebral still overlays newer catalog data from upstream `pi.dev` as usual. The Nix workflow replaces the pin on `main` when it no longer matches the checkout, for example after a provider is added or gains a new model type. To refresh it by hand:

```bash
npm run update:model-catalog-pin
```

## Packages

This monorepo contains the Vertebral CLI and its supporting libraries.

| Package | Description |
|---------|-------------|
| **[@vertebral/chord](packages/chord)** | Object runtime for apps across processes: contracts, documents, a store, links, plugins with hot reload, HTTP, workers, web and terminal clients |
| **[@vertebral/pi-telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[@vertebral/pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[@vertebral/pi-durable](packages/durable)** | Durable conversation, task, and document runtime |
| **[@vertebral/pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@vertebral/cli](packages/coding-agent)** | Interactive coding agent CLI |
| **[@vertebral/pi-tui](packages/tui)** | Terminal UI library with differential rendering |

For upstream Pi Slack/chat automation and workflows see [earendil-works/pi-chat](https://github.com/earendil-works/pi-chat).

## Permissions & Containerization

Vertebral does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Vertebral. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `pi` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `pi` process in a local container for simple isolation.
- **OpenShell**: run the whole `pi` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents). Longer term plans for upstream Pi can also be found in [RFCs](https://rfc.earendil.com/keyword/pi).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run pi from sources (can be run from any directory)
```

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/pi-packages
```

This refreshes model data before building `pi-ai`. To avoid network access when
model data is already hydrated, pass `--offline-model-data`.

Then configure an external project to consume one package and resolve all of
its Vertebral dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @vertebral/pi-durable \
  --package @vertebral/pi-agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @vertebral/pi-agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Vertebral source.

## Building standalone binaries from release source

GitHub releases include a versioned source archive covered by the release's `SHA256SUMS` file. Extract it and run the same build script used for the official standalone binaries:

```bash
VERSION="<release-version>"
tar -xzf "pi-${VERSION}-source.tar.gz"
cd "pi-${VERSION}"
./scripts/build-binaries.sh --offline-model-data --platform linux-x64 --out "$PWD/out"
```

The archive includes release model data and native prebuilds. `--offline-model-data` uses that model data without refreshing provider catalogs. The script installs dependencies and builds the executable with its runtime assets; pass `--skip-install` if dependencies are already provided.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- Upstream's `pi.dev` installer installs from `packages/coding-agent/install-lock/`, generated from the root lockfile, to pin transitive deps. The npm package does not pin transitive deps.
- Local release smoke tests and npm publication use the same tarball packer; npm publishes the validated tarballs rather than repacking workspace directories.
- Local release installs, documented npm installs, and `pi update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## Share your OSS coding agent sessions

If you use Vertebral or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogicgames/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)

## License

MIT

<p align="center">
  Upstream <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>
