#!/usr/bin/env node
/**
 * Register GitHub Actions npm trusted publishers for every public workspace package.
 *
 * Requirements:
 * - An authenticated npm session with 2FA enabled. `npm trust github` triggers a browser OTP
 *   prompt per command; npm's web confirmation page offers "skip two-factor authentication for
 *   the next 5 minutes" for bulk runs.
 * - npm >= 12 for `--allow-publish` (for example, run with npm 12+ on PATH or invoke npm via
 *   `npx -y npm@12.2.3`).
 *
 * Usage:
 *   node scripts/trust-publishers.mjs [options]
 *
 * Options:
 *   --dry-run                Print planned `npm trust github` commands without writing to npm
 *   --file <workflow>        Workflow filename to register (repeatable or comma-separated;
 *                            default: build-binaries.yml,publish-npm.yml)
 *   --repo <owner/repo>      Override GitHub repository (default: resolved from each package's
 *                            package.json repository.url, fallback mikelpixel7/Vertebral)
 *   --env <name>             GitHub Actions environment name (default: npm-publish)
 *   --help                   Show this help text
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_FILES = ["build-binaries.yml", "publish-npm.yml"];
const DEFAULT_REPO = "mikelpixel7/Vertebral";
const DEFAULT_ENV = "npm-publish";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
	console.log(`Usage: node scripts/trust-publishers.mjs [options]

Options:
  --dry-run                Print planned registrations without modifying npm
  --file <workflow>        Workflow file (repeatable or comma-separated;
                           default: ${DEFAULT_FILES.join(",")})
  --repo <owner/repo>      Override GitHub repo (default: package.json repository.url
                           or ${DEFAULT_REPO})
  --env <name>             GitHub Actions environment (default: ${DEFAULT_ENV})
  --help                   Show this help`);
}

function parseArgs(argv) {
	const files = [];
	let dryRun = false;
	let repoOverride = null;
	let envName = DEFAULT_ENV;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			usage();
			process.exit(0);
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--file") {
			const value = argv[++i];
			if (!value || value.startsWith("--")) throw new Error("--file requires a workflow filename");
			for (const entry of value.split(",")) {
				const trimmed = entry.trim();
				if (trimmed) files.push(trimmed);
			}
			continue;
		}
		if (arg === "--repo") {
			const value = argv[++i];
			if (!value || value.startsWith("--")) throw new Error("--repo requires an <owner/repo> value");
			repoOverride = value.trim();
			continue;
		}
		if (arg === "--env") {
			const value = argv[++i];
			if (!value || value.startsWith("--")) throw new Error("--env requires an environment name");
			envName = value.trim();
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}

	return {
		dryRun,
		files: files.length > 0 ? [...new Set(files)] : DEFAULT_FILES,
		repoOverride,
		envName,
	};
}

function parseGitHubRepo(repository) {
	const raw = typeof repository === "string" ? repository : repository?.url;
	if (typeof raw !== "string") return null;
	const match = raw.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?(?:[#?].*)?$/i);
	return match ? match[1] : null;
}

function loadPublicWorkspacePackages() {
	const packagesDir = join(repoRoot, "packages");
	const packages = [];
	for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const manifestPath = join(packagesDir, entry.name, "package.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (manifest.private === true || !manifest.name) continue;
		packages.push({
			name: manifest.name,
			repo: parseGitHubRepo(manifest.repository) ?? DEFAULT_REPO,
		});
	}
	return packages.sort((a, b) => a.name.localeCompare(b.name));
}

function runNpm(args, options = {}) {
	const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
	return spawnSync(npmBin, args, {
		encoding: "utf8",
		shell: process.platform === "win32",
		...options,
	});
}

function listTrustedPublishers(packageName) {
	const result = runNpm(["trust", "list", packageName, "--json"], { stdio: ["ignore", "pipe", "pipe"] });
	if (result.error) {
		throw new Error(`Failed to run npm trust list for ${packageName}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
		throw new Error(`npm trust list ${packageName} failed (exit ${result.status}):\n${output}`);
	}
	return result.stdout ?? "";
}

function entryMatches(entry, { file, repo, envName }) {
	if (!entry || typeof entry !== "object") return false;
	const claims = entry.claims && typeof entry.claims === "object" ? entry.claims : entry;
	const entryRepo = claims.repository ?? claims.repo ?? entry.repository ?? entry.repo ?? "";
	const entryFile = claims.file ?? claims.workflow ?? claims.workflow_ref ?? entry.file ?? entry.workflow ?? "";
	const entryEnv = claims.environment ?? claims.env ?? entry.environment ?? entry.env ?? "";

	const repoMatches = typeof entryRepo === "string" && entryRepo.toLowerCase() === repo.toLowerCase();
	const fileMatches =
		typeof entryFile === "string" &&
		(entryFile === file || entryFile.endsWith(`/${file}`) || entryFile.includes(`/${file}@`));
	const envMatches = typeof entryEnv === "string" && entryEnv === envName;
	return repoMatches && fileMatches && envMatches;
}

function hasTrustedPublisher(listOutput, target) {
	const trimmed = listOutput.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed);
			const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed.trust) ? parsed.trust : [parsed];
			return entries.some((entry) => entryMatches(entry, target));
		} catch {
			// Fall back to plain-text matching below when npm does not emit JSON.
		}
	}
	const repoLower = target.repo.toLowerCase();
	return trimmed.split(/\r?\n\s*\r?\n/).some((block) => {
		const lower = block.toLowerCase();
		return lower.includes(repoLower) && block.includes(target.file) && block.includes(target.envName);
	});
}

const { dryRun, files, repoOverride, envName } = parseArgs(process.argv.slice(2));
const packages = loadPublicWorkspacePackages();

console.log(
	`${dryRun ? "[dry-run] " : ""}Checking trusted publishers for ${packages.length} packages ` +
		`(workflows: ${files.join(", ")}, env: ${envName})...`,
);

let existing = 0;
let registered = 0;
let planned = 0;
const failures = [];

for (const pkg of packages) {
	const repo = repoOverride ?? pkg.repo;
	let listOutput;
	try {
		listOutput = listTrustedPublishers(pkg.name);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`FAIL ${pkg.name}: ${message}`);
		failures.push(`${pkg.name}: ${message}`);
		continue;
	}

	for (const file of files) {
		if (hasTrustedPublisher(listOutput, { file, repo, envName })) {
			console.log(`  ok   ${pkg.name} (${file}, ${repo}, ${envName})`);
			existing++;
			continue;
		}

		const args = [
			"trust",
			"github",
			pkg.name,
			"--file",
			file,
			"--repo",
			repo,
			"--env",
			envName,
			"--allow-publish",
			"--yes",
		];

		if (dryRun) {
			console.log(`  plan npm ${args.join(" ")}`);
			planned++;
			continue;
		}

		console.log(`  add  ${pkg.name} (${file}, ${repo}, ${envName})`);
		const result = runNpm(args, { stdio: "inherit" });
		if (result.error || result.status !== 0) {
			const reason = result.error ? result.error.message : `exit ${result.status}`;
			console.error(`  FAIL ${pkg.name} (${file}): ${reason}`);
			failures.push(`${pkg.name} (${file}): ${reason}`);
			continue;
		}
		registered++;
	}
}

console.log("\nSummary:");
console.log(`  packages:   ${packages.length}`);
console.log(`  workflows:  ${files.join(", ")}`);
console.log(`  existing:   ${existing}`);
if (dryRun) {
	console.log(`  planned:    ${planned}`);
} else {
	console.log(`  registered: ${registered}`);
}
console.log(`  failures:   ${failures.length}`);

if (failures.length > 0) {
	process.exit(1);
}
