#!/usr/bin/env node
// Apply or verify the pinned Windows console-hiding patches on installed harness packages.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const gitRepositoryVariables = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"]);
const patchDir = fileURLToPath(new URL("../patches/harness-windows-hide/", import.meta.url));
const patches = [
	{
		name: "@estebanforge/pi-antigravity-bridge",
		version: "1.10.9",
		directory: "npm/node_modules/@estebanforge/pi-antigravity-bridge",
		file: "antigravity-bridge-1.10.9-winhide.patch",
	},
	{
		name: "pi-durable-subagents",
		version: "1.8.2",
		directory: "vendor/pi-durable-subagents",
		file: "durable-subagents-1.8.2-winhide.patch",
	},
];

const usage = `Usage: node scripts/apply-harness-patches.mjs [--agent-dir <dir>] [--check | --dry-run]
  With no mode flag, apply missing patches and verify both packages are patched.
  --agent-dir <dir>  Agent directory (default: ~/.vertebral/agent).
  --check            Read-only; exit 0 only if both patches are already applied.
  --dry-run          Read-only; exit 0 if both patches are applied or applicable.
  --help             Print this help.
Requires git on PATH and both pinned package baselines (see patches/harness-windows-hide/README.md).`;

function main() {
	const { values } = parseArgs({
		options: { "agent-dir": { type: "string" }, check: { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } },
	});
	if (values.help) {
		console.log(usage);
		return;
	}
	if (values.check && values["dry-run"]) throw new Error("Choose either --check or --dry-run.");
	if (values["agent-dir"]?.trim() === "") throw new Error("--agent-dir requires a non-empty path.");

	const agentDir = resolve(values["agent-dir"] ?? join(homedir(), ".vertebral", "agent"));
	const mode = values.check ? "check" : values["dry-run"] ? "dry-run" : "apply";
	for (const patch of patches) {
		const label = `${patch.name}@${patch.version}`;
		try {
			const status = processPatch(patch, join(agentDir, patch.directory), mode);
			console.log(`${label}: ${status}`);
			if (status === "not applied") process.exitCode = 1;
		} catch (error) {
			console.error(`${label}: ${error.message}`);
			process.exitCode = 1;
		}
	}
}

function processPatch(patch, directory, mode) {
	const manifestPath = join(directory, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new Error(`cannot read package metadata at ${manifestPath}; check the install or --agent-dir (${error.message})`);
	}
	if (manifest?.name !== patch.name || manifest?.version !== patch.version) {
		throw new Error(
			`package mismatch at ${manifestPath}: expected ${patch.name}@${patch.version}, found ${manifest?.name ?? "<missing name>"}@${manifest?.version ?? "<missing version>"}; use the pinned package or re-review the patch`,
		);
	}

	const cwd = realpathSync(directory);
	const patchPath = join(patchDir, patch.file);
	try {
		readFileSync(patchPath);
	} catch (error) {
		throw new Error(`cannot read patch at ${patchPath}: ${error.message}`);
	}
	const forward = checkPatch(cwd, patchPath, ["--check"]);
	const reverse = checkPatch(cwd, patchPath, ["--reverse", "--check"]);
	if (forward.status === 0 && reverse.status === 0) {
		throw new Error(`conflict: baseline at ${directory} is ambiguous; both forward and reverse checks passed`);
	}
	if (reverse.status === 0) return "already applied";
	if (forward.status !== 0) {
		throw new Error(`conflict: baseline at ${directory} differs; restore the documented baseline (${gitError(forward)})`);
	}
	if (mode === "check") return "not applied";
	if (mode === "dry-run") return "would apply";

	// Keep all hunks for the package in one invocation, without --reject or --3way.
	const applied = gitApply(cwd, patchPath, []);
	if (applied.status !== 0) throw new Error(`apply failed at ${directory}: ${gitError(applied)}`);
	const verified = gitApply(cwd, patchPath, ["--reverse", "--check"]);
	if (verified.status !== 0) throw new Error(`applied but verification failed at ${directory}: ${gitError(verified)}`);
	return "applied";
}

function checkPatch(cwd, patchPath, flags) {
	const result = gitApply(cwd, patchPath, flags);
	if (result.status === 0) return result;
	const diagnostics = result.stderr.split(/\r?\n/).filter((line) => /^(?:error|fatal): /.test(line));
	if (diagnostics.length > 0 && diagnostics.every((line) => /^error: (?:patch failed: |.*: patch does not apply$)/.test(line))) return result;
	throw new Error(`git apply ${flags.join(" ")} failed at ${cwd}: ${gitError(result)}`);
}

function gitApply(cwd, patchPath, flags) {
	// In a parent worktree Git could silently skip package-relative paths.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitRepositoryVariables.has(key.toUpperCase())));
	env.GIT_CEILING_DIRECTORIES = dirname(cwd);
	const result = spawnSync("git", ["-c", "core.longpaths=true", "-c", "apply.ignoreWhitespace=no", "-c", "core.autocrlf=false", "apply", "-p1", "--whitespace=nowarn", ...flags, patchPath], {
		cwd,
		env,
		encoding: "utf8",
		windowsHide: true,
	});
	if (result.error?.code === "ENOENT") throw new Error("git was not found on PATH; install or locate git and retry");
	if (result.error) throw new Error(`could not run git apply: ${result.error.message}`);
	if (result.signal) throw new Error(`git apply was terminated by ${result.signal}`);
	return result;
}

function gitError(result) {
	return result.stderr.trim() || `git apply exited ${result.status}`;
}

try {
	main();
} catch (error) {
	console.error(`${error.message}\n${usage}`);
	process.exitCode = 1;
}
