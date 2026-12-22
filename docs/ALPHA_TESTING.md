# Vertebral Alpha Testing Quickstart

Vertebral `v0.1.3` is an alpha release. **Windows is the supported platform** for this alpha. macOS and Linux CLI binaries are also built on GitHub Actions and available to try, but they are not supported as product claims.

## 1. Install Vertebral

Choose either a standalone release archive (no Node.js required) or the npm package.

### Option A: Standalone binary from GitHub Releases

Download an archive from the [`v0.1.3` GitHub Release](https://github.com/mikelpixel7/Vertebral/releases/tag/v0.1.3):

| Platform | Archive | Status |
|---|---|---|
| Windows x64 | `pi-windows-x64.zip` | Supported |
| Windows ARM64 | `pi-windows-arm64.zip` | Supported |
| macOS Apple Silicon | `pi-darwin-arm64.tar.gz` | Best-effort (unsupported) |
| macOS Intel | `pi-darwin-x64.tar.gz` | Best-effort (unsupported) |
| Linux x64 | `pi-linux-x64.tar.gz` | Best-effort (unsupported) |
| Linux ARM64 | `pi-linux-arm64.tar.gz` | Best-effort (unsupported) |

Also download `SHA256SUMS` from the same release if you want to verify your download before unpacking.

#### Windows (PowerShell)

```powershell
# Optional: verify checksum against the matching entry in SHA256SUMS
Get-FileHash .\pi-windows-x64.zip -Algorithm SHA256

# Unpack into a dedicated folder
Expand-Archive .\pi-windows-x64.zip -DestinationPath "$HOME\vertebral"
```

Run `"$HOME\vertebral\pi.exe"` (or add `$HOME\vertebral` to your `PATH` so you can run `pi` from any directory).

Keep `pi.exe` in the same directory as the other unpacked files (`photon_rs_bg.wasm`, `theme\`, `assets\`, `export-html\`, `native\`, `package.json`). Moving `pi.exe` out on its own will break runtime asset loading.

#### macOS / Linux

```bash
# Optional: verify checksum against SHA256SUMS
shasum -a 256 pi-darwin-arm64.tar.gz   # macOS
sha256sum pi-linux-x64.tar.gz          # Linux

# Unpack (extracts a pi/ directory)
tar -xzf pi-darwin-arm64.tar.gz        # or pi-linux-x64.tar.gz
./pi/pi --version
```

Add the unpacked `pi/` directory to your `PATH` if you want to run `pi` from any folder. On macOS, the standalone CLI binary is unsigned; no signed macOS desktop app is published.

### Option B: Install via npm (Node.js 22.19+)

Requires Node.js `22.19.0` or newer (`node --version` to check).

```bash
npm install -g --ignore-scripts @vertebral/cli
```

The npm package installs two command names that invoke the same CLI: `vert` and `pi`. `--ignore-scripts` is recommended and supported; Vertebral does not need dependency lifecycle scripts to install or run.

## 2. First run

1. **Check the version:**

   ```bash
   vert --version
   # or (standalone archive or npm alias):
   pi --version
   ```

   Expected output for this release: `0.1.3`. Run `vert --help` (or `pi --help`) to list all flags and provider environment variables.

2. **Start Vertebral inside a project folder:**

   ```powershell
   cd C:\path\to\your\project
   vert
   # or: pi
   ```

3. **Connect a model provider:**

   Inside Vertebral, run:

   ```text
   /login
   ```

   Follow the prompts to authenticate with a supported provider subscription (OAuth) or API key. Alternatively, set a provider API key environment variable before starting Vertebral (for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`; run `vert --help` for the full list).

4. **Give it a task:**

   Type a prompt and press `Enter`. Useful commands and shortcuts:

   - `/model` (or `Ctrl+L`): choose a model
   - `/thinking` (or `Shift+Tab`): adjust reasoning level
   - `/settings`: view or change preferences
   - `Escape`: interrupt the current task
   - `/export`: save the current session transcript
   - `/debug`: write terminal and session diagnostics to `pi-debug.log` in your agent directory

See [packages/coding-agent/docs/usage.md](../packages/coding-agent/docs/usage.md) for the full interactive usage guide.

In current builds, `compaction.triggerPercent` defaults to `50`: a model with a 200,000-token context window reaches the auto-compaction threshold at 100,000 tokens. Set `compaction.enabled` to `false` in `settings.json` to turn off auto-compaction; `/compact` remains available. See [compaction settings](../packages/coding-agent/docs/settings.md#compaction) for per-model overrides.

## 3. Known limitations (alpha)

- **Windows is the supported platform:** macOS and Linux builds are published from CI runners but are not tested or supported as product claims, and no signed/notarized macOS desktop app is distributed. See [docs/DISTRIBUTION_OWNERSHIP.md](DISTRIBUTION_OWNERSHIP.md).
- **Alpha quality and incomplete CLI branding:** Expect breaking changes between alpha builds. The standalone release executable is currently named `pi.exe` / `pi`, CLI help text still refers to `pi`, and default configuration and sessions are stored under `~/.pi/agent` (overridable with `--agent-dir` or `PI_CODING_AGENT_DIR`).
- **No built-in permission sandbox:** Vertebral runs tools and shell commands with the permissions of the user account that launched it and does not ask for confirmation before every tool call. Test in a git-tracked folder and use a container or VM for untrusted workloads (see [packages/coding-agent/docs/containerization.md](../packages/coding-agent/docs/containerization.md)).
- **Windows `bash` abort limitation (`ALT-VERT-011`):** On Windows, aborting a running `bash` tool call does not always terminate grandchild processes spawned inside the bash subshell. See [docs/VERTEBRAL_RELEASE_NOTES.md](VERTEBRAL_RELEASE_NOTES.md).
- **Do not use `pi.dev` installer scripts:** `pi.dev/install.sh` and `pi.dev/install.ps1` install upstream `pi`, not Vertebral. To update Vertebral, download a newer release from GitHub Releases or re-run `npm install -g --ignore-scripts @vertebral/cli`.
- **Windows Terminal shortcuts:** Windows Terminal reserves some `Alt+` keybindings; see [packages/coding-agent/docs/terminal-setup.md](../packages/coding-agent/docs/terminal-setup.md) for alternatives.

## 4. Reporting bugs and feedback

File bugs and feedback at:

https://github.com/mikelpixel7/Vertebral/issues

Please include:

1. **Version and install method:** output of `vert --version` (or `pi --version`), whether you used the GitHub binary archive or npm, and `node --version` if using npm.
2. **OS and terminal:** for example `Windows 11 x64`, Windows Terminal, PowerShell 5.1 / 7.
3. **What happened:** steps to reproduce, what you expected, and what actually happened.
4. **Errors or transcript:** copy of any error message/stack trace, or relevant excerpts from `/export` or `/debug` (`pi-debug.log` in `~/.pi/agent`). Review logs and transcripts first to remove API keys, tokens, or private code before attaching them.
