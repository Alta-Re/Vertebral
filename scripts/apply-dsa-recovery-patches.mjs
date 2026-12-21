#!/usr/bin/env node
// Apply or verify the ordered VER-DSA-RECOVERY-001 patch series on installed pi-durable-subagents@1.8.2.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const gitRepositoryVariables = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"]);
const patchDir = fileURLToPath(new URL("../patches/harness-dsa-recovery/", import.meta.url));
const winhidePatchPath = fileURLToPath(new URL("../patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch", import.meta.url));

export const TARGET_PACKAGE = {
	name: "pi-durable-subagents",
	version: "1.8.2",
	directory: "vendor/pi-durable-subagents",
};

export const RECOVERY_PATCHES = [
	"00-vertebral-compat.patch",
	"01-single-writer-and-journal-guard.patch",
	"02-per-wid-quarantine-and-startup-status.patch",
	"03-slot-reconciliation-and-idempotent-hold.patch",
	"04-windows-fence-scan-bounds-and-sweep-shutdown.patch",
	"05-event-log-interior-crc-failover.patch",
	"06-exec-phase-timestamps-and-stall-distinction.patch",
];

const usage = `Usage: node scripts/apply-dsa-recovery-patches.mjs [--agent-dir <dir>] [--check | --dry-run]
  With no mode flag, apply missing VER-DSA-RECOVERY-001 patches and verify the series is applied.
  --agent-dir <dir>  Agent directory (default: ~/.vertebral/agent).
  --check            Read-only; exit 0 only if all ${RECOVERY_PATCHES.length} patches are already applied.
  --dry-run          Read-only; exit 0 if all ${RECOVERY_PATCHES.length} patches are applied or applicable.
  --help             Print this help.
Requires git on PATH and ${TARGET_PACKAGE.name}@${TARGET_PACKAGE.version} with patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch already applied.`;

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
	const label = `${TARGET_PACKAGE.name}@${TARGET_PACKAGE.version} (dsa-recovery)`;
	const status = processSeries(join(agentDir, TARGET_PACKAGE.directory), mode);
	console.log(`${label}: ${status}`);
	if (status === "not applied") process.exitCode = 1;
}

function touchedFilesOf(patchPaths) {
	const files = new Set();
	for (const patchPath of patchPaths) {
		let text;
		try {
			text = readFileSync(patchPath, "utf8");
		} catch (error) {
			throw new Error(`cannot read patch at ${patchPath}: ${error.message}`);
		}
		for (const match of text.matchAll(/^--- a\/(.+)$/gm)) {
			files.add(match[1].trim());
		}
		for (const match of text.matchAll(/^\+\+\+ b\/(.+)$/gm)) {
			files.add(match[1].trim());
		}
	}
	return [...files].sort();
}

function stageTouchedFiles(cwd, relPaths) {
	const stage = mkdtempSync(join(tmpdir(), "vertebral-dsa-recovery-stage-"));
	for (const rel of relPaths) {
		const src = join(cwd, rel);
		if (!existsSync(src)) continue;
		const dst = join(stage, rel);
		mkdirSync(dirname(dst), { recursive: true });
		copyFileSync(src, dst);
	}
	return stage;
}

function processSeries(directory, mode) {
	const manifestPath = join(directory, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new Error(`cannot read package metadata at ${manifestPath}; check the install or --agent-dir (${error.message})`);
	}
	if (manifest?.name !== TARGET_PACKAGE.name || manifest?.version !== TARGET_PACKAGE.version) {
		throw new Error(
			`package mismatch at ${manifestPath}: expected ${TARGET_PACKAGE.name}@${TARGET_PACKAGE.version}, found ${manifest?.name ?? "<missing name>"}@${manifest?.version ?? "<missing version>"}; use the pinned package or re-review the patch series`,
		);
	}

	const cwd = realpathSync(directory);
	const patchPaths = RECOVERY_PATCHES.map((file) => join(patchDir, file));
	const touched = touchedFilesOf(patchPaths);

	// Always enforce the winhide prerequisite (including when recovery patches are already applied).
	if (!existsSync(winhidePatchPath)) {
		throw new Error(`cannot read prerequisite patch at ${winhidePatchPath}`);
	}
	const winhideRev = checkPatch(cwd, winhidePatchPath, ["--reverse", "--check"]);
	if (winhideRev.status !== 0) {
		const winhideFwd = checkPatch(cwd, winhidePatchPath, ["--check"]);
		if (winhideFwd.status === 0) {
			throw new Error(
				`prerequisite not applied at ${directory}: apply patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch first (node scripts/apply-harness-patches.mjs)`,
			);
		}
		throw new Error(
			`prerequisite conflict at ${directory}: patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch is neither applied nor applicable (${gitError(winhideRev)})`,
		);
	}

	// Stage touched files into a temp copy so multi-patch reverse/forward verification is exact and read-only.
	const fullReverseOk = verifyReverseStack(cwd, touched, patchPaths);
	const fullForwardOk = verifyForwardStack(cwd, touched, patchPaths);

	if (fullReverseOk && fullForwardOk) {
		throw new Error(`conflict: baseline at ${directory} is ambiguous; both forward and reverse series checks passed`);
	}
	if (fullReverseOk) return "already applied";

	// Support clean resume if a valid prefix of the ordered series was applied earlier.
	const appliedPrefix = detectAppliedPrefix(cwd, touched, patchPaths);
	if (appliedPrefix === null) {
		const firstFailure = firstForwardFailure(cwd, touched, patchPaths);
		throw new Error(`conflict: baseline at ${directory} differs; restore the documented baseline (${firstFailure})`);
	}

	if (mode === "check") return "not applied";
	if (mode === "dry-run") return appliedPrefix === 0 ? "would apply" : `would apply (${RECOVERY_PATCHES.length - appliedPrefix}/${RECOVERY_PATCHES.length} remaining)`;

	const pending = patchPaths.slice(appliedPrefix);
	for (const patchPath of pending) {
		const applied = gitApply(cwd, patchPath, []);
		if (applied.status !== 0) throw new Error(`apply failed for ${patchPath} at ${directory}: ${gitError(applied)}`);
	}
	if (!verifyReverseStack(cwd, touched, patchPaths)) {
		throw new Error(`applied but series reverse verification failed at ${directory}`);
	}
	return "applied";
}

