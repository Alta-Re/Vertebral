# Publishing @vertebral packages — the permanent path

**Status:** trusted publishing (OIDC). No credential is stored in the repository, in an environment, or on a maintainer's
machine once the bootstrap below is done. This file exists because the previous arrangement was a 2FA-bypass token and
that class of credential is being retired by npm for direct publishing.

## Why there is no token

`publish-npm.yml` mints a short-lived OIDC token from GitHub, and npm accepts it **only** when the run comes from the
repository, workflow and environment recorded on each package as a Trusted Publisher. That is stricter than a token: a
credential from any other repository, branch or workflow is refused, and it cannot be copied out and reused.

Measured, not assumed (runs `49094790055`, `49195904320`): publishing with an automation token now stops at

```
npm error code EOTP
npm error This operation requires a one-time password.
npm notice npm tokens that bypass 2FA are being restricted for account changes and direct publishing.
```

So the token path is a dead end that looks open. Do not reintroduce it.

## The one-time bootstrap

npm can only attach a Trusted Publisher to a package that **already exists** on the registry, so the first step is to
claim the names. Ten of the eleven have never been published; `@vertebral/cli` already has `1.8.0`.

```bash
cd C:/00_Workspace/02_Vertebral
npm login                                   # interactive; needs the npm OTP
node scripts/claim-npm-names.mjs --dry-run  # prints the plan, touches nothing
node scripts/claim-npm-names.mjs            # publishes 0.0.0-stage under the `stage` tag
```

The placeholders are `0.0.0-stage` on the `stage` tag: `latest` and `next` are untouched, any name that already answers
200 is skipped, and the script re-checks the registry afterwards instead of trusting npm's exit code. This is the same
pattern `@vertebral/cli` already carries (`0.0.0-stage` sits beside `1.8.0`).

Then, on npmjs.com, for **each of the eleven packages** — package → Settings → Trusted Publisher → GitHub Actions:

| Field                  | Value            |
| ---------------------- | ---------------- |
| Organization or user   | `mikelpixel7`    |
| Repository             | `Vertebral`      |
| Workflow filename      | `publish-npm.yml`|
| Environment            | `npm-publish`    |

Finally, in this order:

1. Delete the `NPM_TOKEN` repository secret (it should have no reader left).
2. Remove the bootstrap branch in `publish-npm.yml` that reads it, and the warning that names it. A branch kept "just in
   case" is how the previous secret ended up named after a typo.

## Publishing a release

Dispatch the workflow by hand — it has no tag trigger on purpose, and defaults to a dry run:

```bash
# via the Actions UI: publish-npm → Run workflow → dry_run unset (true) → Run
# real publish: dry_run unchecked, tag: next
```

Verify the result against the registry rather than against the run's conclusion:

```bash
for p in pi-agent-core pi-ai chord pi-codemode cli pi-durable pi-env pi-mcp pi-schema pi-telemetry pi-tui; do
  printf '%-24s %s\n' "@vertebral/$p" "$(curl -s -o /dev/null -w '%{http_code}' "https://registry.npmjs.org/@vertebral%2F$p")"
done
```

Every name must answer 200 and the run's log must carry `Provenance statement published to transparency log` for each
package. A run that exits 0 while a package is missing is the failure this check exists to catch.

`tag` defaults to `next` because `0.1.0` sorts below `1.8.0` and npm refuses to move `latest` backwards. Promoting is a
deliberate, separate act:

```bash
npm dist-tag add @vertebral/cli@0.1.0 latest   # only when that is what the product means
```

## Failure modes and what they mean

| Symptom                                  | Meaning                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `EOTP`                                   | A token is being used where OIDC is required, or 2FA blocks the write    |
| `404` on `npm publish`                   | The name was never claimed — run `scripts/claim-npm-names.mjs` first     |
| `403` naming the repository/workflow     | A Trusted Publisher field does not match this repo, workflow or env      |
| Two `Provenance` lines missing           | The tarball went out unattested; investigate before calling it shipped   |
| Exit 0 with a `404` on the registry      | The run did not publish what it said it did; re-dispatch, then read      |
