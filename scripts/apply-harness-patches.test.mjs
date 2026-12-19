import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./apply-harness-patches.mjs", import.meta.url));
const patchDir = new URL("../patches/harness-windows-hide/", import.meta.url);
const packages = [
	{
		name: "@estebanforge/pi-antigravity-bridge",
		version: "1.10.9",
		directory: "npm/node_modules/@estebanforge/pi-antigravity-bridge",
		patch: "antigravity-bridge-1.10.9-winhide.patch",
	},
	{
		name: "pi-durable-subagents",
		version: "1.8.1",
		directory: "vendor/pi-durable-subagents",
		patch: "durable-subagents-1.8.1-winhide.patch",
	},
];

async function fixture(t, agyState = "before", dsaState = agyState) {
	const root = await mkdtemp(join(tmpdir(), "vertebral-harness-patches-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const agent = join(root, "agent with spaces");
	const files = [];
	for (const [pkg, state] of [[packages[0], agyState], [packages[1], dsaState]]) {
		const directory = join(agent, pkg.directory);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version }));
		const patch = await readFile(new URL(pkg.patch, patchDir), "utf8");
		for (const section of patch.split(/^diff --git /m).slice(1)) {
			const path = join(directory, /^--- a\/(.+)$/m.exec(section)[1]);
			const before = [];
			const after = [];
			// Keep only the shipped hunk lines, padded to their offsets. No full package files or network fixtures.
			for (const hunk of section.matchAll(/^@@ -(\d+),\d+ \+(\d+),\d+ @@[^\n]*\n((?:[ +\-][^\n]*\n|\n)+)/gm)) {
				const lines = hunk[3].slice(0, -1).split("\n");
				while (before.length < Number(hunk[1]) - 1) before.push("// fixture filler");
				while (after.length < Number(hunk[2]) - 1) after.push("// fixture filler");
				for (const line of lines) {
					if (!line.startsWith("+")) before.push(line.slice(1));
					if (!line.startsWith("-")) after.push(line.slice(1));
				}
			}
			assert.notDeepEqual(before, after, path);
			const file = { pkg, path, before: `${before.join("\n")}\n`, after: `${after.join("\n")}\n` };
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, file[state]);
			files.push(file);
		}
	}
	assert.equal(files.length, 20);
	return { root, agent, files };
}

function run(agent, args = [], { env, entry = script } = {}) {
	return spawnSync(process.execPath, [entry, "--agent-dir", agent, ...args], { env, encoding: "utf8", windowsHide: true });
}

async function assertFiles(files, agyState, dsaState = agyState) {
	for (const file of files) {
		assert.deepEqual(await readFile(file.path), Buffer.from(file[file.pkg === packages[0] ? agyState : dsaState]), file.path);
	}
}

async function snapshot(files) {
	return Promise.all(files.map(({ path }) => readFile(path)));
}

function assertStatus(result, code, agyStatus, dsaStatus = agyStatus) {
	assert.equal(result.status, code, result.stderr);
	assert.equal(result.stderr, "");
	const statuses = [agyStatus, dsaStatus];
	assert.deepEqual(result.stdout.trim().split(/\r?\n/), packages.map(({ name, version }, index) => `${name}@${version}: ${statuses[index]}`));
}

test("--help prints usage and exits 0 without inspecting packages", () => {
	const result = run("unused", ["--help"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /^Usage: node scripts\/apply-harness-patches\.mjs/);
	assert.equal(result.stderr, "");
});

test("rejects --check and --dry-run together", () => {
	const result = run("unused", ["--check", "--dry-run"]);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /^Choose either --check or --dry-run\./);
});

for (const agentDir of ["", " \t "]) {
	test(`rejects --agent-dir ${JSON.stringify(agentDir)}`, () => {
		const result = run(agentDir);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /^--agent-dir requires a non-empty path\./);
	});
}

test("applies both patches outside a Git repository; repeating the apply is a no-op", async (t) => {
	const { agent, files } = await fixture(t);
	assertStatus(run(agent), 0, "applied");
	await assertFiles(files, "after");
	assertStatus(run(agent), 0, "already applied");
	await assertFiles(files, "after");
});

test("--check exits 1 before apply and 0 afterward without changing files", async (t) => {
	const { agent, files } = await fixture(t);
	assertStatus(run(agent, ["--check"]), 1, "not applied");
	await assertFiles(files, "before");
	assertStatus(run(agent), 0, "applied");
	assertStatus(run(agent, ["--check"]), 0, "already applied");
	await assertFiles(files, "after");
});

test("--dry-run reports pending work but does not write it", async (t) => {
	const { agent, files } = await fixture(t);
	assertStatus(run(agent, ["--dry-run"]), 0, "would apply");
	await assertFiles(files, "before");
});

test("--dry-run succeeds when both patches are already applied", async (t) => {
	const { agent, files } = await fixture(t, "after");
	assertStatus(run(agent, ["--dry-run"]), 0, "already applied");
	await assertFiles(files, "after");
});