function verifyReverseStack(cwd, touched, patchPaths) {
	const stage = stageTouchedFiles(cwd, touched);
	try {
		for (let i = patchPaths.length - 1; i >= 0; i--) {
			const result = checkPatch(stage, patchPaths[i], ["--reverse"]);
			if (result.status !== 0) return false;
		}
		return true;
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

function verifyForwardStack(cwd, touched, patchPaths) {
	const stage = stageTouchedFiles(cwd, touched);
	try {
		for (const patchPath of patchPaths) {
			const result = checkPatch(stage, patchPath, []);
			if (result.status !== 0) return false;
		}
		return true;
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

function detectAppliedPrefix(cwd, touched, patchPaths) {
	// Test k = 0 first (most common: unpatched baseline), then partial prefixes 1..n-1.
	for (let k = 0; k < patchPaths.length; k++) {
		const stage = stageTouchedFiles(cwd, touched);
		try {
			let ok = true;
			// Verify remaining patches k..n-1 apply cleanly forward.
			for (let i = k; i < patchPaths.length; i++) {
				const res = checkPatch(stage, patchPaths[i], []);
				if (res.status !== 0) {
					ok = false;
					break;
				}
			}
			if (!ok) continue;
			// Verify the full series n-1..0 then reverses cleanly back to baseline.
			for (let i = patchPaths.length - 1; i >= 0; i--) {
				const res = checkPatch(stage, patchPaths[i], ["--reverse"]);
				if (res.status !== 0) {
					ok = false;
					break;
				}
			}
			if (ok) return k;
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	}
	return null;
}

function firstForwardFailure(cwd, touched, patchPaths) {
	const stage = stageTouchedFiles(cwd, touched);
	try {
		for (const patchPath of patchPaths) {
			const result = checkPatch(stage, patchPath, []);
			if (result.status !== 0) return `${patchPath}: ${gitError(result)}`;
		}
		return "unknown conflict";
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

function checkPatch(cwd, patchPath, flags) {
	const result = gitApply(cwd, patchPath, flags);
	if (result.status === 0) return result;
	const diagnostics = result.stderr.split(/\r?\n/).filter((line) => /^(?:error|fatal): /.test(line));
	if (
		diagnostics.length > 0 &&
		diagnostics.every((line) =>
			/^error: (?:patch failed: |.*: patch does not apply$|.*: No such file or directory$|.*: already exists in working directory$)/.test(line),
		)
	) {
		return result;
	}
	throw new Error(`git apply ${flags.join(" ")} failed at ${cwd}: ${gitError(result)}`);
}

function gitApply(cwd, patchPath, flags) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitRepositoryVariables.has(key.toUpperCase())));
	env.GIT_CEILING_DIRECTORIES = dirname(cwd);
	const result = spawnSync(
		"git",
		["-c", "core.longpaths=true", "-c", "apply.ignoreWhitespace=no", "-c", "core.autocrlf=false", "apply", "-p1", "--whitespace=nowarn", ...flags, patchPath],
		{
			cwd,
			env,
			encoding: "utf8",
			windowsHide: true,
		},
	);
	if (result.error?.code === "ENOENT") throw new Error("git was not found on PATH; install or locate git and retry");
	if (result.error) throw new Error(`could not run git apply: ${result.error.message}`);
	if (result.signal) throw new Error(`git apply was terminated by ${result.signal}`);
	return result;
}

function gitError(result) {
	return result.stderr.trim() || `git apply exited ${result.status}`;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(`${error.message}\n${usage}`);
		process.exitCode = 1;
	}
}
