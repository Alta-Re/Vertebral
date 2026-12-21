import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RECOVERY_PATCHES, TARGET_PACKAGE } from "./apply-dsa-recovery-patches.mjs";

const applicatorScript = fileURLToPath(new URL("./apply-dsa-recovery-patches.mjs", import.meta.url));
const acceptanceSuite = fileURLToPath(new URL("./dsa-recovery.test.mjs", import.meta.url));
const patchDir = fileURLToPath(new URL("../patches/harness-dsa-recovery/", import.meta.url));
const winhidePatchPath = fileURLToPath(
	new URL("../patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch", import.meta.url),
);

function runApplicator(agentDir, args = [], extraEnv) {
	return spawnSync(process.execPath, [applicatorScript, "--agent-dir", agentDir, ...args], {
		env: extraEnv ?? process.env,
		encoding: "utf8",
		windowsHide: true,
	});
}

test("patch series directory contains all 7 ordered 1.8.2 unified diffs documented in README with zero trailing whitespace", async () => {
	const readme = await readFile(join(patchDir, "README.md"), "utf8");
	assert.equal(RECOVERY_PATCHES.length, 7);
	assert.equal(RECOVERY_PATCHES[0], "00-vertebral-compat.patch");
	for (const file of RECOVERY_PATCHES) {
		const full = join(patchDir, file);
		const text = await readFile(full, "utf8");
		assert.match(text, /^diff --git a\/dist\//m, `${file} must contain package-relative a/dist/ diffs`);
		assert.ok(readme.includes(file), `README.md must document ${file}`);
		for (const [idx, line] of text.split(/\r?\n/).entries()) {
			assert.equal(/[ \t]$/.test(line), false, `${file}:${idx + 1} must not have trailing whitespace`);
		}
	}
	const winhideText = await readFile(winhidePatchPath, "utf8");
	assert.match(winhideText, /core\.longpaths=true.*windowsHide: true/);
	for (const [idx, line] of winhideText.split(/\r?\n/).entries()) {
		assert.equal(/[ \t]$/.test(line), false, `durable-subagents-1.8.2-winhide.patch:${idx + 1} must not have trailing whitespace`);
	}
});

test("applicator CLI flags: --help, mutually exclusive modes, empty --agent-dir, missing package, wrong versions (1.8.1 & 9.9.9)", async (t) => {
	const help = runApplicator("unused", ["--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /^Usage: node scripts\/apply-dsa-recovery-patches\.mjs/);

	const both = runApplicator("unused", ["--check", "--dry-run"]);
	assert.equal(both.status, 1);
	assert.match(both.stderr, /Choose either --check or --dry-run/);

	const empty = runApplicator("   ");
	assert.equal(empty.status, 1);
	assert.match(empty.stderr, /--agent-dir requires a non-empty path/);

	const tmp = await mkdtemp(join(tmpdir(), "vertebral-dsa182-missing-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));
	const missing = runApplicator(tmp);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /cannot read package metadata/);

	const wrongDir = join(tmp, TARGET_PACKAGE.directory);
	await mkdir(wrongDir, { recursive: true });
	for (const badVer of ["1.8.1", "9.9.9"]) {
		await writeFile(join(wrongDir, "package.json"), JSON.stringify({ name: "pi-durable-subagents", version: badVer }));
		const wrong = runApplicator(tmp);
		assert.equal(wrong.status, 1);
		assert.match(
			wrong.stderr,
			new RegExp(`expected pi-durable-subagents@1\\.8\\.2, found pi-durable-subagents@${badVer.replaceAll(".", "\\.")}`),
		);
	}
});

test("acceptance suite fails closed when PI_DSA_182_TGZ and PI_DSA_182_DIR are unset", () => {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([k]) => !["PI_DSA_182_TGZ", "PI_DSA_182_DIR"].includes(k.toUpperCase()) && !k.toUpperCase().startsWith("NODE_TEST_"),
		),
	);
	const res = spawnSync(process.execPath, ["--test", acceptanceSuite], {
		env,
		encoding: "utf8",
		windowsHide: true,
	});
	assert.notEqual(res.status, 0, "acceptance suite must fail instead of skipping when pinned 1.8.2 fixture is missing");
	assert.match(res.stdout + res.stderr, /PI_DSA_182_TGZ|PI_DSA_182_DIR/);
});
