# Windows console hiding for harness extensions

On Windows, when a console-less harness (for example, a worker under `DsaJob.exe`) launches a console program through Node's `child_process`, a console window can pop up on the desktop unless the launch sets `windowsHide: true`. The Antigravity Bridge's `npm root -g` probe at session startup is one example.

**In this repository:** the two version-pinned diffs below, the [apply/verify script](../../scripts/apply-harness-patches.mjs), and the Vertebral source fix (`a42aa13da`) and [static guard](../../scripts/check-windows-hide.mjs) for Vertebral's own code. **Local only:** the installed extension packages under `~/.vertebral/agent`, their settings (including any Antigravity cleanup stopgap), and the four other DSA patches: `durable-session.patch`, `worker-agent-dir.patch`, `win32-longpaths-worktree.patch`, and `journal-cache-recovery.patch`. Those four local patches exist only in the vendor directory and are recorded in its `PATCH_NOTES.md`. They are not in this repository, are not normalized patch files ready for `git apply`, and are not applied by `apply-harness-patches.mjs`. The script does not install packages or change settings.

| Package | Local path relative to `~/.vertebral/agent` | Patch baseline | Upstream |
| --- | --- | --- | --- |
| `@estebanforge/pi-antigravity-bridge@1.10.9` | `npm/node_modules/@estebanforge/pi-antigravity-bridge` | Pristine npm tarball. [`antigravity-bridge-1.10.9-winhide.patch`](antigravity-bridge-1.10.9-winhide.patch) changes 9 sites in 7 files. | [EstebanForge/pi-extensions](https://github.com/EstebanForge/pi-extensions), `packages/pi-antigravity-bridge` (MIT) |
| `pi-durable-subagents@1.8.1` | `vendor/pi-durable-subagents` | The deployed pre-winhide vendor copy: npm 1.8.1 **plus all four local-only patches**. [`durable-subagents-1.8.1-winhide.patch`](durable-subagents-1.8.1-winhide.patch) changes 19 sites in 13 files. | [purboo/pi-durable-subagents](https://github.com/purboo/pi-durable-subagents) (MIT) |

On pristine DSA 1.8.1 the `dist/orchestrator/executor/effects/prepare.js` hunk will not match: the launch line already needs the `core.longpaths=true` change from `win32-longpaths-worktree.patch`. Restore the pre-winhide vendor state in staging from a known-good copy or backup before applying this series. Do not force or partially apply the winhide patch to pristine DSA.

## Apply and verify

From the repository root, with Node and `git` on `PATH` and both packages already installed:

```bash
node scripts/apply-harness-patches.mjs --dry-run
node scripts/apply-harness-patches.mjs
node scripts/apply-harness-patches.mjs --check
```

Use `--agent-dir <dir>` in any mode to select a staged or non-default agent directory. The script checks the exact package name and version and uses Git's forward and reverse checks. `already applied` means the reverse check succeeds and the forward check does not; no files are written for that package. `--check` is read-only and exits 0 only if both patches are already applied. `--dry-run` is read-only and exits 0 if both patches are already applied or can be applied. An unexpected baseline is a conflict: restore the documented baseline before retrying. Each package patch is applied as a whole; the two packages are independent, so one may be applied even if the other fails. The packages do not need to be in a Git repository.

Reinstalling or upgrading either package can overwrite the edits. Reapply after a reinstall of the pinned baseline; re-review and update the patch before using a new package version. Load the updated packages in a fresh harness session or orchestrator as applicable.

## Why a patch series

- **Repository-owned diffs and apply procedure (chosen):** reviewable and repeatable without vendoring packages or hiding machine-local prerequisites.
- **Upstream issue or PR (follow-up):** propose source-level fixes at [EstebanForge/pi-extensions](https://github.com/EstebanForge/pi-extensions) and [purboo/pi-durable-subagents](https://github.com/purboo/pi-durable-subagents). No upstream issues or PRs were filed: upstream credentials were not available and submission was out of scope.
- **Vertebral-side guard:** `npm run check` runs the static guard for Vertebral's own launches. A global `child_process` monkeypatch from an extension was rejected: it would silently change third-party runtime behavior, and the repository's static check could not verify that behavior.
