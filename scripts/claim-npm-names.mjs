#!/usr/bin/env node
// Claims the @vertebral names that do not exist yet, so that npm can attach a Trusted Publisher to each one.
//
// Why this exists: npm can only attach a trusted publisher to a package that already exists on the registry, and ten of
// the eleven @vertebral names have never been published. Publishing a placeholder at 0.0.0-stage under the `stage` tag
// creates the name without making it look like a release: `latest` stays untouched, `next` is untouched, and the real
// 0.1.0 goes out afterwards from GitHub Actions over OIDC with a signed provenance statement.
//
// The alternative - a 2FA-bypass token in a repository secret - is what npm is in the middle of restricting for direct
// publishing, and it leaves a credential to rotate. This script is run once, by a human, in a logged-in shell.
//
// Usage:
//   node scripts/claim-npm-names.mjs            # asks npm to publish each missing name
//   node scripts/claim-npm-names.mjs --dry-run  # prints the plan and touches nothing
//
// It is idempotent: a name that already answers 200 on the registry is skipped, so running it twice is harmless.
// It never publishes a version of a package that exists, and it never publishes to `latest`.

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PLACEHOLDER_VERSION = "0.0.0-stage";
const PLACEHOLDER_TAG = "stage";
const WANTED = [
	"pi-agent-core",
	"pi-ai",
	"chord",
	"pi-codemode",
	"pi-durable",
	"pi-env",
	"pi-mcp",
	"pi-schema",
	"pi-telemetry",
	"pi-tui",
	// @vertebral/cli already exists (1.8.0), so it is deliberately absent: a placeholder must never touch a live name.
];

const dryRun = process.argv.includes("--dry-run");

/** A name is claimable when the registry says 404. Anything else - 200, 401, a timeout - means "do not touch". */
async function registryState(name) {
	const url = `https://registry.npmjs.org/${name.replace("/", "%2F")}`;
	try {
		const response = await fetch(url, { method: "GET" });
		if (response.status === 404) return "absent";
		if (response.ok) return "present";
		return `unknown(${response.status})`;
	} catch (error) {
		return `unknown(${error.message})`;
	}
}

function placeholderManifest(name) {
	return {
		name: `@vertebral/${name}`,
		version: PLACEHOLDER_VERSION,
		description: `Placeholder that reserves the @vertebral/${name} name. The real release is published from GitHub Actions with a signed provenance statement.`,
		license: "MIT",
		repository: { type: "git", url: "git+https://github.com/mikelpixel7/Vertebral.git" },
		publishConfig: { access: "public" },
	};
}

const plan = [];
for (const name of WANTED) {
	const state = await registryState(`@vertebral/${name}`);
	plan.push({ name, state });
}

const missing = plan.filter((entry) => entry.state === "absent");
const skipped = plan.filter((entry) => entry.state !== "absent");

console.log(`claim-npm-names: ${WANTED.length} names checked, ${missing.length} absent, ${skipped.length} left alone.`);
for (const entry of skipped) console.log(`  skip   @vertebral/${entry.name} (${entry.state})`);

if (missing.length === 0) {
	console.log("Nothing to claim: every name already exists. Attach the trusted publishers next.");
	process.exit(0);
}

if (dryRun) {
	for (const entry of missing) console.log(`  would  @vertebral/${entry.name}@${PLACEHOLDER_VERSION} --tag ${PLACEHOLDER_TAG}`);
	process.exit(0);
}

let failed = 0;
for (const entry of missing) {
	const dir = mkdtempSync(join(tmpdir(), "claim-npm-name-"));
	try {
		writeFileSync(join(dir, "package.json"), `${JSON.stringify(placeholderManifest(entry.name), null, 2)}\n`);
		console.log(`  claim  @vertebral/${entry.name}@${PLACEHOLDER_VERSION} --tag ${PLACEHOLDER_TAG}`);
		execFileSync("npm", ["publish", "--access", "public", "--tag", PLACEHOLDER_TAG], {
			cwd: dir,
			stdio: "inherit",
			// npm on Windows resolves through npm.cmd; shell:true keeps this working in cmd, PowerShell and bash.
			shell: process.platform === "win32",
		});
	} catch {
		failed++;
		console.error(`  FAILED @vertebral/${entry.name} - the placeholder did not publish`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Verify against the registry rather than trusting the exit codes: a publish that reports success and leaves a 404 is
// exactly the class of thing this project has been fixing.
const after = [];
for (const entry of missing) after.push({ name: entry.name, state: await registryState(`@vertebral/${entry.name}`) });
const unclaimed = after.filter((entry) => entry.state !== "present");

console.log(`\nclaimed ${after.length - unclaimed.length} of ${after.length}.`);
for (const entry of unclaimed) console.error(`  still absent: @vertebral/${entry.name} (${entry.state})`);

if (failed > 0 || unclaimed.length > 0) process.exit(1);
console.log("Every name exists now. Attach a Trusted Publisher to each one, then delete the NPM_TOKEN secret.");
