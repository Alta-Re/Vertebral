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

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PLACEHOLDER_VERSION = "0.0.1-stage.0";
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

if (!dryRun) {
	// One preflight, so a 0-of-10 run is never the first evidence that the shell is not logged in. npm's own message
	// goes to the operator verbatim; this script does not paraphrase an auth error.
	const who = spawnSync("npm", ["whoami"], { encoding: "utf8", shell: process.platform === "win32" });
	if (who.status !== 0) {
		console.error("not logged in to npm - run `npm login` in this shell first. npm said:");
		console.error((who.stderr || who.stdout || "(nothing)").trim().split("\n").map((l) => `  ${l}`).join("\n"));
		process.exit(1);
	}
	console.log(`logged in as ${(who.stdout || "").trim()}.`);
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
	let output = { stdout: "", stderr: "" };
	try {
		writeFileSync(join(dir, "package.json"), `${JSON.stringify(placeholderManifest(entry.name), null, 2)}\n`);
		console.log(`  claim  @vertebral/${entry.name}@${PLACEHOLDER_VERSION} --tag ${PLACEHOLDER_TAG}`);
		// stdin is inherited so npm can still prompt for a one-time password; stdout/stderr are captured so that a
		// failure prints npm's own reason. The first version inherited all three, and a 0-of-10 run told the operator
		// nothing about why - a verification script that hides the cause is worse than no script.
		const args = ["publish", "--access", "public", "--tag", PLACEHOLDER_TAG];
		if (process.env.NPM_OTP) args.push(`--otp=${process.env.NPM_OTP}`);
		// npm's otplease() (lib/utils/auth.js) only runs the browser/OTP approval flow when BOTH stdin and stdout are
		// a TTY; with stdout piped it throws EOTP and prints a URL instead of waiting for the approval. So in an
		// interactive terminal (the operator's shell) npm inherits all three streams and can complete browser 2FA;
		// when captured (CI, a redirect) output is piped so this script can still print npm's own error verbatim.
		const interactive = process.stdout.isTTY === true && !process.env.CLAIM_NONINTERACTIVE;
		if (interactive) {
			const res = spawnSync("npm", args, { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
			if (res.status !== 0) throw new Error(`npm exited ${res.status}`);
			continue;
		}
		output = spawnSync("npm", args, {
			cwd: dir,
			encoding: "utf8",
			stdio: ["inherit", "pipe", "pipe"],
			shell: process.platform === "win32",
		});
		if (output.stdout) process.stdout.write(output.stdout);
		if (output.stderr) process.stderr.write(output.stderr);
		if (output.status !== 0) throw new Error(`npm exited ${output.status}`);
	} catch (error) {
		failed++;
		console.error(`  FAILED @vertebral/${entry.name} - ${error.message}`);
		const detail = `${output.stderr || ""}${output.stdout || ""}`.trim();
		if (detail) console.error(detail.split("\n").map((line) => `    ${line}`).join("\n"));
		else console.error("    npm printed nothing, which means it never ran: check `npm whoami` before retrying.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Verify against the registry rather than trusting the exit codes - but wait for it. npm answers a publish with 202
// ("being processed and may take a few minutes") and the registry keeps returning 404 for a short while after that;
// probing once, immediately, reported a successful claim as "still absent" while all ten names had in fact landed.
const WAIT_MS = Number(process.env.CLAIM_WAIT_MS || 180000);
async function waitForPresent(name) {
	const deadline = Date.now() + WAIT_MS;
	let state = await registryState(`@vertebral/${name}`);
	while (state !== "present" && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 5000));
		state = await registryState(`@vertebral/${name}`);
	}
	return state;
}
const after = [];
for (const entry of missing) after.push({ name: entry.name, state: await waitForPresent(entry.name) });
const unclaimed = after.filter((entry) => entry.state !== "present");

console.log(`
claimed ${after.length - unclaimed.length} of ${after.length}.`);
for (const entry of unclaimed) console.error(`  still absent: @vertebral/${entry.name} (${entry.state}) after ${Math.round(WAIT_MS / 1000)}s`);

if (failed > 0 || unclaimed.length > 0) process.exit(1);
console.log("Every name exists now. Attach a Trusted Publisher to each one, then delete the NPM_TOKEN secret.");