for (const [agyState, dsaState] of [["before", "after"], ["after", "before"]]) {
	test(`mixed state: AGY ${agyState}, DSA ${dsaState}`, async (t) => {
		const { agent, files } = await fixture(t, agyState, dsaState);
		const statuses = (pending) => [agyState, dsaState].map((state) => (state === "before" ? pending : "already applied"));
		assertStatus(run(agent, ["--check"]), 1, ...statuses("not applied"));
		await assertFiles(files, agyState, dsaState);
		assertStatus(run(agent, ["--dry-run"]), 0, ...statuses("would apply"));
		await assertFiles(files, agyState, dsaState);
		assertStatus(run(agent), 0, ...statuses("applied"));
		await assertFiles(files, "after");
	});
}

for (const missing of ["directory", "package.json"]) {
	test(`reports a missing package ${missing}`, async (t) => {
		const { agent } = await fixture(t, "after");
		const directory = join(agent, packages[0].directory);
		await rm(missing === "directory" ? directory : join(directory, "package.json"), { recursive: missing === "directory" });
		const result = run(agent);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /cannot read package metadata at .*package\.json; check the install or --agent-dir .*ENOENT/);
		assert.match(result.stdout, /pi-durable-subagents@1\.8\.1: already applied/);
	});
}

test("refuses to patch a package with the wrong name at the pinned version", async (t) => {
	const { agent, files } = await fixture(t, "before", "after");
	const { version, directory } = packages[0];
	await writeFile(join(agent, directory, "package.json"), JSON.stringify({ name: "different-package", version }));
	const result = run(agent);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /expected @estebanforge\/pi-antigravity-bridge@1\.10\.9, found different-package@1\.10\.9/);
	assert.match(result.stdout, /pi-durable-subagents@1\.8\.1: already applied/);
	await assertFiles(files, "before", "after");
});

test("refuses to patch a package with the wrong version", async (t) => {
	const { agent, files } = await fixture(t, "before", "after");
	const { name, directory } = packages[0];
	await writeFile(join(agent, directory, "package.json"), JSON.stringify({ name, version: "9.9.9" }));
	const before = await snapshot(files);
	const result = run(agent);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /expected @estebanforge\/pi-antigravity-bridge@1\.10\.9, found @estebanforge\/pi-antigravity-bridge@9\.9\.9/);
	assert.match(result.stdout, /pi-durable-subagents@1\.8\.1: already applied/);
	assert.deepEqual(await snapshot(files), before);
});

test("reports a corrupted context line as a conflict and makes no partial changes", async (t) => {
	const { agent, files } = await fixture(t, "before", "after");
	const tasksPath = join(agent, packages[0].directory, "src", "tasks.ts");
	const original = await readFile(tasksPath, "utf8");
	const corrupted = original.replace('let out = "";', 'let out = "unexpected context";');
	assert.notEqual(corrupted, original);
	await writeFile(tasksPath, corrupted);
	const before = await snapshot(files);
	for (const args of [[], ["--check"], ["--dry-run"]]) {
		const result = run(agent, args);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /conflict: baseline .* differs/);
		assert.match(result.stderr, /src\/tasks\.ts/);
		assert.deepEqual(await snapshot(files), before);
	}
});

test("refuses an ambiguous baseline when both patch directions match", async (t) => {
	const { agent, files } = await fixture(t, "before", "after");
	for (const file of files.filter(({ pkg }) => pkg === packages[0])) {
		await writeFile(file.path, `${file.before}\n${file.after}`);
	}
	const before = await snapshot(files);
	const result = run(agent);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /conflict: baseline .* is ambiguous; both forward and reverse checks passed/);
	assert.deepEqual(await snapshot(files), before);
});

test("reports a missing patch before invoking Git", async (t) => {
	const { root, agent, files } = await fixture(t);
	const entry = join(root, "scripts", "apply-harness-patches.mjs");
	await mkdir(dirname(entry));
	await copyFile(script, entry);
	const result = run(agent, [], { entry, env: { ...process.env, GIT_CONFIG_COUNT: "invalid" } });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /cannot read patch at .*antigravity-bridge-1\.10\.9-winhide\.patch: ENOENT/);
	assert.doesNotMatch(result.stderr, /conflict|git apply/);
	await assertFiles(files, "before");
});

test("preserves Git operational errors instead of reporting a baseline conflict", async (t) => {
	const { agent, files } = await fixture(t);
	const result = run(agent, [], { env: { ...process.env, GIT_CONFIG_COUNT: "invalid" } });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /git apply --check failed at .*: error: .*GIT_CONFIG_COUNT/);
	assert.doesNotMatch(result.stderr, /conflict/);
	await assertFiles(files, "before");
});

for (const keys of [
	["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"],
	["git_dir", "Git_Work_Tree", "git_common_dir", "Git_Index_File"],
]) {
	test(`patches package-relative paths inside a worktree with inherited ${keys.join(", ")}`, async (t) => {
		const { root, agent, files } = await fixture(t);
		const init = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8", windowsHide: true });
		assert.equal(init.status, 0, init.stderr);
		const [dir, workTree, commonDir, indexFile] = keys;
		const env = {
			...process.env,
			[dir]: join(root, ".git"),
			[workTree]: root,
			[commonDir]: join(root, "wrong-common-dir"),
			[indexFile]: join(root, "wrong-index"),
		};
		assertStatus(run(agent, [], { env }), 0, "applied");
		await assertFiles(files, "after");
	});
}
