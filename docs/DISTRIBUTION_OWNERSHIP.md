# Distribution ownership (ESC-2026-12-12-A)

Decision taken by Lain on 2026-12-12 under Angel Gomez's explicit grant of ownership over Vertebral delivery.
It supersedes the recommendation list that stood open for the owner all day: **strip** the upstream distribution
channel, **keep** the source of everything we build, and **own** a channel of our own when one is created.

## What was stripped and why

Three things in this repository published our builds into earendil-works' distribution channel, under their name:

| what | where it went | what it said about us |
|---|---|---|
| nightly macOS DMG | `pkg.earendil.com`, app `pi-mac`, `nightly` channel | signed as `Developer ID Application: Armin Ronacher (TEAMID)`, notarized with their Apple credentials, updated through their Sparkle appcast |
| release announcement | R2 bucket `pi-artifacts` | each verified release written into their version feed behind `pi.dev/api/latest-version` |
| cloud bundle | R2 bucket `pi-ui` in their Cloudflare account | our web UI served under `pi/ui/` as part of their product |

A signature is an assertion of authorship. Shipping a build we wrote, signed with someone else's Developer ID
and served from someone else's domain, is not a hosting convenience; it is a false statement about who made the
artifact. That reasoning, not the $99/year, is why the answer was strip rather than leave.

The reachability argument was settled and discarded as irrelevant: `pkg.earendil.com` answers `200`, so the
blocks were authorization, not infrastructure. Availability is not permission.

## What changed

- `.github/workflows/p2-mac-nightly.yml` — **deleted**. `apps/p2-mac/` remains, unchanged: the app source, its
  packaging script and `release-secrets.sh` are ours and stay. What is gone is the nightly job that signed and
  published it as somebody else's app.
- `.github/workflows/build-binaries.yml` — the `announce-pi-dev-release` job is **removed**, together with its
  three wirings (`needs` on `publish-github-release`, `needs` and `if:` on `cleanup-draft-github-release`). A
  fourth wiring mistake was avoided deliberately: dropping only `needs` would have left
  `needs.announce-pi-dev-release.result != 'success'` reading `null != 'success'` → `true`, making the cleanup
  job run on every release.
- `.github/workflows/build-binaries.yml` — the job's **verification half is kept** as
  `verify-published-packages`, which runs `scripts/publish-release-announcement.mjs --verify-only --version X`.
  It asserts that every public workspace package resolves from the registry at the release version and that each
  tarball is downloadable, and writes nothing anywhere. A release must not be published if that fails, and
  dropping the gate along with the channel would have been the loss of a check disguised as a cleanup.
- `.github/workflows/p2-cloud-bundle.yml` — the endpoint, bucket, and credential names are now ours:
  `vars.VERTEBRAL_R2_ENDPOINT`, `vars.VERTEBRAL_CLOUD_BUNDLE_BUCKET`, `secrets.VERTEBRAL_R2_ACCESS_KEY_ID`,
  `secrets.VERTEBRAL_R2_SECRET_ACCESS_KEY`. The Cloudflare account id and the `pi-ui` bucket in the file were
  earendil-works', inherited from upstream `c5d98a78e`. Unset configuration skips the upload with a named
  reason and still runs the build, so a missing credential never looks like a broken build.

`scripts/publish-release-announcement.mjs` keeps its R2 code paths for the day we have a bucket of our own; the
default in this repository is `--verify-only`, which touches no network destination except the npm registry.

## What this costs, said plainly

- **No macOS build is published anywhere.** `apps/p2-mac/` builds only for someone with an Apple Developer ID.
  Until we own one, that app has no distribution path. That is the price of not shipping under a false identity.
- **No version feed.** `pi.dev/api/latest-version` is theirs and no longer learns about our releases.
- **The cloud bundle upload is inert** until the four values above exist. Radius serving `pi/ui/` stops seeing new
  builds from us.

## What only the owner can still do

1. Decide whether we create a channel (Cloudflare R2 bucket + API token; Apple Developer ID + notarization key
   for the macOS app, currently $99/year) — spending, so not a decision an agent may take.
2. Set the four configuration values above once that channel exists.
3. **npm trusted publishing (done):** trusted publishers are registered for both `publish-npm.yml` (manual
   dispatch) and `build-binaries.yml` (tag push) on all 11 public packages via `npm trust github` (repeatable with
   `scripts/trust-publishers.mjs`), environment `npm-publish`, permission publish. No `NPM_TOKEN` is needed;
   publishing on a tag push happens from `build-binaries.yml` and can also be dispatched manually.

## Platform support (2026-12-12): Windows for now

Angel's decision, in his words: *"i dont wanna pay for mac up ... then windows only it is for now"*. A signed, notarized
macOS app needs a paid Apple Developer account, and we will not buy one for now.

What that means as a claim, stated so nobody has to infer it:

| surface | status |
|---|---|
| Windows | the supported platform |
| macOS app (`apps/p2-mac/`) | **suspended, source kept.** It builds only for someone with an Apple Developer ID; no nightly, no DMG, no channel. Revivable the day a developer account exists. |
| macOS / Linux as a *product* claim | not supported. We do not test them as products, so we do not ship them as if we did. |
| Linux CI (`ubuntu-latest`) | build and test infrastructure, not a product-support claim |
| `pi-darwin-*` in `build-binaries.yml`, `darwin-*` in `env.yml` / `env-daemons.yml`, the macOS job in `nix.yml` | **left unchanged, deliberately.** Those are cross-platform CLI and daemon builds on GitHub-hosted runners; they need no Apple account and cost no money on a public repository. Turning them off would be a different decision from "do not buy an Apple Developer ID", and it is not one I will take on his behalf at midnight. Flagged here so it stays a live question rather than an accident. |

Unsupported is not the same as broken: the macOS tree stays in the repository, and anyone who wants a DMG can build one
with their own developer account. What we will not do is ship a build we cannot sign under our own name.

## Still open, not fixed here

- ~~`.github/workflows/issue-analysis.yml` authorizes labels by checking membership of `earendil-works/staff`.~~
  **Resolved 2026-12-12 (ESC-2026-12-12-C, cited as B when this line was first written): deleted.** It needed four pieces of upstream setup to run at all — a
  `pi-analyze` environment, a `PI_AUTH_JSON` secret, an `EARENDIL_ORG_READ_TOKEN` able to read another organization's
  membership, and a `PI_GIST_TOKEN` — none of which we have or want. A gate whose second condition cannot be satisfied
  has no benefit and a real cost: a failed-action mail every time somebody labels an issue. Repairing it against
  `repos.getCollaboratorPermissionLevel` is the option if triage automation is ever wanted; it is not what we bought
  by deleting an upstream bot.
- The `pi-model-upload` environment inherited from upstream is renamed `vertebral-cloud-bundle`, and it is the last
  inherited constant this repository names. Whoever creates it and sets the four `VERTEBRAL_*` values above should
  create it under that name; until then the upload skips with a named reason.
- `.pi/skills/release.md` described the removed announce job as a required step. It now describes what happens
  instead; if it disagrees with this file, this file is the decision record.
