import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RECOVERY_PATCHES, TARGET_PACKAGE } from "./apply-dsa-recovery-patches.mjs";

const applicatorScript = fileURLToPath(new URL("./apply-dsa-recovery-patches.mjs", import.meta.url));
const patchDir = fileURLToPath(new URL("../patches/harness-dsa-recovery/", import.meta.url));
const winhidePatchPath = fileURLToPath(new URL("../patches/harness-windows-hide/durable-subagents-1.8.2-winhide.patch", import.meta.url));
const PINNED_TARBALL_SHA256 = "ecf591de4f41565cd6a39e8920c27615ca9f3a310f280844f12fc9f76d04a2ad";
const pristine182DirEnv = process.env.PI_DSA_182_DIR?.trim() || undefined;
const pristine182TarballEnv = process.env.PI_DSA_182_TGZ?.trim() || undefined;

function runApplicator(agentDir, args = [], extraEnv) {
	return spawnSync(process.execPath, [applicatorScript, "--agent-dir", agentDir, ...args], {
		env: extraEnv ?? process.env,
		encoding: "utf8",
		windowsHide: true,
	});
}

function runGitApply(cwd, patchPath, flags = []) {
	return spawnSync(
		"git",
		["-c", "core.longpaths=true", "-c", "apply.ignoreWhitespace=no", "-c", "core.autocrlf=false", "apply", "-p1", "--whitespace=nowarn", ...flags, patchPath],
		{
			cwd,
			env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) },
			encoding: "utf8",
			windowsHide: true,
		},
	);
}

function sha256(buf) {
	return createHash("sha256").update(buf).digest("hex");
}

async function waitUntil(predicate, timeoutMs = 5000, intervalMs = 15, label = "condition") {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (await predicate()) return;
		if (performance.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

// Keep a ref'd timer active while awaiting barrier promises whose triggers run on `.unref()`ed sweep timers;
// otherwise Node 22's event loop drains on Linux and node:test fails this and all subsequent tests.
async function waitFor(promise, timeoutMs = 5000, label = "event") {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function resolvePristine182Dir() {
	if (!pristine182DirEnv) return undefined;
	const pkg = JSON.parse(readFileSync(join(pristine182DirEnv, "package.json"), "utf8"));
	assert.equal(pkg?.name, TARGET_PACKAGE.name, `PI_DSA_182_DIR package name mismatch: ${pristine182DirEnv}`);
	assert.equal(pkg?.version, TARGET_PACKAGE.version, `PI_DSA_182_DIR package version mismatch: ${pristine182DirEnv}`);
	assert.ok(existsSync(join(pristine182DirEnv, "dist", "kernel", "journal.js")), `PI_DSA_182_DIR missing dist/kernel/journal.js: ${pristine182DirEnv}`);
	return pristine182DirEnv;
}

let extractedTarballRoot;
async function getPristine182Source() {
	const explicitDir = resolvePristine182Dir();
	if (explicitDir) return explicitDir;
	assert.ok(
		pristine182TarballEnv,
		"Pinned pi-durable-subagents@1.8.2 fixture required: set PI_DSA_182_TGZ (or PI_DSA_182_DIR). For fixture-free CLI/patch smoke checks run scripts/apply-dsa-recovery-patches.test.mjs.",
	);
	assert.ok(existsSync(pristine182TarballEnv), `PI_DSA_182_TGZ not found: ${pristine182TarballEnv}`);
	if (!extractedTarballRoot) {
		const actualSha = sha256(await readFile(pristine182TarballEnv));
		assert.equal(actualSha, PINNED_TARBALL_SHA256, `PI_DSA_182_TGZ SHA-256 mismatch for ${pristine182TarballEnv}`);
		extractedTarballRoot = await mkdtemp(join(tmpdir(), "vertebral-dsa182-tgz-"));
		const res = spawnSync("tar", ["-xzf", pristine182TarballEnv, "-C", extractedTarballRoot], { encoding: "utf8", windowsHide: true });
		assert.equal(res.status, 0, `failed to extract 1.8.2 tarball: ${res.stderr}`);
	}
	return join(extractedTarballRoot, "package");
}

async function stageWinhide182(rootDir) {
	const src = await getPristine182Source();
	assert.ok(src, "pristine 1.8.2 baseline unavailable");
	const agentDir = join(rootDir, "agent");
	const vendorDst = join(agentDir, TARGET_PACKAGE.directory);
	await mkdir(dirname(vendorDst), { recursive: true });
	await cp(src, vendorDst, { recursive: true });
	const winRes = runGitApply(vendorDst, winhidePatchPath);
	assert.equal(winRes.status, 0, `winhide 1.8.2 must apply cleanly to pristine 1.8.2: ${winRes.stderr}`);
	return { agentDir, vendorDst };
}

// Shared patched temp copy for the runtime acceptance suite (never touches ~/.vertebral/agent).
let sharedPatchedRoot;
let sharedPatchedPkg;

async function ensurePatchedVendor() {
	if (sharedPatchedPkg) return sharedPatchedPkg;
	sharedPatchedRoot = await mkdtemp(join(tmpdir(), "vertebral-dsa182-recovery-suite-"));
	const { agentDir, vendorDst } = await stageWinhide182(sharedPatchedRoot);
	const res = runApplicator(agentDir);
	assert.equal(res.status, 0, `expected 1.8.2 recovery patches to apply cleanly: ${res.stderr}\n${res.stdout}`);
	assert.match(res.stdout, /pi-durable-subagents@1\.8\.2 \(dsa-recovery\): applied/);
	sharedPatchedPkg = vendorDst;
	return sharedPatchedPkg;
}

async function importPatched(relPath) {
	const pkg = await ensurePatchedVendor();
	return import(pathToFileURL(join(pkg, relPath)).href);
}

// Deferred so missing-fixture checks (scripts/apply-dsa-recovery-patches.test.mjs) run cleanly on an unbuilt checkout;
// fork-context reconstruction loads Vertebral's session-manager/messages modules, which require `npm run build`.
let vertebralContextModules;
async function loadVertebralContext() {
	if (!vertebralContextModules) {
		try {
			const [{ convertToLlm }, { buildSessionContext, parseSessionEntries }] = await Promise.all([
				import(new URL("../packages/coding-agent/src/core/messages.ts", import.meta.url).href),
				import(new URL("../packages/coding-agent/src/core/session-manager.ts", import.meta.url).href),
			]);
			vertebralContextModules = { convertToLlm, buildSessionContext, parseSessionEntries };
		} catch (error) {
			if (error?.code === "ERR_MODULE_NOT_FOUND") {
				throw new Error(
					`Workspace build required for Vertebral session-context reconstruction in scripts/dsa-recovery.test.mjs (run 'npm run build' first): ${error.message}`,
					{ cause: error },
				);
			}
			throw error;
		}
	}
	return vertebralContextModules;
}

test.after(async () => {
	if (sharedPatchedRoot) await rm(sharedPatchedRoot, { recursive: true, force: true }).catch(() => {});
	if (extractedTarballRoot) await rm(extractedTarballRoot, { recursive: true, force: true }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Isolated 1.8.2 applicator, compatibility, and runtime acceptance fixtures
// (requires PI_DSA_182_TGZ or PI_DSA_182_DIR and `npm run build` for fork-context
// reconstruction; never skips when fixture missing)
// ---------------------------------------------------------------------------

test("applicator covers clean, partial-prefix resume, already-applied, missing/broken winhide prerequisite, and conflicts on temp 1.8.2", async (t) => {
	const tmp = await mkdtemp(join(tmpdir(), "vertebral-dsa182-apply-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));

	// 1. Clean pristine 1.8.2 + winhide -> --check, --dry-run, apply, --check, repeat apply, winhide reverse check.
	const { agentDir, vendorDst } = await stageWinhide182(join(tmp, "clean"));

	const checkBefore = runApplicator(agentDir, ["--check"]);
	assert.equal(checkBefore.status, 1);
	assert.match(checkBefore.stdout, /not applied/);

	const dryBefore = runApplicator(agentDir, ["--dry-run"]);
	assert.equal(dryBefore.status, 0, dryBefore.stderr);
	assert.match(dryBefore.stdout, /would apply/);

	const applied = runApplicator(agentDir);
	assert.equal(applied.status, 0, applied.stderr);
	assert.match(applied.stdout, /pi-durable-subagents@1\.8\.2 \(dsa-recovery\): applied/);

	const checkAfter = runApplicator(agentDir, ["--check"]);
	assert.equal(checkAfter.status, 0, checkAfter.stderr);
	assert.match(checkAfter.stdout, /already applied/);

	const repeat = runApplicator(agentDir);
	assert.equal(repeat.status, 0, repeat.stderr);
	assert.match(repeat.stdout, /already applied/);

	const winhideCheck = runGitApply(vendorDst, winhidePatchPath, ["--reverse", "--check"]);
	assert.equal(winhideCheck.status, 0, `winhide 1.8.2 reverse check must still pass after 00..06: ${winhideCheck.stderr}`);

	// 2. Partial prefix resume (apply 00..02, verify --check / --dry-run / apply resume 03..06 cleanly).
	const { agentDir: partialAgent, vendorDst: partialVendor } = await stageWinhide182(join(tmp, "partial"));
	for (const file of RECOVERY_PATCHES.slice(0, 3)) {
		const res = runGitApply(partialVendor, join(patchDir, file));
		assert.equal(res.status, 0, `partial apply of ${file} failed: ${res.stderr}`);
	}
	assert.equal(runApplicator(partialAgent, ["--check"]).status, 1);
	const partialDry = runApplicator(partialAgent, ["--dry-run"]);
	assert.equal(partialDry.status, 0, partialDry.stderr);
	assert.match(partialDry.stdout, /would apply \(4\/7 remaining\)/);
	const partialFinish = runApplicator(partialAgent);
	assert.equal(partialFinish.status, 0, partialFinish.stderr);
	assert.match(partialFinish.stdout, /: applied/);
	assert.equal(runApplicator(partialAgent, ["--check"]).status, 0);

	// 3. Missing winhide prerequisite on pristine 1.8.2 fails cleanly.
	const src = await getPristine182Source();
	const preAgent = join(tmp, "no-winhide", "agent");
	const preVendor = join(preAgent, TARGET_PACKAGE.directory);
	await mkdir(dirname(preVendor), { recursive: true });
	await cp(src, preVendor, { recursive: true });
	const missingPrereq = runApplicator(preAgent, ["--dry-run"]);
	assert.equal(missingPrereq.status, 1);
	assert.match(missingPrereq.stderr, /prerequisite not applied/);

	// 4. Corrupted context causes clean conflict with zero partial changes.
	const { agentDir: badAgent, vendorDst: badVendor } = await stageWinhide182(join(tmp, "conflict"));
	const lockFile = join(badVendor, "dist", "platform", "lock.js");
	const lockBefore = await readFile(lockFile, "utf8");
	await writeFile(lockFile, lockBefore.replace("if (!acquired)", "if (!acquired_corrupted)"));
	const snapJournalBefore = await readFile(join(badVendor, "dist", "kernel", "journal.js"));
	const conflict = runApplicator(badAgent);
	assert.equal(conflict.status, 1);
	assert.match(conflict.stderr, /conflict: baseline/);
	assert.deepEqual(await readFile(join(badVendor, "dist", "kernel", "journal.js")), snapJournalBefore);

	// 5. Broken winhide prerequisite MUST fail even when 00..06 are already applied.
	const brokenAgent = join(tmp, "broken-winhide", "agent");
	const brokenVendor = join(brokenAgent, TARGET_PACKAGE.directory);
	await mkdir(dirname(brokenVendor), { recursive: true });
	await cp(vendorDst, brokenVendor, { recursive: true });
	const ptFile = join(brokenVendor, "dist", "platform", "proctable.js");
	const ptBefore = await readFile(ptFile, "utf8");
	const ptBroken = ptBefore.replace(
		"timeout: 10_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true",
		"timeout: 10_000, maxBuffer: 32 * 1024 * 1024, brokenWinhide: true",
	);
	assert.notEqual(ptBroken, ptBefore);
	await writeFile(ptFile, ptBroken);
	for (const flags of [["--check"], ["--dry-run"], []]) {
		const broken = runApplicator(brokenAgent, flags);
		assert.equal(broken.status, 1, `broken winhide must fail with flags ${JSON.stringify(flags)}`);
		assert.match(broken.stderr, /prerequisite conflict/);
	}
});

test("Compat: durable-session (including real fork ancestry + flat-session error), worker-agent-dir, win32-longpaths+winhide behavior, and journal-cache-recovery on 1.8.2", async (t) => {
	const pkg = await ensurePatchedVendor();
	const { readSessionState, evidence, forgetSession } = await importPatched("dist/orchestrator/executor/session.js");
	const { SessionTail } = await importPatched("dist/ui/session.js");
	const { pinOrigin, effectiveBranch } = await importPatched("dist/orchestrator/origin.js");
	const { configProblem, orchestratorSettings } = await importPatched("dist/orchestrator/config.js");
	const { workerProfileEnv } = await importPatched("dist/orchestrator/executor/index.js");
	const { prepareWorktree, cleanWorktree, prepareFork } = await importPatched("dist/orchestrator/executor/effects/prepare.js");
	const { Containment } = await importPatched("dist/platform/containment.js");
	const { ProcessTable } = await importPatched("dist/platform/proctable.js");
	const { runProbe } = await importPatched("dist/platform/launch.js");
	const { frameLine, JournalCorrupt, openJournal, readJournalRecord, readJournalFold, forgetJournalSnapshot } = await importPatched("dist/kernel/journal.js");
	const { CT } = await importPatched("dist/types.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-compat-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	// 1. durable-session: real fork with inherited parent prefix, abandoned sibling, explicit leaf resolution, and flat-session error preservation.
	const durableDir = join(home, "durable-store");
	await mkdir(durableDir, { recursive: true });
	const splitSession = join(home, "split-session.jsonl");
	const execId = "w1@1/k@1#1.1";
	await writeFile(
		splitSession,
		[
			JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-21T00:00:00.000Z", durableLocation: { storageId: "st1", active: 2, branches: [2], directory: durableDir } }),
			JSON.stringify({ type: "custom", id: "e1", parentId: null, timestamp: "2026-12-21T00:00:01.000Z", customType: CT.exec, data: { exec: execId } }),
		].join("\n") + "\n",
		"utf8",
	);
	await writeFile(
		join(durableDir, "main.jsonl"),
		[
			// Root conversation 1 with inherited prefix (entries 7, 8) and an abandoned sibling (entry 9) AFTER the fork point at 8.
			JSON.stringify({ format: 1, type: "commit", seq: 1, writes: [{ type: "conversation", value: { id: 1 } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 2, writes: [{ type: "entry", value: { id: 7, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "inherited-prompt", timestamp: Date.parse("2026-12-21T00:00:01.500Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 3, writes: [{ type: "entry", value: { id: 8, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "inherited-parent-reply" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:01.800Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 4, writes: [{ type: "entry", value: { id: 9, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "abandoned-sibling-branch" }], timestamp: Date.parse("2026-12-21T00:00:02.000Z") }] } }] }),
			// Conversation 2 forked from conversation 1 at entry 8, with its own entries 10, 11, 12.
			JSON.stringify({ format: 1, type: "commit", seq: 5, writes: [{ type: "conversation", value: { id: 2, parent: { conversationId: 1, at: 8 } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 6, writes: [{ type: "entry", value: { id: 10, conversationId: 2, kind: "pi.user", model: [{ role: "user", content: "fork-child-prompt", timestamp: Date.parse("2026-12-21T00:00:02.500Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 7, writes: [{ type: "entry", value: { id: 11, conversationId: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "durable answer" }], stopReason: "stop", usage: { input: 10, output: 5, cost: { total: 0.01 } }, timestamp: Date.parse("2026-12-21T00:00:03.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 8, writes: [{ type: "entry", value: { id: 12, conversationId: 2, kind: "coding-agent.custom", data: { customType: "note", content: "extra", display: true, timestamp: Date.parse("2026-12-21T00:00:04.000Z") } } }] }),
		].join("\n") + "\n",
		"utf8",
	);
	const splitState = await readSessionState(splitSession);
	assert.ok(splitState.entries.some((e) => e.id === "durable-7"), "readSessionState must include inherited parent prefix");
	assert.ok(splitState.entries.some((e) => e.id === "durable-8"), "readSessionState must include fork-point entry");
	assert.equal(splitState.entries.some((e) => e.id === "durable-9"), false, "readSessionState must exclude abandoned sibling");
	const ev = evidence(splitState.entries, execId);
	assert.equal(ev.text, "durable answer");
	assert.equal(ev.usage.output, 5);

	const tail = new SessionTail();
	const tailed = tail.read(splitSession);
	assert.ok(tailed.some((e) => e.id === "durable-7"), "SessionTail must include inherited parent prefix");
	assert.equal(tailed.some((e) => e.id === "durable-9"), false, "SessionTail must exclude abandoned sibling");
	assert.ok(tailed.some((e) => e.type === "message" && e.id === "durable-11"));
	assert.ok(tail.snapshotIdentity?.includes("|"), "SessionTail snapshotIdentity tracks both index and main.jsonl");

	// pinOrigin on forked durable session: follows ancestry through requested leaf, excludes abandoned sibling, rejects unknown/sibling leaves.
	const pinnedFull = await pinOrigin({ sessionFile: splitSession });
	assert.match(pinnedFull, /inherited-prompt/);
	assert.match(pinnedFull, /inherited-parent-reply/);
	assert.match(pinnedFull, /fork-child-prompt/);
	assert.match(pinnedFull, /durable answer/);
	assert.doesNotMatch(pinnedFull, /abandoned-sibling-branch/);

	const pinnedAtChild = await pinOrigin({ sessionFile: splitSession, leafId: "durable:st1:10" });
	assert.match(pinnedAtChild, /inherited-prompt/);
	assert.match(pinnedAtChild, /inherited-parent-reply/);
	assert.match(pinnedAtChild, /fork-child-prompt/);
	assert.doesNotMatch(pinnedAtChild, /durable answer/);
	assert.doesNotMatch(pinnedAtChild, /abandoned-sibling-branch/);

	const pinnedAtForkPoint = await pinOrigin({ sessionFile: splitSession, leafId: "durable:st1:8" });
	assert.match(pinnedAtForkPoint, /inherited-prompt/);
	assert.match(pinnedAtForkPoint, /inherited-parent-reply/);
	assert.doesNotMatch(pinnedAtForkPoint, /fork-child-prompt/);
	assert.doesNotMatch(pinnedAtForkPoint, /abandoned-sibling-branch/);

	const pinnedByShortId = await pinOrigin({ sessionFile: splitSession, leafId: "11" });
	assert.match(pinnedByShortId, /inherited-parent-reply/);
	assert.match(pinnedByShortId, /durable answer/);
	assert.doesNotMatch(pinnedByShortId, /abandoned-sibling-branch/);

	// Abandoned sibling leaf or unknown leaf must reject instead of silently substituting the latest leaf.
	await assert.rejects(() => pinOrigin({ sessionFile: splitSession, leafId: "durable:st1:9" }), /Missing origin branch entry/);
	await assert.rejects(() => pinOrigin({ sessionFile: splitSession, leafId: "durable:st1:999" }), /Missing origin branch entry/);

	// Finding 4 regression: concurrent readSessionState calls over the same appended commit must serialize and never duplicate entries or produce self-parent links.
	const appendCommit = JSON.stringify({
		format: 1,
		type: "commit",
		seq: 9,
		writes: [{
			type: "entry",
			value: {
				id: 13,
				conversationId: 2,
				kind: "pi.assistant",
				model: [{ role: "assistant", content: [{ type: "text", text: "concurrent-append-13" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:05.000Z") }],
			},
		}],
	}) + "\n";
	await writeFile(join(durableDir, "main.jsonl"), (await readFile(join(durableDir, "main.jsonl"), "utf8")) + appendCommit, "utf8");
	const [concA, concB] = await Promise.all([readSessionState(splitSession), readSessionState(splitSession)]);
	for (const st of [concA, concB]) {
		const ids = st.entries.filter((e) => e.type !== "session" && e.id).map((e) => e.id);
		assert.equal(ids.filter((id) => id === "durable-13").length, 1, "concurrent reads must not duplicate appended durable entry");
		assert.equal(new Set(ids).size, ids.length, "concurrent reads must produce strictly unique entry IDs");
		for (const e of st.entries) {
			if (e.id) assert.notEqual(e.parentId, e.id, `entry ${e.id} must never have a self-parent link`);
		}
	}
	forgetSession(splitSession);

	// Finding 5 regression: valid non-message durable leaves (compaction, tree-label, context-edit, branchSummary, leading untimestamped pi.system, pi.reset)
	// resolve against native ancestry before filtering and preserve context-bearing markers, while genuinely missing/sibling/wrong-storage leaves still reject.
	const compactedDir = join(home, "durable-compacted");
	await mkdir(compactedDir, { recursive: true });
	const compactedSession = join(home, "compacted-session.jsonl");
	await writeFile(
		compactedSession,
		[
			JSON.stringify({ type: "session", version: 3, id: "s2", timestamp: "2026-12-21T00:00:00.000Z", durableLocation: { storageId: "st2", active: 1, branches: [1], directory: compactedDir } }),
			JSON.stringify({ type: "custom", id: "ce1", parentId: null, timestamp: "2026-12-21T00:00:01.000Z", customType: CT.exec, data: { exec: execId } }),
		].join("\n") + "\n",
		"utf8",
	);
	const compactionPrefix = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
	const compactionSuffix = "\n</summary>";
	await writeFile(
		join(compactedDir, "main.jsonl"),
		[
			JSON.stringify({ format: 1, type: "commit", seq: 1, writes: [{ type: "conversation", value: { id: 1 } }] }),
			// Leading untimestamped pi.system entry must stay before entry 2 in native ancestry order.
			JSON.stringify({ format: 1, type: "commit", seq: 2, writes: [{ type: "entry", value: { id: 1, conversationId: 1, kind: "pi.system", model: [{ role: "system", content: "" }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 3, writes: [{ type: "entry", value: { id: 2, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "pre-compaction-user", timestamp: Date.parse("2026-12-21T00:00:02.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 4, writes: [{ type: "entry", value: { id: 3, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "pre-compaction-assistant" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:03.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 5, writes: [{ type: "entry", value: { id: 4, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "kept-user-turn", timestamp: Date.parse("2026-12-21T00:00:04.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 6, writes: [{ type: "entry", value: { id: 5, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "kept-assistant-turn" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:05.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 7, writes: [{ type: "entry", value: { id: 6, conversationId: 1, kind: "pi.compaction", head: 4, model: [{ role: "user", content: `${compactionPrefix}durable-compaction-summary${compactionSuffix}`, timestamp: Date.parse("2026-12-21T00:00:06.000Z") }], data: { reason: "threshold" } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 8, writes: [{ type: "entry", value: { id: 7, conversationId: 1, kind: "coding-agent.tree-label", data: { targetId: "durable:st2:6", label: "ckpt" } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 9, writes: [{ type: "entry", value: { id: 8, conversationId: 1, kind: "coding-agent.context-edit", edits: [{ action: "omit", target: 4 }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 10, writes: [{ type: "entry", value: { id: 9, conversationId: 1, kind: "coding-agent.custom", data: { role: "branchSummary", fromId: "durable:st2:5", summary: "durable-branch-summary", timestamp: Date.parse("2026-12-21T00:00:07.000Z") } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 11, writes: [{ type: "entry", value: { id: 10, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "post-compaction-user", timestamp: Date.parse("2026-12-21T00:00:08.000Z") }] } }] }),
			// Separate forked conversation 2 with entry 20 not in active conversation 1.
			JSON.stringify({ format: 1, type: "commit", seq: 12, writes: [{ type: "conversation", value: { id: 2, parent: { conversationId: 1, at: 4 } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 13, writes: [{ type: "entry", value: { id: 20, conversationId: 2, kind: "pi.user", model: [{ role: "user", content: "other-branch-only", timestamp: Date.parse("2026-12-21T00:00:09.000Z") }] } }] }),
		].join("\n") + "\n",
		"utf8",
	);

	// Compaction marker as explicit leaf: accepted, drops pre-compaction turns, preserves kept turns and compaction marker.
	const pinCompactionLeaf = await pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:6" });
	assert.match(pinCompactionLeaf, /"type":"compaction"/);
	assert.match(pinCompactionLeaf, /durable-compaction-summary/);
	assert.match(pinCompactionLeaf, /kept-user-turn/);
	assert.match(pinCompactionLeaf, /kept-assistant-turn/);
	assert.doesNotMatch(pinCompactionLeaf, /pre-compaction-user/);
	assert.doesNotMatch(pinCompactionLeaf, /post-compaction-user/);

	// Non-context tree-label marker leaf: resolves against native ancestry before filtering, keeps compacted context.
	const pinLabelLeaf = await pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:7" });
	assert.match(pinLabelLeaf, /durable-compaction-summary/);
	assert.match(pinLabelLeaf, /kept-user-turn/);
	assert.doesNotMatch(pinLabelLeaf, /coding-agent\.tree-label/);

	// Context-edit marker leaf: accepted and preserved in compacted branch.
	const pinEditLeaf = await pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:8" });
	assert.match(pinEditLeaf, /"type":"context_edit"/);
	assert.match(pinEditLeaf, /"targetId":"durable-4"/);

	// Branch summary marker leaf: accepted and preserved in compacted branch.
	const pinBranchSummaryLeaf = await pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:9" });
	assert.match(pinBranchSummaryLeaf, /"type":"branch_summary"/);
	assert.match(pinBranchSummaryLeaf, /durable-branch-summary/);
	assert.doesNotMatch(pinBranchSummaryLeaf, /post-compaction-user/);

	// Leading untimestamped pi.system leaf: accepted and includes no later turns.
	const pinSystemLeaf = await pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:1" });
	assert.doesNotMatch(pinSystemLeaf, /pre-compaction-user/);

	// Sibling conversation leaf, wrong storageId, and missing leaf still reject.
	await assert.rejects(() => pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:20" }), /Missing origin branch entry/);
	await assert.rejects(() => pinOrigin({ sessionFile: compactedSession, leafId: "durable:wrong-storage:6" }), /Missing origin branch entry/);
	await assert.rejects(() => pinOrigin({ sessionFile: compactedSession, leafId: "durable:st2:999" }), /Missing origin branch entry/);
	forgetSession(compactedSession);

	// Helper: materialize pinned origin through real prepareFork() and reconstruct the child's LLM context via Vertebral's buildSessionContext + convertToLlm.
	const reconstructForkedContext = async (pinnedText, tag) => {
		const pinnedPath = join(home, `pinned-${tag}.jsonl`);
		const childPath = join(home, `forked-${tag}.jsonl`);
		await writeFile(pinnedPath, pinnedText, "utf8");
		const fj = await openJournal(join(home, `fork-${tag}.journal.jsonl`));
		try {
			await prepareFork(
				{
					wid: "01MA6FRK000000000000000001",
					key: tag,
					gen: 1,
					callId: `01MA6FRK000000000000000001@1/${tag}@1`,
					spec: { context: "fork" },
					originSession: pinnedPath,
					journal: fj,
				},
				home,
				childPath,
			);
		} finally {
			await fj.close();
		}
		const childText = await readFile(childPath, "utf8");
		const { convertToLlm, buildSessionContext, parseSessionEntries } = await loadVertebralContext();
		const parsed = parseSessionEntries(childText).filter((e) => e.type !== "session");
		const ctx = buildSessionContext(parsed);
		const llmMessages = convertToLlm(ctx.messages);
		const msgText = (m) => {
			if (typeof m.content === "string") return m.content;
			if (Array.isArray(m.content)) return m.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
			if (typeof m.summary === "string") return m.summary;
			return "";
		};
		return {
			childText,
			entries: parsed,
			messages: ctx.messages,
			llmMessages,
			llmTexts: llmMessages.map(msgText),
		};
	};

	// P1 regression (uncompacted durable context_edit): native omit and replace edits on an UNCOMPACTED durable branch
	// must survive pinOrigin -> prepareFork and take effect in the reconstructed context without changing flat-session behavior.
	const uncompactedEditDir = join(home, "durable-uncompacted-edits");
	await mkdir(uncompactedEditDir, { recursive: true });
	const uncompactedEditSession = join(home, "uncompacted-edits-session.jsonl");
	await writeFile(
		uncompactedEditSession,
		[
			JSON.stringify({ type: "session", version: 3, id: "s-edit", timestamp: "2026-12-21T00:00:00.000Z", durableLocation: { storageId: "st-edit", active: 1, branches: [1], directory: uncompactedEditDir } }),
			JSON.stringify({ type: "custom", id: "ue1", parentId: null, timestamp: "2026-12-21T00:00:01.000Z", customType: CT.exec, data: { exec: execId } }),
		].join("\n") + "\n",
		"utf8",
	);
	await writeFile(
		join(uncompactedEditDir, "main.jsonl"),
		[
			JSON.stringify({ format: 1, type: "commit", seq: 1, writes: [{ type: "conversation", value: { id: 1 } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 2, writes: [{ type: "entry", value: { id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "secret-omitted-message", timestamp: Date.parse("2026-12-21T00:00:02.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 3, writes: [{ type: "entry", value: { id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "original-reply-to-replace" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:03.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 4, writes: [{ type: "entry", value: { id: 3, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "kept-uncompacted-followup", timestamp: Date.parse("2026-12-21T00:00:04.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 5, writes: [{ type: "entry", value: { id: 4, conversationId: 1, kind: "coding-agent.context-edit", edits: [{ action: "omit", target: 1 }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 6, writes: [{ type: "entry", value: { id: 5, conversationId: 1, kind: "coding-agent.context-edit", edits: [{ action: "replace", target: 2, messages: [{ role: "assistant", content: [{ type: "text", text: "redacted-replacement-reply" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:05.000Z") }] }] } }] }),
			// Inapplicable edit targeting a non-existent entry must not be carried into the pinned fork.
			JSON.stringify({ format: 1, type: "commit", seq: 7, writes: [{ type: "entry", value: { id: 6, conversationId: 1, kind: "coding-agent.context-edit", edits: [{ action: "omit", target: 999 }] } }] }),
		].join("\n") + "\n",
		"utf8",
	);

	// Fork pinned directly at the omit marker (durable:st-edit:4): reconstructed context must NOT contain the omitted message.
	const pinnedAtOmit = await pinOrigin({ sessionFile: uncompactedEditSession, leafId: "durable:st-edit:4" });
	const ctxAtOmit = await reconstructForkedContext(pinnedAtOmit, "uncompacted-omit");
	assert.equal(ctxAtOmit.llmTexts.some((t) => t.includes("secret-omitted-message")), false, "fork pinned at uncompacted omit marker must not restore omitted message");
	assert.ok(ctxAtOmit.llmTexts.some((t) => t.includes("original-reply-to-replace")), "non-omitted reply must remain in context");
	assert.ok(ctxAtOmit.llmTexts.some((t) => t.includes("kept-uncompacted-followup")), "later unomitted turn must remain in context");

	// Fork at latest leaf (including omit + replace + inapplicable edit): omitted gone, replaced applied, inapplicable edit dropped.
	const pinnedAllEdits = await pinOrigin({ sessionFile: uncompactedEditSession });
	assert.doesNotMatch(pinnedAllEdits, /durable-999/, "inapplicable context_edit targeting absent entry must be dropped");
	const ctxAllEdits = await reconstructForkedContext(pinnedAllEdits, "uncompacted-all-edits");
	assert.equal(ctxAllEdits.llmTexts.some((t) => t.includes("secret-omitted-message")), false, "omitted message must stay absent from reconstructed context");
	assert.equal(ctxAllEdits.llmTexts.some((t) => t.includes("original-reply-to-replace")), false, "replaced message original text must not appear in reconstructed context");
	assert.ok(ctxAllEdits.llmTexts.some((t) => t.includes("redacted-replacement-reply")), "replacement text must appear in reconstructed context");
	assert.ok(ctxAllEdits.llmTexts.some((t) => t.includes("kept-uncompacted-followup")), "unmodified turn must remain in reconstructed context");
	forgetSession(uncompactedEditSession);

	// P1 regression (imported headless compactionSummary): importer writes compactionSummary without a native `head`
	// alongside preceding legacy messages (`coding-agent.legacy-message`). Projecting it as a message contribution
	// preserves all preceding messages, the summary contribution, and following messages in reconstructed context.
	const importedDir = join(home, "durable-imported-summary");
	await mkdir(importedDir, { recursive: true });
	const importedSession = join(home, "imported-summary-session.jsonl");
	await writeFile(
		importedSession,
		[
			JSON.stringify({ type: "session", version: 3, id: "s-imp", timestamp: "2026-12-21T00:00:00.000Z", durableLocation: { storageId: "st-imp", active: 1, branches: [1], directory: importedDir } }),
			JSON.stringify({ type: "custom", id: "im1", parentId: null, timestamp: "2026-12-21T00:00:01.000Z", customType: CT.exec, data: { exec: execId } }),
		].join("\n") + "\n",
		"utf8",
	);
	await writeFile(
		join(importedDir, "main.jsonl"),
		[
			JSON.stringify({ format: 1, type: "commit", seq: 1, writes: [{ type: "conversation", value: { id: 1 } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 2, writes: [{ type: "entry", value: { id: 1, conversationId: 1, kind: "coding-agent.legacy-message", model: [{ role: "user", content: "legacy-preceding-user", timestamp: Date.parse("2026-12-21T00:00:02.000Z") }] } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 3, writes: [{ type: "entry", value: { id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "preceding-assistant-turn" }], stopReason: "stop", timestamp: Date.parse("2026-12-21T00:00:03.000Z") }] } }] }),
			// Exact shape produced by packages/coding-agent/src/core/durable/host.ts openRoot() importer: no `head`.
			JSON.stringify({ format: 1, type: "commit", seq: 4, writes: [{ type: "entry", value: { id: 3, conversationId: 1, kind: "coding-agent.custom", data: { role: "compactionSummary", summary: "imported-legacy-summary", tokensBefore: 4200, timestamp: Date.parse("2026-12-21T00:00:04.000Z") }, model: [{ role: "user", content: [{ type: "text", text: `${compactionPrefix}imported-legacy-summary${compactionSuffix}` }], timestamp: Date.parse("2026-12-21T00:00:04.000Z") }] } }] }),
			// Headless pi.compaction (no `head`) must likewise project as a message contribution, not a self-pointing cutoff.
			JSON.stringify({ format: 1, type: "commit", seq: 5, writes: [{ type: "entry", value: { id: 4, conversationId: 1, kind: "pi.compaction", model: [{ role: "user", content: `${compactionPrefix}headless-pi-summary${compactionSuffix}`, timestamp: Date.parse("2026-12-21T00:00:05.000Z") }] } }] }),
			// Imported branchSummary, non-receipt custom message, and dsa-* receipt (exact importer shapes from durable/host.ts).
			JSON.stringify({ format: 1, type: "commit", seq: 6, writes: [{ type: "entry", value: { id: 5, conversationId: 1, kind: "coding-agent.custom", data: { role: "branchSummary", fromId: "durable:st-imp:2", summary: "imported-branch-summary", timestamp: Date.parse("2026-12-21T00:00:05.500Z") } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 7, writes: [{ type: "entry", value: { id: 6, conversationId: 1, kind: "coding-agent.custom", data: { role: "custom", customType: "note", content: "imported-custom-note", display: true, timestamp: Date.parse("2026-12-21T00:00:05.750Z") } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 8, writes: [{ type: "entry", value: { id: 7, conversationId: 1, kind: "coding-agent.custom", data: { role: "custom", customType: "dsa-receipt", content: "dropped-dsa-receipt", display: false, timestamp: Date.parse("2026-12-21T00:00:05.900Z") } } }] }),
			JSON.stringify({ format: 1, type: "commit", seq: 9, writes: [{ type: "entry", value: { id: 8, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "following-user-turn", timestamp: Date.parse("2026-12-21T00:00:06.000Z") }] } }] }),
		].join("\n") + "\n",
		"utf8",
	);
	const pinnedImported = await pinOrigin({ sessionFile: importedSession });
	assert.doesNotMatch(pinnedImported, /"type":"compaction"/, "headless summaries must not emit a compaction cutoff marker");
	assert.doesNotMatch(pinnedImported, /dropped-dsa-receipt/, "dsa-* receipts must stay excluded on uncompacted durable branches");
	const ctxImported = await reconstructForkedContext(pinnedImported, "imported-headless-summary");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("legacy-preceding-user")), "preceding legacy user message must not be truncated");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("preceding-assistant-turn")), "preceding assistant message must not be truncated");
	assert.ok(ctxImported.messages.some((m) => m.role === "compactionSummary" && m.summary === "imported-legacy-summary"), "imported compactionSummary must survive as message contribution");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("imported-legacy-summary")), "imported summary text must appear in reconstructed LLM context");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("headless-pi-summary")), "headless pi.compaction summary must appear in reconstructed LLM context");
	assert.ok(ctxImported.messages.some((m) => m.role === "branchSummary" && m.summary === "imported-branch-summary"), "imported branchSummary must survive on uncompacted durable branch");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("imported-branch-summary")), "imported branchSummary text must appear in reconstructed LLM context");
	assert.ok(ctxImported.messages.some((m) => m.role === "custom" && m.customType === "note" && m.content === "imported-custom-note"), "non-receipt custom message must survive on uncompacted durable branch");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("imported-custom-note")), "non-receipt custom message text must appear in reconstructed LLM context");
	assert.equal(ctxImported.llmTexts.some((t) => t.includes("dropped-dsa-receipt")), false, "dsa-* receipt must not leak into reconstructed LLM context");
	assert.ok(ctxImported.llmTexts.some((t) => t.includes("following-user-turn")), "following message must remain in reconstructed LLM context");
	forgetSession(importedSession);

	// Plain flat upstream session still works identically (including uncompacted 1.2 pin rule dropping branch_summary, custom_message, context_edit) AND rejects an unresolvable explicit leafId.
	const flatSession = join(home, "flat-session.jsonl");
	await writeFile(
		flatSession,
		[
			JSON.stringify({ type: "session", version: 3, id: "f1", timestamp: "2026-12-21T00:00:00.000Z" }),
			JSON.stringify({ type: "custom", id: "c1", parentId: null, customType: CT.exec, data: { exec: execId } }),
			JSON.stringify({ type: "message", id: "m1", parentId: "c1", message: { role: "assistant", content: [{ type: "text", text: "flat answer" }], stopReason: "stop" } }),
			JSON.stringify({ type: "branch_summary", id: "fbs1", parentId: "m1", fromId: "m1", summary: "flat-dropped-branch-summary" }),
			JSON.stringify({ type: "custom_message", id: "fcm1", parentId: "fbs1", customType: "note", content: "flat-dropped-custom-note", display: true }),
			JSON.stringify({ type: "context_edit", id: "fe1", parentId: "fcm1", targetId: "m1", replacement: null }),
		].join("\n") + "\n",
		"utf8",
	);
	const flatState = await readSessionState(flatSession);
	assert.equal(evidence(flatState.entries, execId).text, "flat answer");
	const pinnedFlat = await pinOrigin({ sessionFile: flatSession, leafId: "fe1" });
	assert.match(pinnedFlat, /flat answer/);
	assert.doesNotMatch(pinnedFlat, /"type":"context_edit"/, "uncompacted flat session must preserve upstream 1.2 pin rule unchanged");
	assert.doesNotMatch(pinnedFlat, /"type":"branch_summary"/, "uncompacted flat session must preserve upstream 1.2 plain rule for branch_summary");
	assert.doesNotMatch(pinnedFlat, /"type":"custom_message"/, "uncompacted flat session must preserve upstream 1.2 plain rule for custom_message");
	assert.equal(
		effectiveBranch([
			{ type: "message", id: "m1", message: { role: "user", content: "hi" } },
			{ type: "branch_summary", id: "fbs1", fromId: "m1", summary: "flat-summary" },
			{ type: "custom_message", id: "fcm1", customType: "note", content: "flat-note", display: true },
			{ type: "context_edit", id: "fe1", targetId: "m1", replacement: null },
		]).some((e) => ["branch_summary", "custom_message", "context_edit"].includes(e.type)),
		false,
		"direct effectiveBranch() without durable option must keep 1.2 behavior unchanged",
	);
	await assert.rejects(() => pinOrigin({ sessionFile: flatSession, leafId: "missing-flat-leaf" }), /Missing origin branch entry/);
	forgetSession(flatSession);

	// 2. worker-agent-dir: config validation + workerProfileEnv overrides + empty fallback.
	assert.equal(configProblem({ workerAgentDir: "C:/clean/worker" }), undefined);
	assert.match(configProblem({ workerAgentDir: "   " }) ?? "", /workerAgentDir must be a non-empty string/);
	assert.equal(orchestratorSettings({ workerAgentDir: "C:/clean/worker" }).workerAgentDir, "C:/clean/worker");
	assert.deepEqual(workerProfileEnv(undefined, "/sess"), {});
	assert.deepEqual(workerProfileEnv("  ", "/sess"), {});
	assert.deepEqual(workerProfileEnv("C:/clean/worker", "C:/dsa/call-1"), {
		PI_CODING_AGENT_DIR: "C:/clean/worker",
		PI_CODING_AGENT_SESSION_DIR: "C:/dsa/call-1",
		LAIN: "",
		VERTEBRAL: "",
	});

	// 3. Disposable Windows long-path (>260 chars) & no-console behavioral smoke check (not just source text).
	const prepareSrc = await readFile(join(pkg, "dist/orchestrator/executor/effects/prepare.js"), "utf8");
	assert.match(prepareSrc, /process\.platform === "win32" \? \["-c", "core\.longpaths=true", \.\.\.args\] : args/);
	assert.match(prepareSrc, /windowsHide: true/);

	const lpRepo = join(home, "longpath-repo");
	await mkdir(lpRepo, { recursive: true });
	const gitRun = (args) => spawnSync("git", ["-c", "core.longpaths=true", ...args], { cwd: lpRepo, encoding: "utf8", windowsHide: true });
	assert.equal(gitRun(["init", "-q"]).status, 0);
	assert.equal(gitRun(["config", "user.name", "smoke"]).status, 0);
	assert.equal(gitRun(["config", "user.email", "smoke@local"]).status, 0);
	// Disable repo-level core.longpaths so worktree checkout relies on prepare.js passing -c core.longpaths=true on Win32.
	assert.equal(gitRun(["config", "core.longpaths", "false"]).status, 0);
	assert.equal(gitRun(["config", "core.autocrlf", "false"]).status, 0);
	const deepRel = ["a".repeat(45), "b".repeat(45), "c".repeat(45), "d".repeat(45), "leaf.txt"].join("/");
	const deepFile = join(lpRepo, ...deepRel.split("/"));
	await mkdir(dirname(deepFile), { recursive: true });
	await writeFile(deepFile, "longpath-ok\n", "utf8");
	assert.equal(gitRun(["add", "--", deepRel]).status, 0);
	assert.equal(gitRun(["commit", "-q", "-m", "seed long path"]).status, 0);

	const wtJournal = await openJournal(join(home, "wt-longpath.jsonl"));
	const wtTicket = {
		wid: "01MA6LP0000000000000000001",
		key: "long-path-smoke-key",
		callId: "01MA6LP0000000000000000001@1/long-path-smoke-key@1",
		cwd: lpRepo,
		spec: { isolation: "worktree" },
		journal: wtJournal,
	};
	const wtDir = await prepareWorktree(wtTicket);
	const checkedOutLongFile = join(wtDir, ...deepRel.split("/"));
	assert.ok(checkedOutLongFile.length > 260, `expected worktree file path > 260 chars, got ${checkedOutLongFile.length}`);
	assert.equal(await readFile(checkedOutLongFile, "utf8"), "longpath-ok\n");
	await cleanWorktree(wtTicket);
	assert.ok(wtJournal.entries().some((e) => e.type === "wt-removed"));
	await wtJournal.close();

	// Behavioral no-console child launch smoke via patched Containment.spawn and runProbe.
	const smokeContainment = new Containment(new ProcessTable());
	const spawned = await smokeContainment.spawn({
		exec: "smoke-winhide#1",
		command: process.execPath,
		args: ["-e", "process.stdout.write('winhide-smoke-ok')"],
		cwd: home,
		env: {},
	});
	let smokeOut = "";
	const stdoutDone = new Promise((resolve) => spawned.stdout.on("end", resolve));
	spawned.stdout.on("data", (chunk) => { smokeOut += String(chunk); });
	const [smokeExit] = await Promise.all([spawned.exited, stdoutDone]);
	assert.equal(smokeExit.code, 0);
	assert.equal(smokeOut, "winhide-smoke-ok");
	assert.equal(await runProbe(process.execPath, ["-e", "process.exit(0)"], { env: process.env, timeoutMs: 5000 }), true);

	// Finding 6 regression (Windows-only): observe console visibility from a console-less parent (`detached: true, windowsHide: true`),
	// verifying patched Containment.spawn and runProbe create no visible console window while an unhidden control does.
	if (process.platform === "win32") {
		const workerScript = join(home, "winhide-console-worker.mjs");
		const probeOutFile = join(home, "winhide-probe-out.txt");
		await writeFile(
			workerScript,
			`import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Containment } from ${JSON.stringify(pathToFileURL(join(pkg, "dist/platform/containment.js")).href)};
import { ProcessTable } from ${JSON.stringify(pathToFileURL(join(pkg, "dist/platform/proctable.js")).href)};
import { runProbe } from ${JSON.stringify(pathToFileURL(join(pkg, "dist/platform/launch.js")).href)};

const psBody = \`
Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);'
$h = [N.W]::GetConsoleWindow()
$v = if ($h -ne [IntPtr]::Zero) { [N.W]::IsWindowVisible($h) } else { $false }
\`;
const psPrint = psBody + 'Write-Output ("hwnd=" + $h.ToInt64() + ",visible=" + $v)';
const psWrite = psBody + 'Set-Content -NoNewline -Encoding utf8 -Path ' + ${JSON.stringify(JSON.stringify(probeOutFile))} + ' -Value ("hwnd=" + $h.ToInt64() + ",visible=" + $v)';

const containment = new Containment(new ProcessTable());
const child = await containment.spawn({
	exec: "winhide-vis#1",
	command: "powershell.exe",
	args: ["-NoProfile", "-NonInteractive", "-Command", psPrint],
	cwd: ${JSON.stringify(home)},
	env: {},
});
let containmentOut = "";
const endOut = new Promise((resolve) => child.stdout.on("end", resolve));
child.stdout.on("data", (chunk) => { containmentOut += String(chunk); });
const [cExit] = await Promise.all([child.exited, endOut]);

const probeOk = await runProbe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psWrite], { env: process.env, timeoutMs: 10_000 });
const probeOut = readFileSync(${JSON.stringify(probeOutFile)}, "utf8").trim();

const control = await new Promise((resolve, reject) => {
	const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psPrint], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: false,
	});
	let out = "", err = "";
	p.stdout.on("data", (d) => { out += String(d); });
	p.stderr.on("data", (d) => { err += String(d); });
	p.on("error", reject);
	p.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
});

process.stdout.write(JSON.stringify({
	containment: { code: cExit.code, out: containmentOut.trim() },
	probe: { ok: probeOk, out: probeOut },
	control,
}));
`,
			"utf8",
		);
		const parentResult = await new Promise((resolve, reject) => {
			const parent = spawn(process.execPath, [workerScript], {
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			let out = "", err = "";
			parent.stdout.on("data", (d) => { out += String(d); });
			parent.stderr.on("data", (d) => { err += String(d); });
			parent.on("error", reject);
			parent.on("close", (code) => resolve({ code, out, err }));
		});
		assert.equal(parentResult.code, 0, `console-less parent failed: ${parentResult.err}`);
		const vis = JSON.parse(parentResult.out);
		const parseVis = (line) => {
			const m = /hwnd=(\d+),visible=(True|False)/i.exec(line);
			assert.ok(m, `unexpected console probe output: ${JSON.stringify(line)}`);
			return { hwnd: Number(m[1]), visible: m[2].toLowerCase() === "true" };
		};
		assert.equal(vis.containment.code, 0);
		assert.deepEqual(parseVis(vis.containment.out), { hwnd: 0, visible: false }, "Containment.spawn must not create a visible console window");
		assert.equal(vis.probe.ok, true);
		assert.deepEqual(parseVis(vis.probe.out), { hwnd: 0, visible: false }, "runProbe must not create a visible console window");
		assert.equal(vis.control.code, 0);
		const ctrl = parseVis(vis.control.out);
		assert.ok(ctrl.hwnd !== 0 && ctrl.visible === true, `unhidden control from console-less parent must create a visible console window, got ${vis.control.out}`);
	}

	// 4. journal-cache-recovery: same-inode repair+regrow fallback, no extension from uncommitted tail, preserves JournalCorrupt(path, byte).
	const jPath = join(home, "same-inode.jsonl");
	const line1 = frameLine(JSON.stringify({ seq: 1, ts: 1000, type: "ev", n: 1 }));
	const line2a = frameLine(JSON.stringify({ seq: 2, ts: 2000, type: "ev", n: 2, pad: "aaaaaaaa" }));
	const line2b = frameLine(JSON.stringify({ seq: 2, ts: 2001, type: "ev", n: 22 }));
	const line3b = frameLine(JSON.stringify({ seq: 3, ts: 3000, type: "ev", n: 33, pad: "bbbbbbbbbbbbbbbb" }));
	// Initial write with an uncommitted torn tail: reader caches length < size, must NOT treat cached as extendable.
	await writeFile(jPath, line1 + "partial-tail", "utf8");
	forgetJournalSnapshot(jPath);
	const recTorn = readJournalRecord(jPath);
	assert.equal(recTorn.entries.length, 1);
	assert.ok(recTorn.length < recTorn.size);

	// Rewrite same inode cleanly (1 + 2a), cache it, then repair/rewrite same inode with different offsets and LARGER total size (1 + 2b + 3b).
	await writeFile(jPath, line1 + line2a, "utf8");
	const recClean = readJournalRecord(jPath);
	assert.equal(recClean.entries.length, 2);
	let foldRec = readJournalFold(jPath, undefined, () => [], (s, e) => s.push(e.n));
	assert.deepEqual(foldRec.state, [1, 2]);

	// Overwrite in place (same inode, larger size, offset of seq 2 changed!) -> cached offset decode fails -> falls back to byte 0!
	const fh = await (await import("node:fs/promises")).open(jPath, "r+");
	await fh.truncate(0);
	await fh.writeFile(line1 + line2b + line3b, "utf8");
	await fh.close();
	const recRecovered = readJournalRecord(jPath);
	assert.deepEqual(recRecovered.entries.map((e) => e.n), [1, 22, 33]);
	foldRec = readJournalFold(jPath, foldRec, () => [], (s, e) => s.push(e.n));
	assert.deepEqual(foldRec.state, [1, 22, 33]);

	// Real interior damage STILL throws JournalCorrupt with exact path and byte!
	const badOffset = Buffer.byteLength(line1);
	await writeFile(jPath, line1 + "deadbeef {corrupt}\n" + line3b, "utf8");
	assert.throws(
		() => readJournalRecord(jPath),
		(err) => err instanceof JournalCorrupt && err.path === jPath && err.byte === badOffset,
	);
	assert.throws(
		() => readJournalFold(jPath, foldRec, () => [], (s, e) => s.push(e.n)),
		(err) => err instanceof JournalCorrupt && err.path === jPath && err.byte === badOffset,
	);
	const okJ = await openJournal(join(home, "ok.jsonl"));
	await okJ.close();
});

test("BUG-001: OsLock revocation, 1.8.2 reopen drift guard, Engine.close teardown (including real executor + blocked sweep), and authority checks", async (t) => {
	const { OsLock } = await importPatched("dist/platform/lock.js");
	const { openJournal, readJournalSnapshot, JournalOwnershipError, frameLine } = await importPatched("dist/kernel/journal.js");
	const { main: orchMain } = await importPatched("dist/orchestrator/main.js");
	const { orchLedger, orchLock, eventsLog, journalPath } = await importPatched("dist/paths.js");
	const { EventLog } = await importPatched("dist/events/log.js");
	const { EventPump } = await importPatched("dist/events/pump.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
	const { replacePath } = await importPatched("dist/kernel/fsx.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug001-lock-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	// 1. Lock helper death revokes writer authority and prevents stale appends.
	const lockPath = join(home, "test.lock");
	const lock1 = await new OsLock().tryAcquire(lockPath);
	assert.ok(lock1 && lock1.alive() && lock1.pid > 0);
	assert.equal(await new OsLock().tryAcquire(lockPath), null);

	const jPath = join(home, "w.jsonl");
	const journal = await openJournal(jPath, { authority: { alive: () => lock1.alive(), reason: () => "lock helper died" } });
	await journal.append("wf-created", { rid: "r1", origin: "test", cwd: home, revision: 1 });
	const bytesBeforeKill = await readFile(jPath);

	process.kill(lock1.pid, "SIGKILL");
	await lock1.lost;
	assert.equal(lock1.alive(), false);

	await assert.rejects(
		() => journal.append("ev", { n: 1 }),
		(err) => err instanceof JournalOwnershipError && /authority lost/i.test(err.message),
	);
	assert.deepEqual(await readFile(jPath), bytesBeforeKill);
	await journal.close();

	// 2. Upstream 1.8.2 open-handle drift check in reopen() catches external mutation and poisons handle.
	const driftPath = join(home, "drift.jsonl");
	const driftJournal = await openJournal(driftPath);
	await driftJournal.append("wf-created", { rid: "r2", origin: "test", cwd: home, revision: 1 });
	const existing = await readFile(driftPath, "utf8");
	const externalLine = frameLine(JSON.stringify({ seq: 2, ts: Date.now(), type: "ev", n: 1 }));
	await writeFile(driftPath, existing + externalLine, "utf8");
	const afterExternal = await readFile(driftPath);
	await assert.rejects(() => driftJournal.append("ev", { n: 2 }), /Journal changed while open/);
	await assert.rejects(() => driftJournal.append("ev", { n: 3 }), /Journal changed while open/);
	assert.deepEqual(await readFile(driftPath), afterExternal);
	await driftJournal.close();

	// 3. Upstream 1.8.2 Engine.close() runs executor.shutdown() and closes journals even when evaluator.close() throws!
	const tdHome = join(home, "teardown");
	await mkdir(tdHome, { recursive: true });
	const tdOrch = await openJournal(orchLedger(tdHome));
	const tdWid = "01MA6TD0000000000000000001";
	await tdOrch.append("create-intent", { rid: "rtd", wid: tdWid, origin: "main:s1", cwd: tdHome, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
	let execShutdownCalled = false;
	const tdEngine = new Engine(
		{ home: tdHome, config: {}, orch: tdOrch },
		{
			async recover() { return { calls: 0, skipped: 0 }; },
			async finishRecovery() {},
			async shutdown() { execShutdownCalled = true; },
			busy: () => false,
		},
		{
			evaluator: {
				async start() {},
				send() {},
				async close() { throw new Error("evaluator fence failed"); },
			},
		},
	);
	await tdEngine.store.recover();
	const tdWf = tdEngine.store.workflows.get(tdWid);
	assert.equal(tdWf.journal.closed, false);
	await assert.rejects(() => tdEngine.close(), /evaluator fence failed/);
	assert.equal(execShutdownCalled, true, "executor.shutdown must run despite evaluator.close failure");
	assert.equal(tdWf.journal.closed, true, "workflow journals must close despite evaluator.close failure");
	await tdOrch.close();

	// 4. Fence-timeout exit releases lock cleanly AFTER writing orchestrator-exit; contender acquires only afterward.
	const handoffHome = join(home, "handoff");
	await mkdir(handoffHome, { recursive: true });
	let lockHeldDuringError = false;
	const fakeExecutor = () => ({
		async recover() { return { calls: 0, skipped: 0 }; },
		async finishRecovery() {
			const probe = await new OsLock(2000).tryAcquire(orchLock(handoffHome));
			lockHeldDuringError = probe === null;
			await probe?.release();
			throw new Error("Fence timeout: synthetic#1 after 15000 ms of 15000 ms");
		},
		async shutdown() {},
		busy: () => false,
	});
	await assert.rejects(() => orchMain({ home: handoffHome, config: { k: { idleExitMs: 50 } }, executor: fakeExecutor }), /Fence timeout/);
	assert.equal(lockHeldDuringError, true);
	const afterLock = await new OsLock().tryAcquire(orchLock(handoffHome));
	assert.ok(afterLock);
	await afterLock.release();
	const ledgerEntries = readJournalSnapshot(orchLedger(handoffHome));
	assert.ok(ledgerEntries.some((e) => e.type === "orchestrator-exit" && e.reason === "error" && /Fence timeout/.test(e.error)));

	// 5. Revoked authority refuses open-time torn-tail truncation, EventLog mutations, EventPump close flush, replacePath, quarantineJournal rename, and Engine recover/consume.
	const tornPath = join(home, "torn-open.jsonl");
	const validLine = frameLine(JSON.stringify({ seq: 1, ts: 1, type: "ev", n: 1 }));
	const tornBytes = Buffer.from(`${validLine}partial`, "utf8");
	await writeFile(tornPath, tornBytes);
	const deadAuthority = { alive: () => false, reason: () => "lock revoked" };
	await assert.rejects(() => openJournal(tornPath, { authority: deadAuthority }), JournalOwnershipError);
	assert.deepEqual(await readFile(tornPath), tornBytes);

	const evHome = join(home, "ev-auth");
	await mkdir(evHome, { recursive: true });
	await assert.rejects(() => EventLog.open(eventsLog(evHome), { authority: deadAuthority }), JournalOwnershipError);
	assert.equal(existsSync(eventsLog(evHome)), false);

	let authLive = true;
	const toggleAuth = { alive: () => authLive, reason: () => "lock lost mid-run" };
	const authOrch = await openJournal(orchLedger(evHome), { authority: toggleAuth });
	await authOrch.append("created", { rid: "r-ev", wid: "01MA6AUTH00000000000000001", origin: "main:s1" });
	const authPump = new EventPump({
		home: evHome,
		orch: authOrch,
		store: { workflows: new Map(), quarantined: new Set(), appended: undefined },
		authority: toggleAuth,
		delayMs: 60_000,
	});
	await authPump.open();
	const evBytesBeforeRevoke = await readFile(eventsLog(evHome));
	authLive = false;
	await assert.rejects(() => authPump.emit([{ id: "late", type: "waiting", wid: "w", ts: Date.now() }]), JournalOwnershipError);
	await authPump.close();
	assert.deepEqual(await readFile(eventsLog(evHome)), evBytesBeforeRevoke);

	// replacePath beforeRename + EventLog.compact mid-revocation + exclusive create race.
	const renameSrc = join(home, "rename-src.tmp");
	const renameDst = join(home, "rename-dst.jsonl");
	await writeFile(renameSrc, "old-writer\n", "utf8");
	await writeFile(renameDst, "successor-log\n", "utf8");
	await assert.rejects(
		() => replacePath(renameSrc, renameDst, { beforeRename: () => { throw new JournalOwnershipError("revoked before rename"); } }),
		JournalOwnershipError,
	);
	assert.equal(await readFile(renameDst, "utf8"), "successor-log\n");

	const compactAuthHome = join(home, "compact-auth");
	await mkdir(compactAuthHome, { recursive: true });
	let compactAuthLive = true;
	const compactAuth = { alive: () => compactAuthLive, reason: () => "revoked mid-compact" };
	const compactLogPath = eventsLog(compactAuthHome);
	const openedCompact = await EventLog.open(compactLogPath, { authority: compactAuth });
	await openedCompact.log.append([
		{ id: "c1", type: "submitted", wid: "w1", ts: 1000 },
		{ id: "c2", type: "done", wid: "w1", ts: 1000 },
	]);
	const bytesBeforeCompact = await readFile(compactLogPath);
	await assert.rejects(
		() => openedCompact.log.compact(() => { compactAuthLive = false; return true; }, new Map()),
		JournalOwnershipError,
	);
	assert.deepEqual(await readFile(compactLogPath), bytesBeforeCompact);
	await openedCompact.log.close();

	const raceHome = join(home, "exclusive-create-race");
	await mkdir(raceHome, { recursive: true });
	const raceLogPath = eventsLog(raceHome);
	let authCalls = 0;
	const raceAuth = {
		alive: () => {
			authCalls++;
			if (authCalls === 2) writeFileSync(raceLogPath, "successor-epoch-header\n", "utf8");
			return true;
		},
		reason: () => "race",
	};
	await assert.rejects(() => EventLog.open(raceLogPath, { authority: raceAuth }), JournalOwnershipError);
	assert.equal(await readFile(raceLogPath, "utf8"), "successor-epoch-header\n");

	// Revoked Store.quarantineJournal must not rename a corrupt file aside.
	const qAuthHome = join(home, "q-auth");
	await mkdir(qAuthHome, { recursive: true });
	const qAuthWid = "01MA6QA0000000000000000001";
	const qAuthPath = journalPath(qAuthHome, qAuthWid);
	await mkdir(dirname(qAuthPath), { recursive: true });
	await writeFile(qAuthPath, "deadbeef {corrupt}\n00000000 {}\n", "utf8");
	const qAuthOrch = await openJournal(orchLedger(qAuthHome));
	await qAuthOrch.append("create-intent", { rid: "rqa", wid: qAuthWid, origin: "main:s1", cwd: qAuthHome, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
	const qAuthStore = new Store({ home: qAuthHome, config: {}, orch: qAuthOrch, authority: deadAuthority });
	await assert.rejects(() => qAuthStore.recover(), JournalOwnershipError);
	assert.equal(existsSync(qAuthPath), true, "revoked store must not move corrupt journal aside");
	await qAuthOrch.close();

	// Mid-recovery revocation during events.open() stops finishRecovery() and evaluator.start().
	const midRecHome = join(home, "mid-recovery-revoke");
	await mkdir(midRecHome, { recursive: true });
	let midAuthLive = true;
	const midAuth = { alive: () => midAuthLive, reason: () => "lost during events.open" };
	const midOrch = await openJournal(orchLedger(midRecHome), { authority: midAuth });
	let finishRecoveryCalled = false;
	let evaluatorStartCalled = false;
	let executorRevoked = false;
	const midEngine = new Engine(
		{ home: midRecHome, config: {}, orch: midOrch, authority: midAuth },
		{
			async recover() { return { calls: 0, skipped: 0 }; },
			async finishRecovery() { finishRecoveryCalled = true; },
			revokeAuthority() { executorRevoked = true; },
			async shutdown() {},
			busy: () => false,
		},
		{ evaluator: { async start() { evaluatorStartCalled = true; }, send() {}, async close() {} } },
	);
	const origEventsOpen = midEngine.events.open.bind(midEngine.events);
	midEngine.events.open = async () => {
		await origEventsOpen();
		midAuthLive = false;
		midEngine.revokeAuthority();
	};
	await assert.rejects(() => midEngine.recover(), JournalOwnershipError);
	assert.equal(executorRevoked, true);
	assert.equal(finishRecoveryCalled, false);
	assert.equal(evaluatorStartCalled, false);
	await midEngine.close();
	await midOrch.close();

	// Real executor lock-loss revocation MUST NOT skip executor.shutdown() drain before Engine.close() closes journals!
	const revokeDrainHome = join(home, "revoke-drain-real-exec");
	await mkdir(revokeDrainHome, { recursive: true });
	let drainAuthLive = true;
	const drainAuth = { alive: () => drainAuthLive, reason: () => "lock helper lost" };
	const drainOrch = await openJournal(orchLedger(revokeDrainHome), { authority: drainAuth });
	const drainWid = "01MA6RD0000000000000000001";
	const drainCall = `${drainWid}@1/k@1`;
	const drainExecId = `${drainCall}#1.1`;
	await drainOrch.append("create-intent", {
		rid: "rrd",
		wid: drainWid,
		origin: "main:s1",
		cwd: revokeDrainHome,
		pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} },
	});
	const drainWfPath = journalPath(revokeDrainHome, drainWid);
	await mkdir(dirname(drainWfPath), { recursive: true });
	const seedDrainWf = await openJournal(drainWfPath);
	await seedDrainWf.append("wf-created", { rid: "rrd", origin: "main:s1", cwd: revokeDrainHome, revision: 1 });
	await seedDrainWf.append("exec", { call: drainCall, exec: drainExecId });
	await seedDrainWf.append("fence-failed", { exec: drainExecId, error: "Fence timeout: synthetic" });
	await seedDrainWf.close();

	let sweepScanEntered = false;
	let releaseBlockedSweep;
	const blockedSweepContainment = {
		async scan() {
			sweepScanEntered = true;
			await new Promise((resolve) => { releaseBlockedSweep = resolve; });
			return new Map([[drainExecId, []]]);
		},
		async fence() {},
	};
	const drainLedgers = { home: revokeDrainHome, config: {}, orch: drainOrch, authority: drainAuth };
	const realDrainExec = createExecutor(drainLedgers, { containment: blockedSweepContainment, sweepMs: 25 });
	const drainEngine = new Engine(drainLedgers, realDrainExec, { evaluator: { async start() {}, send() {}, async close() {} } });
	await drainEngine.store.recover();
	const drainWf = drainEngine.store.workflows.get(drainWid);
	await realDrainExec.recover(drainWid, drainWf.journal, { batch: true });
	await realDrainExec.finishRecovery();
	await waitUntil(() => sweepScanEntered, 3000, 10, "real executor sweep scan to enter");

	// Revoke authority while the sweep is blocked, then call Engine.close(): journal MUST remain open until sweep finishes!
	drainAuthLive = false;
	drainEngine.revokeAuthority();
	let closeFinished = false;
	const closePromise = drainEngine.close().then(() => { closeFinished = true; });
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(closeFinished, false, "Engine.close() must wait for blocked sweep even after revokeAuthority()");
	assert.equal(drainWf.journal.closed, false, "workflow journal must stay open while executor sweep is still draining");

	releaseBlockedSweep?.();
	await closePromise;
	assert.equal(closeFinished, true);
	assert.equal(drainWf.journal.closed, true, "workflow journal closes after executor sweep drains");
	await drainOrch.close();

	await authOrch.close();
});

test("BUG-001: upstream 1.8.2 single quarantine model across 4 backup shapes, interrupted two-rename, reader isolation, and global ledger fail-closed", async (t) => {
	const { frameLine, JournalCorrupt, openJournal, readJournalSnapshot, forgetJournalSnapshot } = await importPatched("dist/kernel/journal.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { statusView, statusBrief, statusDetail } = await importPatched("dist/orchestrator/snapshot.js");
	const { journalPath, orchLedger, workflowDir } = await importPatched("dist/paths.js");

	const makeEntry = (seq, type, extra = {}) => frameLine(JSON.stringify({ seq, ts: 1_700_000_000_000 + seq * 1000, type, ...extra }));
	const basePrefix = () =>
		makeEntry(1, "wf-created", { rid: "rid-bad", origin: "main:sess1", cwd: "/tmp", revision: 1 }) +
		makeEntry(2, "ev", { n: 1 }) +
		makeEntry(3, "call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fp1" });
	const validSuffix = (startSeq, count) => {
		let out = "";
		for (let i = 0; i < count; i++) out += makeEntry(startSeq + i, "time", { exec: "w@1/k@1#1", active: (i + 1) * 1000 });
		return out;
	};

	const prefix = basePrefix();
	const badOffset = Buffer.byteLength(prefix);
	const nestedEv = makeEntry(5, "ev", { n: 2 }).trimEnd();
	const shapes = [
		{ name: "single-bad-interior-frame-plus-suffix", bytes: prefix + 'deadbeef {"seq":4,"broken":true}\n' + validSuffix(6, 6), expectedByte: badOffset },
		{ name: "corrupt-line-with-embedded-crc-valid-ev", bytes: prefix + `00000000 garbage ${nestedEv}\n` + validSuffix(6, 8), expectedByte: badOffset },
		{
			name: "forked-tail-duplicate-crc-valid-seq",
			bytes: prefix + makeEntry(4, "time", { exec: "w@1/k@1#1", active: 100 }) + makeEntry(4, "loss", { exec: "w@1/k@1#1" }) + validSuffix(5, 4),
			expectedByte: badOffset + Buffer.byteLength(makeEntry(4, "time", { exec: "w@1/k@1#1", active: 100 })),
		},
		{ name: "short-7-byte-torn-fragment-before-LF", bytes: prefix + "1234567\n" + validSuffix(6, 5), expectedByte: badOffset },
	];

	for (const shape of shapes) {
		const home = await mkdtemp(join(tmpdir(), `vertebral-dsa182-tear-${shape.name}-`));
		t.after(() => rm(home, { recursive: true, force: true }));
		const badWid = "01MA6BAD000000000000000001";
		const goodWid = "01MA6GOOD00000000000000002";

		const badPath = journalPath(home, badWid);
		await mkdir(dirname(badPath), { recursive: true });
		await writeFile(badPath, shape.bytes, "utf8");
		const origHash = sha256(await readFile(badPath));

		// Strict reader throws JournalCorrupt with exact path and first bad byte.
		forgetJournalSnapshot(badPath);
		assert.throws(
			() => readJournalSnapshot(badPath),
			(err) => err instanceof JournalCorrupt && err.path === badPath && err.byte === shape.expectedByte,
		);

		const goodPath = journalPath(home, goodWid);
		await mkdir(dirname(goodPath), { recursive: true });
		await writeFile(
			goodPath,
			makeEntry(1, "wf-created", { rid: "rid-good", origin: "main:sess1", cwd: home, revision: 1 }) +
				makeEntry(2, "workflow-done", { status: "done", result: "ok" }),
			"utf8",
		);
		const orch = await openJournal(orchLedger(home));
		await orch.append("create-intent", { rid: "rid-bad", wid: badWid, origin: "main:sess1", cwd: home, pins: { source: "export default () => 'ok';", args: null, agents: [], inputs: {} } });
		await orch.append("create-intent", { rid: "rid-good", wid: goodWid, origin: "main:sess1", cwd: home, pins: { source: "export default () => 'ok';", args: null, agents: [], inputs: {} } });
		await orch.append("hold", { pool: "codex", slot: 0, exec: `${badWid}@1/k@1#1.1` });

		// Even BEFORE orchestrator recovery runs, read-only statusView/statusBrief/statusDetail must isolate badWid cleanly.
		const preSv = statusView(home);
		assert.equal(preSv.workflows.find((w) => w.wid === badWid)?.status, "quarantined");
		assert.equal(preSv.workflows.find((w) => w.wid === goodWid)?.status, "done");
		assert.equal(statusDetail(home, badWid).status, "quarantined");

		// Run upstream 1.8.2 Store.recover(): moves corrupt file aside verbatim, publishes terminal replacement + quarantine-exec!
		const ledgers = { home, config: {}, orch };
		const engine = new Engine(
			ledgers,
			{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
			{ evaluator: { async start() {}, send() {}, async close() {} } },
		);
		await engine.store.recover();

		assert.ok(engine.store.quarantined.has(badWid), `${shape.name}: store.quarantined marks badWid`);
		assert.ok(engine.store.workflows.has(badWid), "upstream 1.8.2 replaces badWid with a terminal failed journal");
		assert.ok(engine.store.workflows.has(goodWid));

		const asides = readdirSync(workflowDir(home, badWid)).filter((n) => n.startsWith("journal.jsonl.corrupt-"));
		assert.equal(asides.length, 1, `${shape.name}: must preserve corrupt bytes aside`);
		assert.equal(sha256(await readFile(join(workflowDir(home, badWid), asides[0]))), origHash);

		const repEntries = engine.store.workflows.get(badWid).journal.entries();
		assert.ok(repEntries.some((e) => e.type === "quarantine-exec" && e.exec === `${badWid}@1/k@1#1.1`));
		assert.ok(repEntries.some((e) => e.type === "workflow-done" && e.status === "failed" && e.quarantined === true));
		assert.equal(orch.entries().filter((e) => e.type === "wf-quarantined" && e.wid === badWid).length, 1);

		// Replacement journal is terminal failed with quarantined: true; statusView & statusBrief expose it.
		const postSv = statusView(home);
		const qView = postSv.workflows.find((w) => w.wid === badWid);
		assert.equal(qView?.status, "failed");
		assert.equal(qView?.quarantined, true);
		assert.equal(postSv.quarantined?.length, 1);
		assert.equal(statusBrief(home).quarantined?.length, 1);

		// Prune is rejected while quarantine-exec is unfenced!
		const pruneBlocked = await engine.decide({ rid: "prune-blocked", kind: "prune", body: { wid: badWid } });
		assert.equal(pruneBlocked.action, "reject");
		assert.equal(pruneBlocked.reason, "open-generation");

		await engine.close();
		await orch.close();
	}

	// Interrupted two-rename quarantine on restart: journal.jsonl.corrupt-* exists without journal.jsonl -> finishes quarantine cleanly.
	const intHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-interrupted-q-"));
	t.after(() => rm(intHome, { recursive: true, force: true }));
	const intWid = "01MA6INT000000000000000001";
	await mkdir(workflowDir(intHome, intWid), { recursive: true });
	await writeFile(join(workflowDir(intHome, intWid), "journal.jsonl.corrupt-1700000000000"), "corrupt-aside\n", "utf8");
	const intOrch = await openJournal(orchLedger(intHome));
	await intOrch.append("create-intent", { rid: "rint", wid: intWid, origin: "main:s1", cwd: intHome, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
	const intStore = new Store({ home: intHome, config: {}, orch: intOrch });
	await intStore.recover();
	assert.ok(intStore.quarantined.has(intWid));
	assert.ok(intStore.workflows.get(intWid).journal.entries().some((e) => e.type === "workflow-done" && e.quarantined === true));
	await intStore.close();
	await intOrch.close();

	// Global orchestrator ledger corruption MUST still fail closed!
	const corruptLedgerHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bad-ledger-"));
	t.after(() => rm(corruptLedgerHome, { recursive: true, force: true }));
	const lPath = orchLedger(corruptLedgerHome);
	await mkdir(dirname(lPath), { recursive: true });
	const l1 = makeEntry(1, "orchestrator", { version: "1.8.2", pid: 999999 });
	const badLedgerOffset = Buffer.byteLength(l1);
	await writeFile(lPath, l1 + "bad00000 {corrupt}\n" + makeEntry(3, "orchestrator-exit", { pid: 999999, reason: "idle" }), "utf8");
	await assert.rejects(
		() => openJournal(lPath),
		(err) => err instanceof JournalCorrupt && err.byte === badLedgerOffset,
	);
	const svCorrupt = statusView(corruptLedgerHome);
	assert.match(svCorrupt.orchestratorError?.error ?? "", new RegExp(`orchestrator ledger corrupt at byte ${badLedgerOffset}`));
});

test("BUG-002: orphan-hold reconciliation, upstream quarantine-exec claims (no double-fence), command #3+ writer fencing, readdir fail-closed, failed-prep orphan parking, independent orphan retry, and own-hold-aware admission", async (t) => {
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
	const { serialContainment } = await importPatched("dist/orchestrator/executor/sweep.js");
	const { emptyLedger, foldLedger, holdings } = await importPatched("dist/orchestrator/ledger.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { callDir, journalPath, orchLedger, workflowDir } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug002-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	const wid = "01MA6SLOT00000000000000001";
	const qWid = "01MA6QUAR00000000000000002";
	const orphanExec = `${wid}@1/doc@1#1.1`;
	const quarExec = `${qWid}@1/doc@1#1.1`;

	const orch = await openJournal(orchLedger(home));
	await orch.append("hold", { pool: "memory", slot: 0, exec: orphanExec });
	await orch.append("hold", { pool: "codex", slot: 0, exec: orphanExec });
	await orch.append("hold", { pool: "memory", slot: 1, exec: quarExec });
	await orch.append("hold", { pool: "codex", slot: 1, exec: quarExec });

	const wfJournal = await openJournal(journalPath(home, wid));
	await wfJournal.append("wf-created", { rid: "r1", origin: "main:s1", cwd: home, revision: 1 });
	await wfJournal.append("call", { pos: 0, key: "doc", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fp" });

	// Seed a quarantined workflow replacement journal with upstream `quarantine-exec`.
	const qJournal = await openJournal(journalPath(home, qWid));
	await qJournal.append("wf-created", { rid: "rq", origin: "main:s1", cwd: home, revision: 1 });
	await qJournal.append("quarantine-exec", { call: `${qWid}@1/doc@1`, exec: quarExec });
	await qJournal.append("workflow-done", { status: "failed", error: "corrupt", quarantined: true });

	// Case A: When fence fails, BOTH orphanExec and quarExec stay held, and quarExec is fenced ONLY ONCE (not double-fenced by reconcileOrphanHolds!).
	const fenceCounts = new Map();
	const countingFailContainment = {
		async scan() {
			// Prevent the 0ms prompt sweep from racing our recover()+finishRecovery() call-count assertion.
			throw new Error("sweep scan paused for recovery count check");
		},
		async fence(id) {
			fenceCounts.set(id, (fenceCounts.get(id) ?? 0) + 1);
			throw new Error(`Fence timeout: synthetic ${id} stuck`);
		},
	};
	const execFail = createExecutor(
		{ home, config: { providers: { codex: { slots: 2 } } }, orch },
		{ containment: countingFailContainment, sweepMs: 60_000 },
	);
	await execFail.recover(wid, wfJournal, { batch: true });
	await execFail.recover(qWid, qJournal, { batch: true });
	await execFail.finishRecovery();
	let held = holdings(foldLedger(emptyLedger(), orch.entries()));
	assert.equal(held.filter((h) => h.exec === orphanExec).length, 2, "failed orphan fence must NOT release holds");
	assert.equal(held.filter((h) => h.exec === quarExec).length, 2, "failed quarantine-exec fence must NOT release holds");
	assert.equal(fenceCounts.get(quarExec), 1, "reconcileOrphanHolds must NOT double-fence unfenced quarantine-exec");
	await execFail.shutdown();

	// Case B: When fence succeeds, orphanExec AND quarExec are fenced and released cleanly.
	const cleanTable = { async list() { return []; } };
	const execClean = createExecutor(
		{ home, config: { providers: { codex: { slots: 2 } } }, orch },
		{ containment: serialContainment(cleanTable), sweepMs: 60_000 },
	);
	await execClean.recover(wid, wfJournal, { batch: true });
	await execClean.recover(qWid, qJournal, { batch: true });
	await execClean.finishRecovery();
	held = holdings(foldLedger(emptyLedger(), orch.entries()));
	assert.equal(held.filter((h) => h.exec === orphanExec).length, 0);
	assert.equal(held.filter((h) => h.exec === quarExec).length, 0);
	assert.ok(wfJournal.entries().some((e) => e.type === "fenced" && e.exec === orphanExec));
	assert.ok(qJournal.entries().some((e) => e.type === "fenced" && e.exec === quarExec));
	await execClean.shutdown();
	await qJournal.close();

	// Case C: Own-hold-aware local + router admission under maxRunning:1 + maxWipPerOrigin:1, zero duplicate holds.
	const localHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-local-ownhold-"));
	t.after(() => rm(localHome, { recursive: true, force: true }));
	const localOrch = await openJournal(orchLedger(localHome));
	const dupWid = "01MA6DUP000000000000000003";
	await localOrch.append("created", { rid: "r3", wid: dupWid, origin: "main:s1" });
	const dupJournal = await openJournal(journalPath(localHome, dupWid));
	await dupJournal.append("wf-created", { rid: "r3", origin: "main:s1", cwd: localHome, revision: 1 });
	let localSpawned = false;
	const execDup = createExecutor(
		{ home: localHome, config: { providers: { codex: { slots: 1 } }, defaultModel: "codex/gpt-5", maxRunning: 1, maxWipPerOrigin: 1 }, orch: localOrch },
		{
			containment: {
				async scan() { return new Map(); },
				async fence() {},
				async spawn() { localSpawned = true; throw Object.assign(new Error("stop-after-local-admit"), { code: "EFAULT" }); },
			},
			sweepMs: 60_000,
			memory: async () => 16_000,
			pi: join(localHome, "nonexistent-pi"),
		},
	);
	dupJournal.onAppend = () => {
		const last = dupJournal.entries().at(-1);
		if (last?.type === "exec") {
			void localOrch.append("hold", { pool: "memory", slot: 0, exec: last.exec });
			void localOrch.append("hold", { pool: "codex", slot: 0, exec: last.exec });
		}
	};
	await execDup.run({
		wid: dupWid, widRev: `${dupWid}@1`, key: "k", gen: 1, callId: `${dupWid}@1/k@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: localHome, journal: dupJournal,
	});
	assert.equal(localSpawned, true);
	const dupExec = dupJournal.entries().find((e) => e.type === "exec")?.exec;
	const dupHolds = localOrch.entries().filter((e) => e.type === "hold" && e.exec === dupExec);
	assert.equal(dupHolds.filter((e) => e.pool === "codex").length, 1);
	assert.equal(dupHolds.filter((e) => e.pool === "memory").length, 1);
	await execDup.shutdown();
	await dupJournal.close();
	await localOrch.close();

	// Router phase1 + phase3 own-hold-aware check.
	const routerWid = "01MA6RTR000000000000000006";
	const routerHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-router-ownhold-"));
	t.after(() => rm(routerHome, { recursive: true, force: true }));
	const routerOrch = await openJournal(orchLedger(routerHome));
	await routerOrch.append("created", { rid: "rr1", wid: routerWid, origin: "main:s1" });
	const routerJournal = await openJournal(journalPath(routerHome, routerWid));
	await routerJournal.append("wf-created", { rid: "rr1", origin: "main:s1", cwd: routerHome, revision: 1 });
	const routerScript = join(routerHome, "router.mjs");
	await writeFile(routerScript, 'process.stdout.write(JSON.stringify({ action: "proceed", model: "codex/gpt-5" }) + "\\n");\n', "utf8");
	let routerSpawned = false;
	const execRouter = createExecutor(
		{
			home: routerHome,
			config: { maxRunning: 1, maxWipPerOrigin: 1, providers: { codex: { slots: 1 } }, router: { command: [process.execPath, routerScript], holdProviderSlots: true, onError: "fail" } },
			orch: routerOrch,
		},
		{
			containment: {
				async scan() { return new Map(); },
				async fence() {},
				async spawn() { routerSpawned = true; throw Object.assign(new Error("stop-after-admit"), { code: "EFAULT" }); },
			},
			sweepMs: 60_000,
			memory: async () => 16_000,
			pi: join(routerHome, "nonexistent-pi"),
		},
	);
	routerJournal.onAppend = () => {
		const last = routerJournal.entries().at(-1);
		if (last?.type === "exec") {
			void routerOrch.append("hold", { pool: "memory", slot: 0, exec: last.exec });
			void routerOrch.append("hold", { pool: "codex", slot: 0, exec: last.exec });
		}
	};
	await execRouter.run({
		wid: routerWid, widRev: `${routerWid}@1`, key: "k", gen: 1, callId: `${routerWid}@1/k@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: routerHome, journal: routerJournal,
	});
	assert.equal(routerSpawned, true);
	const rExec = routerJournal.entries().find((e) => e.type === "exec")?.exec;
	const rHolds = routerOrch.entries().filter((e) => e.type === "hold" && e.exec === rExec);
	assert.equal(rHolds.filter((e) => e.pool === "memory").length, 1);
	assert.equal(rHolds.filter((e) => e.pool === "codex").length, 1);
	await execRouter.shutdown();
	await routerJournal.close();
	await routerOrch.close();

	// Case D: Command-only quarantined writer (including command-3 dir!) keeps healthy writer waiting & blocks prune until all command attempts fence.
	const cmdHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-quar-cmd-"));
	t.after(() => rm(cmdHome, { recursive: true, force: true }));
	const qCmdWid = "01MA6QCM000000000000000009";
	const hCmdWid = "01MA6HCM000000000000000010";
	const qCmdCall = `${qCmdWid}@1/build@1`;
	const cmdCwd = join(cmdHome, "repo");
	await mkdir(cmdCwd, { recursive: true });
	await mkdir(join(callDir(cmdHome, qCmdWid, "build", 1), "command-3"), { recursive: true });
	const qCmdPath = journalPath(cmdHome, qCmdWid);
	await mkdir(dirname(qCmdPath), { recursive: true });
	await writeFile(qCmdPath, "deadbeef {corrupt}\n00000000 {\"seq\":2}\n", "utf8");
	const cmdOrch = await openJournal(orchLedger(cmdHome));
	await cmdOrch.append("create-intent", { rid: "rcmd", wid: qCmdWid, origin: "main:s1", cwd: cmdCwd, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
	await cmdOrch.append("writer-hold", { root: cmdCwd, call: qCmdCall });
	const hJournal = await openJournal(journalPath(cmdHome, hCmdWid));
	await hJournal.append("wf-created", { rid: "rhw", origin: "main:s1", cwd: cmdCwd, revision: 1 });
	let cmdFenceFail = true;
	const cmdFencedIds = [];
	const cmdContainment = {
		async scan() { return new Map(); },
		async fence(id) {
			cmdFencedIds.push(id);
			if (cmdFenceFail) throw new Error(`Fence timeout: command ${id} still running`);
		},
		async spawn() { throw Object.assign(new Error("spawn-reached"), { code: "EFAULT" }); },
	};
	const cmdExec = createExecutor(
		{ home: cmdHome, config: { providers: { codex: { slots: 2 } }, defaultModel: "codex/gpt-5", writerLock: "queue" }, orch: cmdOrch },
		{ containment: cmdContainment, sweepMs: 30, memory: async () => 16_000, pi: join(cmdHome, "nonexistent-pi") },
	);
	t.after(() => cmdExec.shutdown());
	const cmdEngine = new Engine({ home: cmdHome, config: {}, orch: cmdOrch }, cmdExec, { evaluator: { async start() {}, send() {}, async close() {} } });
	await cmdEngine.store.recover();
	await cmdExec.recover(qCmdWid, cmdEngine.store.workflows.get(qCmdWid).journal, { batch: true });
	await cmdExec.finishRecovery();

	assert.ok(cmdFencedIds.includes(`command:${qCmdCall}#1`));
	assert.ok(cmdFencedIds.includes(`command:${qCmdCall}#3`), "attempt #3 dir must also be recorded and fenced");
	assert.equal(foldLedger(emptyLedger(), cmdOrch.entries()).writers.get(cmdCwd)?.call, qCmdCall, "writer hold retained while command fence fails");

	// Healthy writer waits cleanly instead of entering worktree!
	const hRun = cmdExec.run({
		wid: hCmdWid, widRev: `${hCmdWid}@1`, key: "h", gen: 1, callId: `${hCmdWid}@1/h@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: true },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: cmdCwd, journal: hJournal,
	}).catch(() => {});
	await waitUntil(() => hJournal.entries().some((e) => e.type === "writer-wait"), 3000, 15, "healthy writer waits on quarantined command writer");
	const pruneBlocked = await cmdEngine.decide({ rid: "pcmd-1", kind: "prune", body: { wid: qCmdWid } });
	assert.equal(pruneBlocked.action, "reject");

	// Once command fence succeeds via sweep, writer hold releases, healthy writer acquires it, and prune succeeds!
	cmdFenceFail = false;
	await waitUntil(() => hJournal.entries().some((e) => e.type === "writer-acquired"), 3000, 15, "healthy writer acquires lock after quarantined command fences");
	await cmdExec.shutdown();
	await hRun;
	await cmdEngine.close();
	await hJournal.close();
	await cmdOrch.close();

	// Case D2: Non-ENOENT readdir error on callDir fails closed (retains writer claim, publishes no incomplete replacement), then discovers #3 on retry!
	const rdHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-quar-readdir-"));
	t.after(() => rm(rdHome, { recursive: true, force: true }));
	const rdWid = "01MA6RDQ000000000000000001";
	const rdCall = `${rdWid}@1/build@1`;
	const rdCwd = join(rdHome, "repo");
	await mkdir(rdCwd, { recursive: true });
	const rdCallDir = callDir(rdHome, rdWid, "build", 1);
	await mkdir(dirname(rdCallDir), { recursive: true });
	// Regular file at callDir triggers a real OS ENOTDIR (non-ENOENT) error on readdir().
	await writeFile(rdCallDir, "not-a-directory", "utf8");
	const rdJPath = journalPath(rdHome, rdWid);
	await mkdir(dirname(rdJPath), { recursive: true });
	const rdCorruptBytes = Buffer.from("deadbeef {corrupt}\n00000000 {\"seq\":2}\n", "utf8");
	await writeFile(rdJPath, rdCorruptBytes);
	const rdOrch = await openJournal(orchLedger(rdHome));
	await rdOrch.append("create-intent", { rid: "rrdq", wid: rdWid, origin: "main:s1", cwd: rdCwd, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
	await rdOrch.append("writer-hold", { root: rdCwd, call: rdCall });

	const rdStore = new Store({ home: rdHome, config: {}, orch: rdOrch });
	await assert.rejects(() => rdStore.recover(), (err) => err?.code === "ENOTDIR");
	assert.equal(readdirSync(workflowDir(rdHome, rdWid)).filter((n) => n.startsWith("journal.jsonl.corrupt-")).length, 0, "must not archive or publish incomplete replacement on non-ENOENT readdir error");
	assert.deepEqual(await readFile(rdJPath), rdCorruptBytes, "corrupt journal must stay intact for retry");
	assert.equal(foldLedger(emptyLedger(), rdOrch.entries()).writers.get(rdCwd)?.call, rdCall, "writer claim must remain held");

	// Once callDir is readable and reveals command-3, retry discovery publishes the complete replacement journal including #3!
	await rm(rdCallDir, { force: true });
	await mkdir(join(rdCallDir, "command-3"), { recursive: true });
	await rdStore.recover();
	const rdEntries = rdStore.workflows.get(rdWid).journal.entries();
	assert.ok(rdEntries.some((e) => e.type === "quarantine-exec" && e.exec === `command:${rdCall}#1`));
	assert.ok(rdEntries.some((e) => e.type === "quarantine-exec" && e.exec === `command:${rdCall}#2`));
	assert.ok(rdEntries.some((e) => e.type === "quarantine-exec" && e.exec === `command:${rdCall}#3`), "retry discovery must record command #3");
	await rdStore.close();
	await rdOrch.close();

	// Case E: Failed orphan fence parks the CALL even with spare slots, allocates strictly newer #1.2 after independent retry succeeds despite failing observer scan.
	const parkHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-park-orphan-"));
	t.after(() => rm(parkHome, { recursive: true, force: true }));
	const pWid = "01MA6PRK000000000000000010";
	const pCall = `${pWid}@1/k@1`;
	const pOrphanExec = `${pCall}#1.1`;
	const pOrch = await openJournal(orchLedger(parkHome));
	await pOrch.append("created", { rid: "rp1", wid: pWid, origin: "main:s1" });
	await pOrch.append("hold", { pool: "memory", slot: 0, exec: pOrphanExec });
	await pOrch.append("hold", { pool: "codex", slot: 0, exec: pOrphanExec });
	const pJournal = await openJournal(journalPath(parkHome, pWid));
	await pJournal.append("wf-created", { rid: "rp1", origin: "main:s1", cwd: parkHome, revision: 1 });
	await pJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fpp" });
	const otherWid = "01MA6OTH000000000000000011";
	const otherJournal = await openJournal(journalPath(parkHome, otherWid));
	await otherJournal.append("wf-created", { rid: "ro1", origin: "main:s1", cwd: parkHome, revision: 1 });
	await otherJournal.append("fenced", { exec: `${otherWid}@1/k@1#1.1` });

	let parkFenceFail = true;
	let parkSpawned = false;
	let observerScanCalls = 0;
	const parkFenced = [];
	const parkContainment = {
		async scan() { observerScanCalls++; throw new Error("ordinary observer scan failed"); },
		async fence(execId) {
			parkFenced.push(execId);
			if (execId === pOrphanExec && parkFenceFail) throw new Error("Fence timeout: orphan #1.1 still alive");
		},
		async spawn() { parkSpawned = true; throw Object.assign(new Error("stop-after-park-release"), { code: "EFAULT" }); },
	};
	const pExec = createExecutor(
		{ home: parkHome, config: { providers: { codex: { slots: 4 } }, maxRunning: 4, defaultModel: "codex/gpt-5", k: { trackerMs: 30 } }, orch: pOrch },
		{ containment: parkContainment, sweepMs: 40, memory: async () => 16_000, pi: join(parkHome, "nonexistent-pi") },
	);
	t.after(() => pExec.shutdown());
	await pExec.recover(otherWid, otherJournal, { batch: true });
	await pExec.recover(pWid, pJournal, { batch: true });
	await pExec.finishRecovery();

	const pRun = pExec.run({
		wid: pWid, widRev: `${pWid}@1`, key: "k", gen: 1, callId: pCall,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: parkHome, journal: pJournal,
	});
	await waitUntil(() => observerScanCalls >= 2, 3000, 15, "two failed ordinary observer scans while call stays parked");
	assert.equal(parkSpawned, false);
	assert.equal(pJournal.entries().some((e) => e.type === "exec"), false);

	parkFenceFail = false;
	const pResult = await pRun;
	assert.equal(parkSpawned, true);
	assert.equal(pResult.status, "failed");
	assert.equal(pJournal.entries().find((e) => e.type === "exec")?.exec, `${pCall}#1.2`);
	assert.ok(parkFenced.includes(`${pCall}#1.2`), "new #1.2 must execute its own retirement fence");
	assert.equal(holdings(foldLedger(emptyLedger(), pOrch.entries())).filter((h) => h.exec === pOrphanExec).length, 0);
	await pExec.shutdown();
	await otherJournal.close();
	await pJournal.close();
	await pOrch.close();

	// Case F: Failed preparation with an unfenced ledger-only orphan MUST park before preparation/early-seal and MUST NOT release the writer lock until the orphan fences!
	const prepHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-prep-orphan-"));
	t.after(() => rm(prepHome, { recursive: true, force: true }));
	const prepRepo = join(prepHome, "repo");
	await mkdir(prepRepo, { recursive: true });
	const prepWid = "01MA6PRP000000000000000001";
	const prepCompWid = "01MA6PRC000000000000000002";
	const prepCall = `${prepWid}@1/k@1`;
	const prepOrphan = `${prepCall}#1.1`;
	const prepOrch = await openJournal(orchLedger(prepHome));
	await prepOrch.append("created", { rid: "rpr1", wid: prepWid, origin: "main:s1" });
	await prepOrch.append("created", { rid: "rpr2", wid: prepCompWid, origin: "main:s1" });
	await prepOrch.append("hold", { pool: "memory", slot: 0, exec: prepOrphan });
	await prepOrch.append("hold", { pool: "codex", slot: 0, exec: prepOrphan });
	await prepOrch.append("writer-hold", { root: prepRepo, call: prepCall });
	const prepJournal = await openJournal(journalPath(prepHome, prepWid));
	await prepJournal.append("wf-created", { rid: "rpr1", origin: "main:s1", cwd: prepRepo, revision: 1 });
	await prepJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fppr" });
	const compJournal = await openJournal(journalPath(prepHome, prepCompWid));
	await compJournal.append("wf-created", { rid: "rpr2", origin: "main:s1", cwd: prepRepo, revision: 1 });

	let prepOrphanFail = true;
	let prepCalled = false;
	const prepContainment = {
		async scan() { return new Map(); },
		async fence(execId) {
			if (execId === prepOrphan && prepOrphanFail) throw new Error("Fence timeout: orphan #1.1 still writing");
		},
		async spawn() { throw Object.assign(new Error("stop-after-writer-acquire"), { code: "EFAULT" }); },
	};
	const prepExec = createExecutor(
		{ home: prepHome, config: { providers: { codex: { slots: 2 } }, defaultModel: "codex/gpt-5", writerLock: "queue", k: { trackerMs: 25 } }, orch: prepOrch },
		{
			containment: prepContainment,
			sweepMs: 30,
			memory: async () => 16_000,
			pi: join(prepHome, "nonexistent-pi"),
			effects: {
				async recover() {},
				async prepare(ticket) {
					if (ticket.callId === prepCall) {
						prepCalled = true;
						throw new Error("synthetic preparation failure");
					}
					return { cwd: ticket.cwd };
				},
				async beforeSeal(_t, _exec, result) { return result; },
				async afterSeal() {},
			},
		},
	);
	t.after(() => prepExec.shutdown());
	await prepExec.recover(prepWid, prepJournal, { batch: true });
	await prepExec.finishRecovery();

	// Launch the failing-prep call AND a competing healthy writer on the same repo.
	const prepRun = prepExec.run({
		wid: prepWid, widRev: `${prepWid}@1`, key: "k", gen: 1, callId: prepCall,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: true },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: prepRepo, journal: prepJournal,
	});
	const compRun = prepExec.run({
		wid: prepCompWid, widRev: `${prepCompWid}@1`, key: "c", gen: 1, callId: `${prepCompWid}@1/c@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: true },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: prepRepo, journal: compJournal,
	}).catch(() => {});

	await waitUntil(() => compJournal.entries().some((e) => e.type === "writer-wait"), 3000, 15, "competing writer waits while orphan #1.1 is unfenced");
	assert.equal(prepCalled, false, "preparation must not run while orphan #1.1 is unfenced");
	assert.equal(prepJournal.entries().some((e) => e.type === "exec" || e.type === "sealed"), false, "call must park before creating #1.2 or sealing");
	assert.equal(foldLedger(emptyLedger(), prepOrch.entries()).writers.get(prepRepo)?.call, prepCall, "writer lock must stay held while orphan #1.1 is unfenced");
	assert.equal(compJournal.entries().some((e) => e.type === "writer-acquired"), false);

	// Once orphan #1.1 fences, prepRun wakes, hits preparation failure, seals #1.2 failed, releases writer lock, and compRun acquires it!
	prepOrphanFail = false;
	const prepResult = await prepRun;
	assert.equal(prepCalled, true);
	assert.equal(prepResult.status, "failed");
	assert.match(prepResult.error ?? "", /synthetic preparation failure/);
	assert.equal(prepJournal.entries().find((e) => e.type === "exec")?.exec, `${prepCall}#1.2`);
	await waitUntil(() => compJournal.entries().some((e) => e.type === "writer-acquired"), 3000, 15, "competing writer acquires lock after orphan fences and prep call seals");
	await prepExec.shutdown();
	await compRun;
	await compJournal.close();
	await prepJournal.close();
	await prepOrch.close();

	// Case G (Finding 3 regression): stopping a parked ledger-only orphan call must NOT exit unsealed or retain the writer lock;
	// it distinguishes stop from shutdown, seals `stopped` once the orphan fence succeeds, never runs preparation, and releases the writer lock.
	{
		const stopHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-stop-orphan-"));
		t.after(() => rm(stopHome, { recursive: true, force: true }));
		const stopRepo = join(stopHome, "repo");
		await mkdir(stopRepo, { recursive: true });
		const stopWid = "01MA6STP000000000000000001";
		const comp2Wid = "01MA6STC000000000000000002";
		const stopCall = `${stopWid}@1/k@1`;
		const stopOrphan = `${stopCall}#1.1`;
		const stopOrch = await openJournal(orchLedger(stopHome));
		await stopOrch.append("created", { rid: "rst1", wid: stopWid, origin: "main:s1" });
		await stopOrch.append("created", { rid: "rst2", wid: comp2Wid, origin: "main:s1" });
		await stopOrch.append("hold", { pool: "memory", slot: 0, exec: stopOrphan });
		await stopOrch.append("hold", { pool: "codex", slot: 0, exec: stopOrphan });
		await stopOrch.append("writer-hold", { root: stopRepo, call: stopCall });

		const stopJournal = await openJournal(journalPath(stopHome, stopWid));
		await stopJournal.append("wf-created", { rid: "rst1", origin: "main:s1", cwd: stopRepo, revision: 1 });
		await stopJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpst" });
		const comp2Journal = await openJournal(journalPath(stopHome, comp2Wid));
		await comp2Journal.append("wf-created", { rid: "rst2", origin: "main:s1", cwd: stopRepo, revision: 1 });

		let stopOrphanFail = true;
		let stopPrepCalled = false;
		const stopContainment = {
			async scan() { return new Map(); },
			async fence(execId) {
				if (execId === stopOrphan && stopOrphanFail) throw new Error("Fence timeout: ledger-only orphan still alive");
			},
			async spawn() { throw Object.assign(new Error("stop-after-comp2-acquire"), { code: "EFAULT" }); },
		};
		const stopExec = createExecutor(
			{ home: stopHome, config: { providers: { codex: { slots: 2 } }, defaultModel: "codex/gpt-5", writerLock: "queue", k: { trackerMs: 25 } }, orch: stopOrch },
			{
				containment: stopContainment,
				sweepMs: 30,
				memory: async () => 16_000,
				pi: join(stopHome, "nonexistent-pi"),
				effects: {
					async recover() {},
					async prepare(ticket) {
						if (ticket.callId === stopCall) stopPrepCalled = true;
						return { cwd: ticket.cwd };
					},
					async beforeSeal(_t, _exec, result) { return result; },
					async afterSeal() {},
				},
			},
		);
		t.after(() => stopExec.shutdown());
		await stopExec.recover(stopWid, stopJournal, { batch: true });
		await stopExec.finishRecovery();

		let stopRunSettled = false;
		const stopRun = stopExec.run({
			wid: stopWid, widRev: `${stopWid}@1`, key: "k", gen: 1, callId: stopCall,
			spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: true },
			agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
			cwd: stopRepo, journal: stopJournal,
		}).finally(() => { stopRunSettled = true; });
		const comp2Run = stopExec.run({
			wid: comp2Wid, widRev: `${comp2Wid}@1`, key: "c", gen: 1, callId: `${comp2Wid}@1/c@1`,
			spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: true },
			agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
			cwd: stopRepo, journal: comp2Journal,
		}).catch(() => {});

		await waitUntil(() => comp2Journal.entries().some((e) => e.type === "writer-wait"), 3000, 15, "competing writer waits on parked orphan call");
		// Stop the parked call while the orphan fence is still failing: stop() must return promptly, keep call parked (not ExecutorShutdown), and keep writer lock held.
		await stopExec.stop({ wid: stopWid, callId: stopCall });
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(stopRunSettled, false, "stopping a parked orphan call must not exit unsealed with ExecutorShutdown before orphan fences");
		assert.equal(stopPrepCalled, false, "preparation must not run while parked");
		assert.equal(foldLedger(emptyLedger(), stopOrch.entries()).writers.get(stopRepo)?.call, stopCall, "writer lock must stay held while orphan is unfenced");
		assert.equal(comp2Journal.entries().some((e) => e.type === "writer-acquired"), false);

		// Once orphan fences, call seals `stopped` WITHOUT running preparation, releases its writer lock, and competing writer acquires it!
		stopOrphanFail = false;
		const stopResult = await stopRun;
		assert.equal(stopResult.status, "stopped");
		assert.equal(stopPrepCalled, false, "stopped parked orphan call must seal stopped before preparation");
		assert.equal(stopJournal.entries().find((e) => e.type === "sealed" && e.call === stopCall)?.result?.status, "stopped");
		assert.equal(holdings(foldLedger(emptyLedger(), stopOrch.entries())).filter((h) => h.exec === stopOrphan).length, 0);
		await waitUntil(() => comp2Journal.entries().some((e) => e.type === "writer-acquired"), 3000, 15, "competing writer acquires lock after stopped parked orphan seals");
		await stopExec.shutdown();
		await comp2Run;
		await comp2Journal.close();
		await stopJournal.close();
		await stopOrch.close();
	}

	// Case G2: non-active ledger-only orphan stopped before any run() starts still seals `stopped` and releases writer lock on orphan retry.
	{
		const naHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-stop-orphan-noactive-"));
		t.after(() => rm(naHome, { recursive: true, force: true }));
		const naRepo = join(naHome, "repo");
		await mkdir(naRepo, { recursive: true });
		const naWid = "01MA6SNA000000000000000001";
		const naCall = `${naWid}@1/k@1`;
		const naOrphan = `${naCall}#1.1`;
		const naOrch = await openJournal(orchLedger(naHome));
		await naOrch.append("created", { rid: "rsna", wid: naWid, origin: "main:s1" });
		await naOrch.append("hold", { pool: "memory", slot: 0, exec: naOrphan });
		await naOrch.append("writer-hold", { root: naRepo, call: naCall });
		const naJournal = await openJournal(journalPath(naHome, naWid));
		await naJournal.append("wf-created", { rid: "rsna", origin: "main:s1", cwd: naRepo, revision: 1 });
		await naJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpsna" });

		let naFail = true;
		const naExec = createExecutor(
			{ home: naHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: naOrch },
			{
				containment: {
					async scan() { return new Map(); },
					async fence(execId) { if (execId === naOrphan && naFail) throw new Error("Fence timeout: non-active orphan"); },
				},
				sweepMs: 30,
			},
		);
		t.after(() => naExec.shutdown());
		await naExec.recover(naWid, naJournal, { batch: true });
		await naExec.finishRecovery();
		await naExec.stop({ wid: naWid, callId: naCall });
		assert.ok(naJournal.entries().some((e) => e.type === "stop-intent" && e.call === naCall));
		assert.equal(foldLedger(emptyLedger(), naOrch.entries()).writers.get(naRepo)?.call, naCall);
		naFail = false;
		await waitUntil(
			() => naJournal.entries().some((e) => e.type === "sealed" && e.call === naCall && e.result?.status === "stopped") &&
				!foldLedger(emptyLedger(), naOrch.entries()).writers.has(naRepo),
			3000,
			15,
			"non-active stopped orphan to seal stopped and release writer lock",
		);
		await naExec.shutdown();
		await naJournal.close();
		await naOrch.close();
	}

	// Case G3 (P0 regression): inactive orphan stop/retry race with slot release and stop-intent commit paused independently.
	// Subcase A: stop() arrives while orphan's slot release is committing; slot release finishes and retry removes orphan from
	// tracking before stop-intent commits -> stop() MUST still seal `stopped` and release the writer lock via the shared path.
	{
		const raceHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-stop-orphan-race-a-"));
		t.after(() => rm(raceHome, { recursive: true, force: true }));
		const raceRepo = join(raceHome, "repo");
		await mkdir(raceRepo, { recursive: true });
		const raceWid = "01MA6RCE000000000000000001";
		const raceCall = `${raceWid}@1/k@1`;
		const raceOrphan = `${raceCall}#1.1`;
		const raceOrch = await openJournal(orchLedger(raceHome));
		await raceOrch.append("created", { rid: "rrce1", wid: raceWid, origin: "main:s1" });
		await raceOrch.append("hold", { pool: "memory", slot: 0, exec: raceOrphan });
		await raceOrch.append("writer-hold", { root: raceRepo, call: raceCall });
		const raceJournal = await openJournal(journalPath(raceHome, raceWid));
		await raceJournal.append("wf-created", { rid: "rrce1", origin: "main:s1", cwd: raceRepo, revision: 1 });
		await raceJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fprce1" });

		let releaseEntered;
		const releasePaused = new Promise((r) => { releaseEntered = r; });
		let allowRelease;
		const waitRelease = new Promise((r) => { allowRelease = r; });
		const origOrchAppend = raceOrch.append.bind(raceOrch);
		raceOrch.append = async (type, payload) => {
			if (type === "release" && payload?.exec === raceOrphan) {
				releaseEntered();
				await waitRelease;
			}
			return origOrchAppend(type, payload);
		};

		let stopIntentEntered;
		const stopIntentPaused = new Promise((r) => { stopIntentEntered = r; });
		let allowStopIntent;
		const waitStopIntent = new Promise((r) => { allowStopIntent = r; });
		const origJournalAppend = raceJournal.append.bind(raceJournal);
		raceJournal.append = async (type, payload) => {
			if (type === "stop-intent" && payload?.call === raceCall) {
				stopIntentEntered();
				await waitStopIntent;
			}
			return origJournalAppend(type, payload);
		};

		let raceFail = true;
		const raceExec = createExecutor(
			{ home: raceHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: raceOrch },
			{
				containment: {
					async scan() { return new Map(); },
					async fence(execId) { if (execId === raceOrphan && raceFail) throw new Error("Fence timeout: race orphan"); },
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowRelease?.();
			allowStopIntent?.();
			await raceExec.shutdown();
		});
		await raceExec.recover(raceWid, raceJournal, { batch: true });
		await raceExec.finishRecovery();

		// Let orphan retry fence raceOrphan and pause right while slot release is committing.
		raceFail = false;
		await waitFor(releasePaused, 5000, "orphan release to pause");
		assert.ok(raceJournal.entries().some((e) => e.type === "fenced" && e.exec === raceOrphan), "orphan fence must be committed before release");
		assert.equal(foldLedger(emptyLedger(), raceOrch.entries()).writers.get(raceRepo)?.call, raceCall);

		// Call stop() while slot release is still paused, then unpause slot release so retry removes orphan BEFORE stop-intent commits.
		const stopPromise = raceExec.stop({ wid: raceWid, callId: raceCall });
		await new Promise((r) => setTimeout(r, 20));
		allowRelease();
		await waitFor(stopIntentPaused, 5000, "stop-intent to pause");
		// Let retryOrphans() finish removing raceOrphan from orphanFailing while stop-intent is still paused.
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(raceJournal.entries().some((e) => e.type === "stop-intent" && e.call === raceCall), false, "stop-intent must still be paused");
		assert.equal(raceJournal.entries().some((e) => e.type === "sealed" && e.call === raceCall), false, "call must not seal before stop-intent commits");
		assert.equal(foldLedger(emptyLedger(), raceOrch.entries()).writers.get(raceRepo)?.call, raceCall, "writer lock must still be held before seal");

		// Now commit stop-intent: stop() must seal `stopped` via the shared path and release the writer lock.
		allowStopIntent();
		await stopPromise;
		assert.ok(raceJournal.entries().some((e) => e.type === "stop-intent" && e.call === raceCall));
		assert.equal(raceJournal.entries().find((e) => e.type === "sealed" && e.call === raceCall)?.result?.status, "stopped", "stop() must seal inactive orphan after late stop-intent commit");
		assert.ok(raceJournal.entries().some((e) => e.type === "exec" && e.exec === `${raceCall}#1.2`));
		assert.ok(raceJournal.entries().some((e) => e.type === "fenced" && e.exec === `${raceCall}#1.2`));
		assert.equal(holdings(foldLedger(emptyLedger(), raceOrch.entries())).filter((h) => h.exec === raceOrphan).length, 0);
		assert.equal(foldLedger(emptyLedger(), raceOrch.entries()).writers.has(raceRepo), false, "writer lock must be released once sealed stopped");

		await raceExec.shutdown();
		await raceJournal.close();
		await raceOrch.close();
	}

	// Subcase B (reverse interleaving): stop-intent commits while orphan fence is in flight and slot release is paused independently ->
	// stop() returns without premature sealing, and once slot release commits the orphan retry seals `stopped` and releases the writer lock.
	{
		const race2Home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-stop-orphan-race-b-"));
		t.after(() => rm(race2Home, { recursive: true, force: true }));
		const race2Repo = join(race2Home, "repo");
		await mkdir(race2Repo, { recursive: true });
		const race2Wid = "01MA6RCB000000000000000002";
		const race2Call = `${race2Wid}@1/k@1`;
		const race2Orphan = `${race2Call}#1.1`;
		const race2Orch = await openJournal(orchLedger(race2Home));
		await race2Orch.append("created", { rid: "rrce2", wid: race2Wid, origin: "main:s1" });
		await race2Orch.append("hold", { pool: "memory", slot: 0, exec: race2Orphan });
		await race2Orch.append("writer-hold", { root: race2Repo, call: race2Call });
		const race2Journal = await openJournal(journalPath(race2Home, race2Wid));
		await race2Journal.append("wf-created", { rid: "rrce2", origin: "main:s1", cwd: race2Repo, revision: 1 });
		await race2Journal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fprce2" });

		let fence2Entered;
		const fence2Paused = new Promise((r) => { fence2Entered = r; });
		let allowFence2;
		const waitFence2 = new Promise((r) => { allowFence2 = r; });

		let release2Entered;
		const release2Paused = new Promise((r) => { release2Entered = r; });
		let allowRelease2;
		const waitRelease2 = new Promise((r) => { allowRelease2 = r; });
		const origOrch2Append = race2Orch.append.bind(race2Orch);
		race2Orch.append = async (type, payload) => {
			if (type === "release" && payload?.exec === race2Orphan) {
				release2Entered();
				await waitRelease2;
			}
			return origOrch2Append(type, payload);
		};

		let intent2Entered;
		const intent2Paused = new Promise((r) => { intent2Entered = r; });
		let allowIntent2;
		const waitIntent2 = new Promise((r) => { allowIntent2 = r; });
		const origJournal2Append = race2Journal.append.bind(race2Journal);
		race2Journal.append = async (type, payload) => {
			if (type === "stop-intent" && payload?.call === race2Call) {
				intent2Entered();
				await waitIntent2;
			}
			return origJournal2Append(type, payload);
		};

		let fence2Attempts = 0;
		const race2Exec = createExecutor(
			{ home: race2Home, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: race2Orch },
			{
				containment: {
					async scan() { return new Map(); },
					async fence(execId) {
						if (execId === race2Orphan) {
							fence2Attempts++;
							if (fence2Attempts === 1) throw new Error("Fence timeout: initial recovery");
							if (fence2Attempts === 2) {
								fence2Entered();
								await waitFence2;
							}
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowFence2?.();
			allowRelease2?.();
			allowIntent2?.();
			await race2Exec.shutdown();
		});
		await race2Exec.recover(race2Wid, race2Journal, { batch: true });
		await race2Exec.finishRecovery();

		await waitFor(fence2Paused, 5000, "second orphan fence to pause");
		const stop2Promise = race2Exec.stop({ wid: race2Wid, callId: race2Call });
		await waitFor(intent2Paused, 5000, "stop-intent to pause");
		allowIntent2();
		await stop2Promise;
		assert.ok(race2Journal.entries().some((e) => e.type === "stop-intent" && e.call === race2Call));
		assert.equal(race2Journal.entries().some((e) => e.type === "sealed" && e.call === race2Call), false, "must not seal while orphan fence is still in flight");
		assert.equal(foldLedger(emptyLedger(), race2Orch.entries()).writers.get(race2Repo)?.call, race2Call);

		allowFence2();
		await waitFor(release2Paused, 5000, "orphan release to pause");
		assert.equal(race2Journal.entries().some((e) => e.type === "sealed" && e.call === race2Call), false, "must not seal before slot release completes");
		assert.equal(foldLedger(emptyLedger(), race2Orch.entries()).writers.get(race2Repo)?.call, race2Call);

		allowRelease2();
		await waitUntil(
			() => race2Journal.entries().some((e) => e.type === "sealed" && e.call === race2Call && e.result?.status === "stopped") &&
				!foldLedger(emptyLedger(), race2Orch.entries()).writers.has(race2Repo),
			3000,
			15,
			"orphan retry to seal stopped and release writer lock after slot release unpauses",
		);
		assert.equal(holdings(foldLedger(emptyLedger(), race2Orch.entries())).filter((h) => h.exec === race2Orphan).length, 0);

		await race2Exec.shutdown();
		await race2Journal.close();
		await race2Orch.close();
	}

	// Case G4 (P0 regression): persisted stop-intent with TWO ledger-only orphan executions for the same call.
	// Recovery must defer sealing until EVERY orphan for the call has been fenced and its slots released (including when the second fence pauses).
	{
		const multiHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-two-orphans-stop-"));
		t.after(() => rm(multiHome, { recursive: true, force: true }));
		const multiRepo = join(multiHome, "repo");
		await mkdir(multiRepo, { recursive: true });
		const multiWid = "01MA6TWO000000000000000001";
		const multiCall = `${multiWid}@1/k@1`;
		const orphan1 = `${multiCall}#1.1`;
		const orphan2 = `${multiCall}#1.2`;
		const multiOrch = await openJournal(orchLedger(multiHome));
		await multiOrch.append("created", { rid: "rtwo1", wid: multiWid, origin: "main:s1" });
		await multiOrch.append("hold", { pool: "memory", slot: 0, exec: orphan1 });
		await multiOrch.append("hold", { pool: "memory", slot: 1, exec: orphan2 });
		await multiOrch.append("writer-hold", { root: multiRepo, call: multiCall });
		const multiJournal = await openJournal(journalPath(multiHome, multiWid));
		await multiJournal.append("wf-created", { rid: "rtwo1", origin: "main:s1", cwd: multiRepo, revision: 1 });
		await multiJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fptwo1" });
		await multiJournal.append("stop-intent", { call: multiCall });

		let secondFenceEntered;
		const secondFencePaused = new Promise((r) => { secondFenceEntered = r; });
		let allowSecondFence;
		const waitSecondFence = new Promise((r) => { allowSecondFence = r; });
		const multiExec = createExecutor(
			{ home: multiHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: multiOrch },
			{
				containment: {
					async scan() { return new Map(); },
					async fence(execId) {
						if (execId === orphan2) {
							secondFenceEntered();
							await waitSecondFence;
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowSecondFence?.();
			await multiExec.shutdown();
		});
		await multiExec.recover(multiWid, multiJournal, { batch: true });
		const finishPromise = multiExec.finishRecovery();

		await waitFor(secondFencePaused, 5000, "second orphan fence to pause");
		// First orphan is already fenced and released, while second orphan is still unfenced and holding slot 1.
		assert.ok(multiJournal.entries().some((e) => e.type === "fenced" && e.exec === orphan1), "first orphan must already be fenced");
		assert.equal(holdings(foldLedger(emptyLedger(), multiOrch.entries())).filter((h) => h.exec === orphan1).length, 0, "first orphan slot must be released");
		assert.equal(holdings(foldLedger(emptyLedger(), multiOrch.entries())).filter((h) => h.exec === orphan2).length, 1, "second orphan must still hold its slot");
		assert.equal(multiJournal.entries().some((e) => e.type === "sealed" && e.call === multiCall), false, "must NOT seal stopped while second orphan is still unfenced");
		assert.equal(foldLedger(emptyLedger(), multiOrch.entries()).writers.get(multiRepo)?.call, multiCall, "writer lock must stay held while second orphan is unfenced");

		// Even a concurrent stop() while the second fence is paused must NOT seal prematurely.
		await multiExec.stop({ wid: multiWid, callId: multiCall });
		assert.equal(multiJournal.entries().some((e) => e.type === "sealed" && e.call === multiCall), false, "concurrent stop() must NOT seal while second orphan is still held/unfenced");
		assert.equal(foldLedger(emptyLedger(), multiOrch.entries()).writers.get(multiRepo)?.call, multiCall);

		// Once the second fence completes and releases its slot, recovery seals `stopped` and releases the writer lock.
		allowSecondFence();
		await finishPromise;
		assert.ok(multiJournal.entries().some((e) => e.type === "fenced" && e.exec === orphan2), "second orphan must be fenced");
		assert.equal(holdings(foldLedger(emptyLedger(), multiOrch.entries())).filter((h) => h.exec === orphan2).length, 0, "second orphan slot must be released");
		assert.equal(multiJournal.entries().find((e) => e.type === "sealed" && e.call === multiCall)?.result?.status, "stopped", "call must seal stopped once all orphans are fenced and released");
		assert.ok(multiJournal.entries().some((e) => e.type === "exec" && e.exec === `${multiCall}#1.3`), "seal execution must allocate strictly newer epoch #1.3");
		assert.equal(foldLedger(emptyLedger(), multiOrch.entries()).writers.has(multiRepo), false, "writer lock must be released once sealed stopped");

		await multiExec.shutdown();
		await multiJournal.close();
		await multiOrch.close();
	}

	// Case G5 (P1 regression): late stop() allocates a new execution (#1.2) whose FIRST fence times out;
	// ordinary sweep retries #1.2, completes via settleStoppedInactive(), seals `stopped`, AND releases the writer lock without a competing writer.
	{
		const sweepStopHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-sweep-stop-writer-"));
		t.after(() => rm(sweepStopHome, { recursive: true, force: true }));
		const sweepStopRepo = join(sweepStopHome, "repo");
		await mkdir(sweepStopRepo, { recursive: true });
		const ssWid = "01MA6SSW000000000000000001";
		const ssCall = `${ssWid}@1/k@1`;
		const ssOrphan = `${ssCall}#1.1`;
		const ssSealExec = `${ssCall}#1.2`;
		const ssOrch = await openJournal(orchLedger(sweepStopHome));
		await ssOrch.append("created", { rid: "rssw1", wid: ssWid, origin: "main:s1" });
		await ssOrch.append("hold", { pool: "memory", slot: 0, exec: ssOrphan });
		await ssOrch.append("writer-hold", { root: sweepStopRepo, call: ssCall });
		const ssJournal = await openJournal(journalPath(sweepStopHome, ssWid));
		await ssJournal.append("wf-created", { rid: "rssw1", origin: "main:s1", cwd: sweepStopRepo, revision: 1 });
		await ssJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpssw1" });

		let sealExecAttempts = 0;
		let allowSweepRetry;
		const waitSweepRetry = new Promise((r) => { allowSweepRetry = r; });
		const ssExec = createExecutor(
			{ home: sweepStopHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: ssOrch },
			{
				containment: {
					async scan() { return new Map(); },
					async fence(execId) {
						if (execId === ssSealExec) {
							sealExecAttempts++;
							if (sealExecAttempts === 1) throw new Error("Fence timeout: newly allocated seal exec");
							await waitSweepRetry;
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowSweepRetry?.();
			await ssExec.shutdown();
		});
		await ssExec.recover(ssWid, ssJournal, { batch: true });
		await ssExec.finishRecovery();
		// Orphan #1.1 fenced and released cleanly; no stop-intent yet so writer lock stays held.
		assert.ok(ssJournal.entries().some((e) => e.type === "fenced" && e.exec === ssOrphan));
		assert.equal(holdings(foldLedger(emptyLedger(), ssOrch.entries())).filter((h) => h.exec === ssOrphan).length, 0);
		assert.equal(foldLedger(emptyLedger(), ssOrch.entries()).writers.get(sweepStopRepo)?.call, ssCall);

		// Late stop() allocates #1.2, hits first-fence timeout, records fence-failed, and leaves call unsealed + writer lock held.
		await ssExec.stop({ wid: ssWid, callId: ssCall });
		assert.ok(sealExecAttempts >= 1, "late stop() must have attempted first fence on newly allocated #1.2");
		assert.ok(ssJournal.entries().some((e) => e.type === "exec" && e.exec === ssSealExec));
		assert.ok(ssJournal.entries().some((e) => e.type === "fence-failed" && e.exec === ssSealExec));
		assert.equal(ssJournal.entries().some((e) => e.type === "sealed" && e.call === ssCall), false, "call must remain unsealed while #1.2 fence is failing");
		assert.equal(foldLedger(emptyLedger(), ssOrch.entries()).writers.get(sweepStopRepo)?.call, ssCall, "writer lock must remain held while #1.2 fence is failing");

		// Let the ordinary sweep retry #1.2 and succeed (with NO competing writer!): must seal `stopped` AND release the writer lock.
		allowSweepRetry();
		await waitUntil(
			() => ssJournal.entries().some((e) => e.type === "sealed" && e.call === ssCall && e.result?.status === "stopped") &&
				!foldLedger(emptyLedger(), ssOrch.entries()).writers.has(sweepStopRepo),
			3000,
			15,
			"ordinary sweep completion to seal stopped and release writer lock via settleStoppedInactive",
		);
		assert.ok(sealExecAttempts >= 2, "ordinary sweep must have retried #1.2");
		assert.ok(ssJournal.entries().some((e) => e.type === "fenced" && e.exec === ssSealExec));
		assert.ok(ssJournal.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${ssSealExec}` && e.resolution === "fenced"));
		assert.equal(foldLedger(emptyLedger(), ssOrch.entries()).writers.has(sweepStopRepo), false, "writer lock must be released immediately after sweep seals stopped");

		await ssExec.shutdown();
		await ssJournal.close();
		await ssOrch.close();
	}

	// Case G5b (P0 + P1 + P2 regression):
	// 1. Scan barriers gate on the target set (`rfOrphan` AND `rfSealExec`) rather than raw scan count so an early
	//    25 ms timer scan before `#1.2` enters targets cannot catch the wrong sweep, and all barriers release on cleanup.
	// 2. Sweep #1: older already-fenced `#1.1` fails re-fence while current `#1.2` succeeds; settlement defers.
	// 3. Sweep #2 (P0): scan sees BOTH `#1.1` and `#1.2` alive. When `#1.1` re-fences first (`wasFenced = true`),
	//    settlement MUST still defer while `#1.2` is observed live and unfenced (and when `#1.2`'s re-fence fails),
	//    never releasing the writer lock before `#1.2` is checked and fenced.
	// 4. Sweep #3: `#1.2` re-fences cleanly (`wasFenced = true`); swept() seals `stopped` and releases the writer lock
	//    without redundant slot release.
	{
		const refenceHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-refence-stop-settle-"));
		t.after(() => rm(refenceHome, { recursive: true, force: true }));
		const refenceRepo = join(refenceHome, "repo");
		await mkdir(refenceRepo, { recursive: true });
		const rfWid = "01MA6RFS000000000000000001";
		const rfCall = `${rfWid}@1/k@1`;
		const rfOrphan = `${rfCall}#1.1`;
		const rfSealExec = `${rfCall}#1.2`;
		const rfOrch = await openJournal(orchLedger(refenceHome));
		await rfOrch.append("created", { rid: "rrfs1", wid: rfWid, origin: "main:s1" });
		await rfOrch.append("hold", { pool: "memory", slot: 0, exec: rfOrphan });
		await rfOrch.append("writer-hold", { root: refenceRepo, call: rfCall });
		const rfJournal = await openJournal(journalPath(refenceHome, rfWid));
		await rfJournal.append("wf-created", { rid: "rrfs1", origin: "main:s1", cwd: refenceRepo, revision: 1 });
		await rfJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fprfs1" });

		let sealAttempts = 0;
		let orphanRefenceAttempts = 0;
		let orphanRefenceFail = true;
		let sealRefenceFail = true;
		let allowSweep1;
		const waitSweep1 = new Promise((r) => { allowSweep1 = r; });
		let allowSweep2;
		const waitSweep2 = new Promise((r) => { allowSweep2 = r; });
		let allowSweep3;
		const waitSweep3 = new Promise((r) => { allowSweep3 = r; });
		let sealRefenceEntered = false;
		let allowSealRefence;
		const waitSealRefence = new Promise((r) => { allowSealRefence = r; });
		let pairedScans = 0;
		const rfExec = createExecutor(
			{ home: refenceHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: rfOrch },
			{
				containment: {
					async scan(targets) {
						// Gate on the target set containing BOTH #1.1 and #1.2 so an early timer scan never consumes a barrier.
						if (!targets.has(rfOrphan) || !targets.has(rfSealExec))
							return new Map();
						pairedScans++;
						const scanIndex = pairedScans;
						if (scanIndex === 1) await waitSweep1;
						else if (scanIndex === 2) await waitSweep2;
						else await waitSweep3;
						const out = new Map();
						if (scanIndex === 1) {
							out.set(rfOrphan, [{ pid: 9011, ppid: 1, start: "639000000000000000" }]);
						} else if (scanIndex === 2) {
							out.set(rfOrphan, [{ pid: 9011, ppid: 1, start: "639000000000000000" }]);
							out.set(rfSealExec, [{ pid: 9012, ppid: 1, start: "639000000000000001" }]);
						} else {
							out.set(rfSealExec, [{ pid: 9012, ppid: 1, start: "639000000000000001" }]);
						}
						return out;
					},
					async fence(execId) {
						if (execId === rfSealExec) {
							sealAttempts++;
							if (sealAttempts === 1) throw new Error("Fence timeout: initial #1.2 fence");
							if (sealAttempts === 2) return;
							if (sealAttempts === 3) {
								sealRefenceEntered = true;
								await waitSealRefence;
								if (sealRefenceFail) throw new Error("Fence timeout: live #1.2 re-fence failed");
							}
							return;
						}
						if (execId === rfOrphan && sealAttempts >= 1) {
							orphanRefenceAttempts++;
							if (orphanRefenceFail) throw new Error("Fence timeout: older #1.1 re-fence failed");
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowSweep1?.();
			allowSweep2?.();
			allowSweep3?.();
			allowSealRefence?.();
			await rfExec.shutdown();
		});
		await rfExec.recover(rfWid, rfJournal, { batch: true });
		await rfExec.finishRecovery();

		// Let the 25 ms sweep timer fire at least once before #1.2 exists to confirm target-set gating ignores pre-#1.2 scans.
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(pairedScans, 0, "pre-#1.2 scans must not consume paired-target scan barriers");

		const initialOrphanReleases = rfOrch.entries().filter((e) => e.type === "release" && e.exec === rfOrphan).length;
		assert.equal(initialOrphanReleases, 1, "initial recovery must release #1.1 slot once");
		assert.ok(rfJournal.entries().some((e) => e.type === "fenced" && e.exec === rfOrphan));

		// Late stop() allocates #1.2 whose first fence fails, scheduling paired sweep #1.
		await rfExec.stop({ wid: rfWid, callId: rfCall });
		assert.equal(sealAttempts, 1);
		assert.equal(rfJournal.entries().some((e) => e.type === "sealed" && e.call === rfCall), false);

		// Paired sweep #1: older already-fenced #1.1 re-fence fails FIRST, then current #1.2 fence succeeds.
		// Settlement MUST defer because callFailingFence() still sees #1.1.
		allowSweep1();
		await waitUntil(
			() => rfJournal.entries().some((e) => e.type === "fenced" && e.exec === rfSealExec) &&
				rfJournal.entries().some((e) => e.type === "fence-failed" && e.exec === rfOrphan),
			3000,
			15,
			"sweep #1 to fail #1.1 re-fence and succeed #1.2 fence",
		);
		const orphanFailSeq = rfJournal.entries().findLast((e) => e.type === "fence-failed" && e.exec === rfOrphan)?.seq ?? 0;
		assert.equal(orphanRefenceAttempts, 1);
		assert.equal(rfJournal.entries().some((e) => e.type === "sealed" && e.call === rfCall), false, "must defer sealing while older #1.1 re-fence is failing");
		assert.equal(foldLedger(emptyLedger(), rfOrch.entries()).writers.get(refenceRepo)?.call, rfCall, "writer lock must stay held while older #1.1 re-fence is failing");

		// Paired sweep #2 (P0): scan sees BOTH #1.1 and #1.2 alive. #1.1 re-fences cleanly first (`wasFenced = true`),
		// while #1.2's re-fence pauses before failing. Settlement MUST NOT seal or release the writer lock before #1.2 is fenced!
		orphanRefenceFail = false;
		allowSweep2();
		await waitUntil(() => sealRefenceEntered, 5000, 15, "live #1.2 re-fence to pause");
		assert.ok(
			rfJournal.entries().some((e) => e.type === "fenced" && e.exec === rfOrphan && e.seq > orphanFailSeq),
			"successful #1.1 re-fence must append a new durable fenced record after fence-failed",
		);
		assert.ok(rfJournal.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${rfOrphan}` && e.resolution === "fenced"));
		assert.equal(rfJournal.entries().some((e) => e.type === "sealed" && e.call === rfCall), false, "P0: #1.1 re-fence completion must NOT seal call while observed-live #1.2 has not been fenced yet");
		assert.equal(foldLedger(emptyLedger(), rfOrch.entries()).writers.get(refenceRepo)?.call, rfCall, "P0: writer lock must remain held while observed-live #1.2 has not been fenced yet");

		// Let #1.2's re-fence fail: call must still stay unsealed and writer lock must stay held with durable fence-failed for #1.2.
		const sealInitialFencedSeq = rfJournal.entries().findLast((e) => e.type === "fenced" && e.exec === rfSealExec)?.seq ?? 0;
		allowSealRefence();
		await waitUntil(
			() => rfJournal.entries().some((e) => e.type === "fence-failed" && e.exec === rfSealExec && e.seq > sealInitialFencedSeq),
			3000,
			15,
			"sweep #2 to record durable fence-failed for #1.2 re-fence",
		);
		const sealRefenceFailSeq = rfJournal.entries().findLast((e) => e.type === "fence-failed" && e.exec === rfSealExec)?.seq ?? 0;
		assert.equal(rfJournal.entries().some((e) => e.type === "sealed" && e.call === rfCall), false, "must stay unsealed after #1.2 re-fence fails");
		assert.equal(foldLedger(emptyLedger(), rfOrch.entries()).writers.get(refenceRepo)?.call, rfCall, "writer lock must stay held after #1.2 re-fence fails");

		// Paired sweep #3: #1.2 re-fence succeeds (`wasFenced = true`); swept() must retry settlement and release writer lock without redundant slot release.
		sealRefenceFail = false;
		allowSweep3();
		await waitUntil(
			() => rfJournal.entries().some((e) => e.type === "sealed" && e.call === rfCall && e.result?.status === "stopped") &&
				!foldLedger(emptyLedger(), rfOrch.entries()).writers.has(refenceRepo),
			3000,
			15,
			"successful re-fence of #1.2 (wasFenced=true) to seal stopped and release writer lock",
		);
		assert.ok(orphanRefenceAttempts >= 2, "sweep #2 must have re-fenced #1.1");
		assert.ok(sealAttempts >= 4, "sweep #3 must have re-fenced #1.2");
		assert.ok(
			rfJournal.entries().some((e) => e.type === "fenced" && e.exec === rfSealExec && e.seq > sealRefenceFailSeq),
			"successful #1.2 re-fence must append a new durable fenced record after its fence-failed",
		);
		assert.ok(rfJournal.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${rfSealExec}` && e.resolution === "fenced"));
		assert.equal(
			rfOrch.entries().filter((e) => e.type === "release" && e.exec === rfOrphan).length,
			initialOrphanReleases,
			"wasFenced re-fence completion must skip redundant slot release",
		);

		await rfExec.shutdown();
		await rfJournal.close();
		await rfOrch.close();
	}

	// Case G6 (P1 regression): restart after recovery releases a stopped call's last orphan slot but dies before draining
	// the in-memory `settleCandidates` map (e.g. while fencing an unrelated call's orphan). The next startup sees ZERO
	// remaining holds for the call, rebuilds settlement candidates from durable `stop-intent` + orphan `fenced` records,
	// seals the call `stopped`, and releases its writer lock.
	{
		const restartHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-restart-orphan-settle-"));
		t.after(() => rm(restartHome, { recursive: true, force: true }));
		const r1Repo = join(restartHome, "repo");
		await mkdir(r1Repo, { recursive: true });
		const r1Wid = "01MA6RST000000000000000001";
		const r2Wid = "01MA6RST000000000000000002";
		const r1Call = `${r1Wid}@1/k@1`;
		const r2Call = `${r2Wid}@1/u@1`;
		const r1Orphan = `${r1Call}#1.1`;
		const r2Orphan = `${r2Call}#1.1`;

		const rOrch1 = await openJournal(orchLedger(restartHome));
		await rOrch1.append("created", { rid: "rrst1", wid: r1Wid, origin: "main:s1" });
		await rOrch1.append("created", { rid: "rrst2", wid: r2Wid, origin: "main:s1" });
		await rOrch1.append("hold", { pool: "memory", slot: 0, exec: r1Orphan });
		await rOrch1.append("hold", { pool: "memory", slot: 1, exec: r2Orphan });
		await rOrch1.append("writer-hold", { root: r1Repo, call: r1Call });

		const r1Journal1 = await openJournal(journalPath(restartHome, r1Wid));
		await r1Journal1.append("wf-created", { rid: "rrst1", origin: "main:s1", cwd: r1Repo, revision: 1 });
		await r1Journal1.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fprst1" });
		await r1Journal1.append("stop-intent", { call: r1Call });

		const r2Journal1 = await openJournal(journalPath(restartHome, r2Wid));
		await r2Journal1.append("wf-created", { rid: "rrst2", origin: "main:s1", cwd: restartHome, revision: 1 });
		await r2Journal1.append("call", { pos: 0, key: "u", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fprst2" });

		// Startup #1: fences and releases r1Orphan, then dies while fencing unrelated r2Orphan before draining settleCandidates.
		let r2FenceEntered;
		const r2FencePaused = new Promise((r) => { r2FenceEntered = r; });
		let allowR2Fence;
		const waitR2Fence = new Promise((r) => { allowR2Fence = r; });
		const rExec1 = createExecutor(
			{ home: restartHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: rOrch1 },
			{
				containment: {
					async scan() { return new Map(); },
					async fence(execId) {
						if (execId === r2Orphan) {
							r2FenceEntered();
							await waitR2Fence;
							throw new Error("Fence timeout: startup #1 interrupted on unrelated call");
						}
					},
				},
				sweepMs: 60_000,
			},
		);
		t.after(async () => {
			allowR2Fence?.();
			await rExec1.shutdown();
		});
		await rExec1.recover(r1Wid, r1Journal1, { batch: true });
		await rExec1.recover(r2Wid, r2Journal1, { batch: true });
		const finish1 = rExec1.finishRecovery();

		await waitFor(r2FencePaused, 5000, "r2 orphan fence to pause");
		// Verify r1Orphan is fenced and ALL its holds are released, while r1Call is still unsealed and holding its writer lock.
		assert.ok(r1Journal1.entries().some((e) => e.type === "fenced" && e.exec === r1Orphan && e.orphan === true));
		assert.equal(holdings(foldLedger(emptyLedger(), rOrch1.entries())).filter((h) => h.exec === r1Orphan).length, 0, "r1Orphan slot must already be released");
		assert.equal(r1Journal1.entries().some((e) => e.type === "sealed" && e.call === r1Call), false, "r1Call must not be sealed yet before settleCandidates drains");
		assert.equal(foldLedger(emptyLedger(), rOrch1.entries()).writers.get(r1Repo)?.call, r1Call);

		// Abort/shut down Startup #1 before settleCandidates can drain, then close all journals to simulate process restart.
		const shutdown1 = rExec1.shutdown();
		allowR2Fence();
		await finish1;
		await shutdown1;
		await r1Journal1.close();
		await r2Journal1.close();
		await rOrch1.close();

		// Startup #2: reopen fresh journals from disk; ZERO holds remain for r1Call, yet recovery must still settle it!
		const rOrch2 = await openJournal(orchLedger(restartHome));
		const r1Journal2 = await openJournal(journalPath(restartHome, r1Wid));
		const r2Journal2 = await openJournal(journalPath(restartHome, r2Wid));
		assert.equal(holdings(foldLedger(emptyLedger(), rOrch2.entries())).filter((h) => h.exec === r1Orphan).length, 0, "startup #2 sees zero holds for r1Call");
		assert.equal(r1Journal2.entries().some((e) => e.type === "sealed" && e.call === r1Call), false, "r1Call is still unsealed at startup #2 entry");
		assert.equal(foldLedger(emptyLedger(), rOrch2.entries()).writers.get(r1Repo)?.call, r1Call, "writer lock is still held at startup #2 entry");

		const rExec2 = createExecutor(
			{ home: restartHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: rOrch2 },
			{
				containment: {
					async scan() { return new Map(); },
					async fence() {},
				},
				sweepMs: 60_000,
			},
		);
		t.after(() => rExec2.shutdown());
		await rExec2.recover(r1Wid, r1Journal2, { batch: true });
		await rExec2.recover(r2Wid, r2Journal2, { batch: true });
		await rExec2.finishRecovery();

		assert.equal(
			r1Journal2.entries().find((e) => e.type === "sealed" && e.call === r1Call)?.result?.status,
			"stopped",
			"startup #2 must rebuild settlement candidates from durable stop-intent + orphan fenced records and seal stopped",
		);
		assert.ok(r1Journal2.entries().some((e) => e.type === "exec" && e.exec === `${r1Call}#1.2`));
		assert.ok(r1Journal2.entries().some((e) => e.type === "fenced" && e.exec === `${r1Call}#1.2`));
		assert.equal(foldLedger(emptyLedger(), rOrch2.entries()).writers.has(r1Repo), false, "startup #2 must release writer lock after sealing stopped");
		assert.equal(holdings(foldLedger(emptyLedger(), rOrch2.entries())).filter((h) => h.exec === r2Orphan).length, 0, "unrelated orphan r2Orphan must also be reconciled");

		await rExec2.shutdown();
		await r1Journal2.close();
		await r2Journal2.close();
		await rOrch2.close();
	}

	// Case G7 (P1 regression): restart ending at a `fence-failed` record WITHOUT a written attention item
	// (simulating a crash between `fence-failed` and the separate `attention` append during a re-fence).
	// Subcase A: ledger-only orphan `#1.1` previously fenced, then re-fence writes `fence-failed` and dies before attention.
	// Recovery MUST block on durable `fence-failed` (not trust old `fenced` or absent attention), keep call unsealed and
	// writer lock held until the sweep retries `#1.1` and commits a newer durable `fenced` record.
	{
		const ffHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-restart-fence-failed-no-attn-"));
		t.after(() => rm(ffHome, { recursive: true, force: true }));
		const ffRepo = join(ffHome, "repo");
		await mkdir(ffRepo, { recursive: true });
		const ffWid = "01MA6FFN000000000000000001";
		const ffCall = `${ffWid}@1/k@1`;
		const ffOrphan = `${ffCall}#1.1`;
		const ffExec2 = `${ffCall}#1.2`;

		const ffOrch1 = await openJournal(orchLedger(ffHome));
		await ffOrch1.append("created", { rid: "rffn1", wid: ffWid, origin: "main:s1" });
		await ffOrch1.append("writer-hold", { root: ffRepo, call: ffCall });
		const ffJournal1 = await openJournal(journalPath(ffHome, ffWid));
		await ffJournal1.append("wf-created", { rid: "rffn1", origin: "main:s1", cwd: ffRepo, revision: 1 });
		await ffJournal1.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpffn1" });
		await ffJournal1.append("fenced", { exec: ffOrphan, orphan: true });
		await ffJournal1.append("stop-intent", { call: ffCall });
		await ffJournal1.append("exec", { call: ffCall, exec: ffExec2 });
		await ffJournal1.append("fenced", { exec: ffExec2 });
		// Simulate crash right after `fence-failed` commits and BEFORE `attention` is written: journal ends at `fence-failed`.
		await ffJournal1.append("fence-failed", { exec: ffOrphan, error: "Fence timeout: re-fence crashed before attention" });
		const failSeq = ffJournal1.entries().at(-1).seq;
		assert.equal(ffJournal1.entries().at(-1).type, "fence-failed");
		assert.equal(ffJournal1.entries().some((e) => e.type === "attention" && e.item?.id === `fence:${ffOrphan}`), false);
		await ffJournal1.close();
		await ffOrch1.close();

		// Startup #2: fresh journals, ZERO holds, ZERO attention items, old `fenced` exists before `fence-failed`.
		const ffOrch2 = await openJournal(orchLedger(ffHome));
		const ffJournal2 = await openJournal(journalPath(ffHome, ffWid));
		let allowRetry1;
		const waitRetry1 = new Promise((r) => { allowRetry1 = r; });
		let allowRetry2;
		const waitRetry2 = new Promise((r) => { allowRetry2 = r; });
		let retryScans = 0;
		let retryAttempts = 0;
		let retryFail = true;
		const ffExec = createExecutor(
			{ home: ffHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: ffOrch2 },
			{
				containment: {
					async scan(targets) {
						if (!targets.has(ffOrphan)) return new Map();
						retryScans++;
						const idx = retryScans;
						if (idx === 1) await waitRetry1;
						else await waitRetry2;
						return new Map([[ffOrphan, [{ pid: 9111, ppid: 1, start: "639000000000000002" }]]]);
					},
					async fence(execId) {
						if (execId === ffOrphan) {
							retryAttempts++;
							if (retryFail) throw new Error("Fence timeout: still alive after restart");
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowRetry1?.();
			allowRetry2?.();
			await ffExec.shutdown();
		});
		await ffExec.recover(ffWid, ffJournal2, { batch: true });
		await ffExec.finishRecovery();

		// Immediately after recovery (before sweep retries #1.1): must NOT seal or release writer lock!
		assert.equal(ffJournal2.entries().some((e) => e.type === "sealed" && e.call === ffCall), false, "restart ending at fence-failed without attention must NOT seal stopped");
		assert.equal(foldLedger(emptyLedger(), ffOrch2.entries()).writers.get(ffRepo)?.call, ffCall, "writer lock must stay held on restart ending at fence-failed without attention");
		await ffExec.stop({ wid: ffWid, callId: ffCall });
		assert.equal(ffJournal2.entries().some((e) => e.type === "sealed" && e.call === ffCall), false, "explicit stop() must also respect durable fence-failed without attention");
		assert.equal(foldLedger(emptyLedger(), ffOrch2.entries()).writers.get(ffRepo)?.call, ffCall);

		// Sweep #1 after restart: retries #1.1 and fails again -> call stays unsealed and writer lock stays held.
		allowRetry1();
		await waitUntil(() => retryAttempts >= 1, 3000, 15, "restart sweep #1 to retry failed re-fence");
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(ffJournal2.entries().some((e) => e.type === "sealed" && e.call === ffCall), false);
		assert.equal(foldLedger(emptyLedger(), ffOrch2.entries()).writers.get(ffRepo)?.call, ffCall);

		// Sweep #2 after restart: #1.1 succeeds -> appends newer durable `fenced` record, seals `stopped`, releases writer lock.
		retryFail = false;
		allowRetry2();
		await waitUntil(
			() => ffJournal2.entries().some((e) => e.type === "sealed" && e.call === ffCall && e.result?.status === "stopped") &&
				!foldLedger(emptyLedger(), ffOrch2.entries()).writers.has(ffRepo),
			3000,
			15,
			"successful re-fence after restart to commit newer fenced record, seal stopped, and release writer lock",
		);
		assert.ok(
			ffJournal2.entries().some((e) => e.type === "fenced" && e.exec === ffOrphan && e.seq > failSeq),
			"must append a newer durable fenced record after fence-failed",
		);
		assert.equal(foldLedger(emptyLedger(), ffOrch2.entries()).writers.has(ffRepo), false);

		await ffExec.shutdown();
		await ffJournal2.close();
		await ffOrch2.close();
	}

	// Subcase B (P1 regression): journaled execution `#1.1` previously fenced, then re-fence writes `fence-failed`
	// and process dies before `attention`. Restart's `recover()` MUST retry `#1.1` (not skip via old `fenced`),
	// keep unsealed + writer held while failing, and settle once a sweep succeeds and writes a newer `fenced` record.
	{
		const ffjHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-restart-journaled-ff-"));
		t.after(() => rm(ffjHome, { recursive: true, force: true }));
		const ffjRepo = join(ffjHome, "repo");
		await mkdir(ffjRepo, { recursive: true });
		const ffjWid = "01MA6FFJ000000000000000001";
		const ffjCall = `${ffjWid}@1/k@1`;
		const ffjExecId = `${ffjCall}#1.1`;

		const ffjOrch1 = await openJournal(orchLedger(ffjHome));
		await ffjOrch1.append("created", { rid: "rffj1", wid: ffjWid, origin: "main:s1" });
		await ffjOrch1.append("writer-hold", { root: ffjRepo, call: ffjCall });
		const ffjJournal1 = await openJournal(journalPath(ffjHome, ffjWid));
		await ffjJournal1.append("wf-created", { rid: "rffj1", origin: "main:s1", cwd: ffjRepo, revision: 1 });
		await ffjJournal1.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpffj1" });
		await ffjJournal1.append("exec", { call: ffjCall, exec: ffjExecId });
		await ffjJournal1.append("fenced", { exec: ffjExecId });
		await ffjJournal1.append("stop-intent", { call: ffjCall });
		await ffjJournal1.append("fence-failed", { exec: ffjExecId, error: "Fence timeout: journaled re-fence crashed before attention" });
		const ffjFailSeq = ffjJournal1.entries().at(-1).seq;
		await ffjJournal1.close();
		await ffjOrch1.close();

		const ffjOrch2 = await openJournal(orchLedger(ffjHome));
		const ffjJournal2 = await openJournal(journalPath(ffjHome, ffjWid));
		let ffjFenceAttempts = 0;
		let ffjFail = true;
		let allowFfjSweep;
		const waitFfjSweep = new Promise((r) => { allowFfjSweep = r; });
		const ffjExec = createExecutor(
			{ home: ffjHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: ffjOrch2 },
			{
				containment: {
					async scan(targets) {
						if (!targets.has(ffjExecId)) return new Map();
						await waitFfjSweep;
						return new Map([[ffjExecId, [{ pid: 9112, ppid: 1, start: "639000000000000003" }]]]);
					},
					async fence(execId) {
						if (execId === ffjExecId) {
							ffjFenceAttempts++;
							if (ffjFail) throw new Error("Fence timeout: journaled exec still stuck");
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowFfjSweep?.();
			await ffjExec.shutdown();
		});
		await ffjExec.recover(ffjWid, ffjJournal2, { batch: true });
		await ffjExec.finishRecovery();

		assert.equal(ffjFenceAttempts, 1, "recover() must retry journaled exec with unresolved fence-failed instead of trusting old fenced");
		assert.equal(ffjJournal2.entries().some((e) => e.type === "sealed" && e.call === ffjCall), false);
		assert.equal(foldLedger(emptyLedger(), ffjOrch2.entries()).writers.get(ffjRepo)?.call, ffjCall);

		ffjFail = false;
		allowFfjSweep();
		await waitUntil(
			() => ffjJournal2.entries().some((e) => e.type === "sealed" && e.call === ffjCall && e.result?.status === "stopped") &&
				!foldLedger(emptyLedger(), ffjOrch2.entries()).writers.has(ffjRepo),
			3000,
			15,
			"journaled re-fence retry to commit newer fenced record, seal stopped, and release writer lock",
		);
		assert.ok(ffjJournal2.entries().some((e) => e.type === "fenced" && e.exec === ffjExecId && e.seq > ffjFailSeq));
		assert.equal(ffjJournal2.entries().filter((e) => e.type === "exec" && e.call === ffjCall).length, 1, "must seal existing journaled exec without allocating a spare epoch");

		await ffjExec.shutdown();
		await ffjJournal2.close();
		await ffjOrch2.close();
	}

	// Case G8 (P1 regression): restart gap for a JOURNALED execution when an ordinary sweep fences it, releases its
	// last slot hold, and dies before settlement. On restart there is a matching `exec` + `fenced`, zero remaining holds,
	// zero unresolved failures, and no live process: recovery MUST rebuild settlement candidates from durable `stop-intent`
	// for journaled executions as well as ledger-only orphans, seal `stopped`, and release the writer lock.
	{
		const jGapHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-restart-journaled-stop-"));
		t.after(() => rm(jGapHome, { recursive: true, force: true }));
		const jGapRepo = join(jGapHome, "repo");
		await mkdir(jGapRepo, { recursive: true });
		const jgWid = "01MA6JGP000000000000000001";
		const jgCall = `${jgWid}@1/k@1`;
		const jgExecId = `${jgCall}#1.1`;

		const jgOrch1 = await openJournal(orchLedger(jGapHome));
		await jgOrch1.append("created", { rid: "rjgp1", wid: jgWid, origin: "main:s1" });
		await jgOrch1.append("hold", { pool: "memory", slot: 0, exec: jgExecId });
		await jgOrch1.append("writer-hold", { root: jGapRepo, call: jgCall });
		const jgJournal1 = await openJournal(journalPath(jGapHome, jgWid));
		await jgJournal1.append("wf-created", { rid: "rjgp1", origin: "main:s1", cwd: jGapRepo, revision: 1 });
		await jgJournal1.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpjgp1" });
		await jgJournal1.append("exec", { call: jgCall, exec: jgExecId });
		await jgJournal1.append("stop-intent", { call: jgCall });

		// Startup #1: recover() fails first fence on jgExecId; ordinary sweep fences jgExecId and releases its last slot hold,
		// then dies right before sealing `stopped`.
		let jgRecoverFailed = false;
		let allowJgSweep;
		const waitJgSweep = new Promise((r) => { allowJgSweep = r; });
		let sealEntered = false;
		let allowSealCheck;
		const waitSealCheck = new Promise((r) => { allowSealCheck = r; });
		const origJgAppend = jgJournal1.append.bind(jgJournal1);
		jgJournal1.append = async (type, payload) => {
			if (type === "sealed" && payload?.call === jgCall) {
				sealEntered = true;
				await waitSealCheck;
				throw Object.assign(new Error("simulated crash before journaled seal"), { name: "ExecutorShutdown" });
			}
			return origJgAppend(type, payload);
		};
		const jgExec1 = createExecutor(
			{ home: jGapHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: jgOrch1 },
			{
				containment: {
					async scan(targets) {
						if (!targets.has(jgExecId)) return new Map();
						await waitJgSweep;
						return new Map();
					},
					async fence(execId) {
						if (execId === jgExecId && !jgRecoverFailed) {
							jgRecoverFailed = true;
							throw new Error("Fence timeout: initial recovery fence");
						}
					},
				},
				sweepMs: 25,
			},
		);
		t.after(async () => {
			allowJgSweep?.();
			allowSealCheck?.();
			await jgExec1.shutdown();
		});
		await jgExec1.recover(jgWid, jgJournal1, { batch: true });
		await jgExec1.finishRecovery();

		allowJgSweep();
		await waitUntil(() => sealEntered, 5000, 15, "journaled seal to pause");
		// Shut down Startup #1 right after the ordinary sweep fenced jgExecId and released its last hold, before sealing.
		const jgShut1 = jgExec1.shutdown();
		allowSealCheck();
		await jgShut1;
		await jgJournal1.close();
		await jgOrch1.close();

		// Startup #2: fresh journals from disk -> journaled `exec` + `fenced` (no `orphan: true`), ZERO holds, ZERO unresolved failures,
		// ZERO live processes, unsealed call, writer lock still held.
		const jgOrch2 = await openJournal(orchLedger(jGapHome));
		const jgJournal2 = await openJournal(journalPath(jGapHome, jgWid));
		assert.ok(jgJournal2.entries().some((e) => e.type === "exec" && e.exec === jgExecId));
		assert.ok(jgJournal2.entries().some((e) => e.type === "fenced" && e.exec === jgExecId && !e.orphan));
		assert.equal(holdings(foldLedger(emptyLedger(), jgOrch2.entries())).filter((h) => h.exec === jgExecId).length, 0, "zero holds remain at startup #2");
		assert.equal(jgJournal2.entries().some((e) => e.type === "sealed" && e.call === jgCall), false, "call is unsealed at startup #2");
		assert.equal(foldLedger(emptyLedger(), jgOrch2.entries()).writers.get(jGapRepo)?.call, jgCall, "writer lock is still held at startup #2");

		const jgExec2 = createExecutor(
			{ home: jGapHome, config: { providers: { codex: { slots: 2 } }, writerLock: "queue" }, orch: jgOrch2 },
			{
				containment: {
					async scan() { return new Map(); },
					async fence() {},
				},
				sweepMs: 60_000,
			},
		);
		t.after(() => jgExec2.shutdown());
		await jgExec2.recover(jgWid, jgJournal2, { batch: true });
		await jgExec2.finishRecovery();

		assert.equal(
			jgJournal2.entries().find((e) => e.type === "sealed" && e.call === jgCall)?.result?.status,
			"stopped",
			"startup #2 must rebuild settlement candidates from durable stop-intent for journaled executions and seal stopped",
		);
		assert.equal(jgJournal2.entries().filter((e) => e.type === "exec" && e.call === jgCall).length, 1, "must seal existing journaled exec #1.1 without allocating a spare epoch");
		assert.equal(foldLedger(emptyLedger(), jgOrch2.entries()).writers.has(jGapRepo), false, "startup #2 must release writer lock after sealing stopped");

		await jgExec2.shutdown();
		await jgJournal2.close();
		await jgOrch2.close();
	}

	await wfJournal.close();
	await orch.close();
});

// Use real journals and executor hooks; the containment fixtures never start an orchestrator or processes.
async function withFenceFixture(t, scenario) {
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
	const { journalPath, orchLedger } = await importPatched("dist/paths.js");
	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-fence-replay-"));
	const wid = "01MA6FNC000000000000000001", call = `${wid}@1/k@1`;
	let executor, orch, journal;
	t.after(async () => {
		await executor?.shutdown();
		await journal?.close();
		await orch?.close();
		await rm(home, { recursive: true, force: true });
	});
	orch = await openJournal(orchLedger(home));
	journal = await openJournal(journalPath(home, wid));
	await orch.append("created", { rid: "rfence", wid, origin: "main:s1" });
	await journal.append("wf-created", { rid: "rfence", origin: "main:s1", cwd: home, revision: 1 });
	await journal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t", writer: true }, fingerprint: "fpfence" });
	const create = (containment) => {
		executor = createExecutor({ home, config: { writerLock: "queue" }, orch }, { containment, sweepMs: 25 });
		return executor;
	};
	await scenario({ home, wid, call, orch, journal, create });
}

test("Round 12 P0: quarantine writer stays held until the last observed-live historical fence succeeds", async (t) => {
	await withFenceFixture(t, async ({ home, wid, call, orch, journal, create }) => {
		const first = `${call}#1.1`, second = `${call}#1.2`;
		const row = { pid: 9191, ppid: 1, start: "639000000000000000" };
		await orch.append("writer-hold", { root: home, call });
		await orch.append("hold", { pool: "memory", slot: 0, exec: first });
		await journal.append("quarantine-exec", { call, exec: first });
		await journal.append("quarantine-exec", { call, exec: second });
		await journal.append("fenced", { exec: second });
		let allowScan, allowSecondFence;
		const scanGate = new Promise((r) => { allowScan = r; });
		const secondGate = new Promise((r) => { allowSecondFence = r; });
		let sweeping = false, secondPaused = false;
		const executor = create({
			async scan(targets) {
				if (!targets.has(first) || !targets.has(second)) return new Map();
				await scanGate;
				if (sweeping) return new Map();
				sweeping = true;
				return new Map([[first, [row]], [second, [{ ...row, pid: row.pid + 1 }]]]);
			},
			async fence(exec) {
				if (!sweeping && exec === first) throw new Error("Fence timeout: quarantined execution still alive");
				if (sweeping && exec === second) {
					secondPaused = true;
					await secondGate;
				}
			},
		});
		try {
			await executor.recover(wid, journal, { batch: true });
			await executor.finishRecovery();
			allowScan();
			await waitUntil(() => secondPaused, 5000, 15, "the quarantine sweep's second fence to pause");
			assert.ok(journal.entries().some((e) => e.type === "fenced" && e.exec === first));
			assert.ok(orch.entries().some((e) => e.type === "release" && e.exec === first));
			assert.equal(orch.entries().some((e) => e.type === "writer-release" && e.call === call), false, "writer released before the scan's second live execution was fenced");
			allowSecondFence();
			await waitUntil(() => orch.entries().some((e) => e.type === "writer-release" && e.call === call), 5000, 15, "writer release on wasFenced completion");
		} finally {
			allowScan();
			allowSecondFence();
		}
	});
});

test("Round 12 P0: restart revalidates every historical fence before stopped-call settlement", async (t) => {
	await withFenceFixture(t, async ({ home, wid, call, orch, journal, create }) => {
		const older = `${call}#1.1`, current = `${call}#1.2`;
		const identity = { pid: 9192, ppid: 0, start: "639000000000000001" };
		await orch.append("writer-hold", { root: home, call });
		await orch.append("hold", { pool: "memory", slot: 0, exec: current });
		await journal.append("fenced", { exec: older, orphan: true });
		await journal.append("exec", { exec: current, call });
		await journal.append("tracked", { exec: current, pid: identity.pid, start: identity.start });
		await journal.append("fenced", { exec: current });
		await journal.append("stop-intent", { call });
		await journal.append("fence-failed", { exec: older, error: "Fence timeout: older attempt alive" });
		// The prior sweep fenced #1.1, but crashed during #1.2's check (or after a non-timeout failure) without recording it.
		await journal.append("fenced", { exec: older, orphan: true });
		let allowRetry;
		const retryGate = new Promise((r) => { allowRetry = r; });
		const attempts = [];
		let retry = false, live = true;
		const executor = create({
			async scan(targets) {
				if (!targets.has(current)) return new Map();
				await retryGate;
				// The ordinary observer can share an older empty scan. Only the fresh fence sees the process.
				return new Map();
			},
			async fence(exec, known) {
				attempts.push({ exec, known });
				if (exec !== current) return;
				if (!retry) throw new Error("observer failed before proving retirement");
				if (known.some((p) => p.pid === identity.pid)) live = false;
			},
		});
		try {
			await executor.recover(wid, journal, { batch: true });
			await executor.finishRecovery();
			assert.equal(journal.entries().some((e) => e.type === "sealed"), false, "restart sealed while #1.2 was still alive");
			assert.equal(orch.entries().some((e) => e.type === "writer-release"), false, "restart released writer before #1.2 retired");
			assert.equal(orch.entries().some((e) => e.type === "release" && e.exec === current), false, "restart freed the surviving slot before revalidation");
			assert.deepEqual(attempts, [{ exec: older, known: [] }, { exec: current, known: [identity] }]);
			assert.equal(journal.entries().some((e) => e.type === "fence-failed" && e.exec === current), false, "exercise a failure with no durable record");
			retry = true;
			allowRetry();
			await waitUntil(() => orch.entries().some((e) => e.type === "writer-release"), 5000, 15, "stopped call's writer release after restart re-fence");
			assert.equal(live, false, "the sweep must re-check the tracked identity, not just the old tag");
			assert.ok(orch.entries().some((e) => e.type === "release" && e.exec === current), "the successful re-fence frees the surviving slot");
			assert.equal(journal.entries().find((e) => e.type === "sealed")?.result.status, "stopped");
		} finally {
			allowRetry();
		}
	});
});

test("Round 12 P1: fence replay ignores legacy attention resolution and repairs stale open attention", async (t) => {
	await withFenceFixture(t, async ({ wid, call, journal, create }) => {
		const legacy = `${call}#1.1`, stale = `${call}#1.2`;
		for (const exec of [legacy, stale]) {
			await journal.append("fenced", { exec, orphan: true });
			await journal.append("fence-failed", { exec, error: "Fence timeout: prior re-fence" });
			await journal.append("attention", { item: { id: `fence:${exec}`, rev: 1, kind: "unknown", text: "fixture", wid, call } });
		}
		// Older code appended only an attention receipt. New code can crash between committing fenced and resolving attention.
		await journal.append("attention-resolved", { id: `fence:${legacy}`, rev: 1, resolution: "fenced" });
		await journal.append("fenced", { exec: stale });
		const attempts = [];
		let observerAvailable = false;
		const executor = create({
			async scan() {
				if (!observerAvailable) throw new Error("observer unavailable during alert repair");
				return new Map();
			},
			async fence(exec) { attempts.push(exec); },
		});
		await executor.recover(wid, journal, { batch: true });
		await executor.finishRecovery();
		await executor.stop({ wid, callId: call });
		await waitUntil(
			() => journal.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${stale}` && e.rev === 1),
			5000,
			15,
			"stale fence attention repair while observer is unavailable",
		);
		observerAvailable = true;
		await waitUntil(() => journal.entries().some((e) => e.type === "sealed" && e.result.status === "stopped"), 5000, 15, "legacy failed fence settlement");
		const entries = journal.entries();
		assert.ok(entries.findLast((e) => e.type === "fenced" && e.exec === legacy).seq > entries.find((e) => e.type === "fence-failed" && e.exec === legacy).seq);
		assert.ok(attempts.includes(legacy), "legacy attention resolution must not replace a successful fence");
		assert.equal(entries.filter((e) => e.type === "fenced" && e.exec === stale).length, 2, "attention repair must not record another fence");
		assert.ok(!attempts.includes(stale), "repairing an already retired execution's attention needs no extra fence");
	});
});

test("Round 13 P0: a fresh sweep fence and its retry keep the detached child's identity", async (t) => {
	await withFenceFixture(t, async ({ home, wid, call, orch, journal, create }) => {
		const { Containment } = await importPatched("dist/platform/containment.js");
		const { attachScannedCommand } = await importPatched("dist/platform/windows.js");
		const older = `${call}#1.1`, waiting = `${call}#1.2`;
		const parent = { pid: 9194, ppid: 1, start: "639000000000000001", tag: older };
		const child = attachScannedCommand({ pid: 9195, ppid: parent.pid, start: "639000000000000002" }, "fixture-child");
		await orch.append("writer-hold", { root: home, call });
		await orch.append("hold", { pool: "memory", slot: 0, exec: waiting });
		await journal.append("quarantine-exec", { call, exec: older });
		await journal.append("fenced", { exec: older });
		await journal.append("quarantine-exec", { call, exec: waiting });
		let allowRetry;
		const retryGate = new Promise((resolve) => { allowRetry = resolve; });
		const kills = [];
		let sweeping = false, observed = false, childAlive = true;
		const containment = new Containment({
			async list(_execs, options) {
				if (options?.fresh) return childAlive ? [child] : [];
				if (!observed) {
					observed = true;
					return [parent, child];
				}
				await retryGate;
				return []; // A retry cannot rediscover the lineage from this observer snapshot.
			},
		}, {
			platform: "win32", fenceTimeoutMs: 1500,
			async killWindows(batch) {
				kills.push(batch);
				if (kills.length === 1) throw new Error("fixture: first kill failed before retirement");
				childAlive = false;
			},
		});
		const executor = create({
			async scan(...args) { return sweeping ? containment.scan(...args) : new Map(); },
			async fence(exec, ...args) {
				if (!sweeping && exec === waiting) throw new Error("Fence timeout: hold the writer until the sweep");
				if (sweeping && exec === older) await containment.fence(exec, ...args);
			},
		});
		const writerReleased = () => orch.entries().some((e) => e.type === "writer-release" && e.call === call);
		const target = [{ pid: child.pid, start: child.start }];
		try {
			await executor.recover(wid, journal, { batch: true });
			await executor.finishRecovery();
			sweeping = true;
			await waitUntil(() => kills.length || writerReleased(), 5000, 15, "the first re-fence or premature writer release");
			assert.deepEqual(kills, [target], "fresh fence lost the untagged child when the tagged parent exited");
			assert.equal(writerReleased(), false, "writer can still be used by the detached child");
			const historical = journal.entries().find((e) => e.type === "fenced" && e.exec === older);
			assert.ok(journal.entries().some((e) => e.type === "tracked" && e.exec === older && e.pid === child.pid && e.start === child.start && e.seq > historical.seq), "child identity must survive restart");
			allowRetry();
			await waitUntil(writerReleased, 5000, 15, "writer release after the child is fenced");
			assert.deepEqual(kills, [target, target], "retry must retain the child even after an empty observation");
			assert.equal(childAlive, false);
		} finally {
			allowRetry();
		}
	});
});

test("Round 13 P1: a rejected attention repair does not skip a healthy journal's failed fence", async (t) => {
	await withFenceFixture(t, async ({ home, wid, call, journal }) => {
		const { openJournal } = await importPatched("dist/kernel/journal.js");
		const { sweepExecutions } = await importPatched("dist/orchestrator/executor/sweep.js");
		const healthy = await openJournal(join(home, "healthy.jsonl"));
		try {
			const stale = `${call}#1.1`, failed = "healthy@1/k@1#1.1";
			await journal.append("fenced", { exec: stale });
			await journal.append("attention", { item: { id: `fence:${stale}`, rev: 1, kind: "unknown", text: "fixture", wid, call } });
			await healthy.append("exec", { exec: failed, call: "healthy@1/k@1" });
			await healthy.append("fence-failed", { exec: failed, error: "Fence timeout: fixture" });
			const append = journal.append.bind(journal);
			let repairAttempts = 0;
			journal.append = async (type, fields) => {
				if (type === "attention-resolved") {
					repairAttempts++;
					throw new Error("fixture: journal refuses attention resolution");
				}
				return append(type, fields);
			};
			const fences = [];
			const containment = { async scan() { return new Map(); }, async fence(exec) { fences.push(exec); } };
			const hooks = { fenced: (j, exec) => j.append("fenced", { exec }) };
			await sweepExecutions([journal, healthy], containment, hooks);
			assert.equal(repairAttempts, 1);
			assert.deepEqual(fences, [failed]);
			assert.equal(healthy.entries().at(-1).type, "fenced");
			assert.equal(journal.entries().at(-1).type, "attention");
		} finally {
			await healthy.close();
		}
	});
});

test("Round 13 P1: startup quarantines a corrupt lazy writer journal and recovers its healthy sibling", async (t) => {
	const { journalExpectation, openJournal } = await importPatched("dist/kernel/journal.js");
	const { readCache, writeCache } = await importPatched("dist/kernel/cache.js");
	const { EventPump } = await importPatched("dist/events/pump.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
	const { settledPath, writeSettled } = await importPatched("dist/orchestrator/settled.js");
	const { journalPath, orchLedger, workflowDir } = await importPatched("dist/paths.js");
	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-startup-lazy-"));
	const orch = await openJournal(orchLedger(home));
	const ledgers = { home, config: { writerLock: "queue" }, orch };
	const bad = "01MA6LAZ000000000000000001", good = "01MA6LAZ000000000000000002";
	const badCall = `${bad}@1/k@1`, goodCall = `${good}@1/k@1`;
	const badExec = `${badCall}#1.1`, goodExec = `${goodCall}#1.1`;
	let engine;
	t.after(async () => {
		await engine?.close();
		await orch.close();
		await rm(home, { recursive: true, force: true });
	});
	for (const wid of [bad, good]) {
		await orch.append("create-intent", { rid: `r-${wid}`, wid, origin: "main:s1", cwd: home, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
	}
	await orch.append("writer-hold", { root: home, call: badCall });
	await orch.append("hold", { pool: "memory", slot: 0, exec: badExec });
	await orch.append("hold", { pool: "memory", slot: 1, exec: goodExec });
	const store = new Store(ledgers);
	const pump = new EventPump({ home, orch, store });
	let marks;
	try {
		await store.recover();
		const bw = store.workflows.get(bad), gw = store.workflows.get(good);
		await bw.journal.append("quarantine-exec", { call: badCall, exec: badExec });
		await bw.journal.append("workflow-done", { status: "failed", quarantined: true, error: "already quarantined" });
		await bw.journal.append("fenced", { exec: badExec });
		await bw.journal.append("attention", { item: { id: `finished:${bad}`, rev: 1, kind: "finished", wid: bad, text: "done" } });
		await gw.journal.append("quarantine-exec", { call: goodCall, exec: goodExec });
		const done = await gw.journal.append("workflow-done", { status: "failed", quarantined: true, error: "fixture" });
		await gw.journal.append("fenced", { exec: goodExec });
		await gw.journal.append("fence-failed", { exec: goodExec, error: "Fence timeout: fixture" });
		await gw.journal.append("attention", { item: { id: `fence:${goodExec}`, rev: 1, kind: "unknown", wid: good, call: goodCall, text: "fixture" } });
		await gw.journal.append("attention-resolved", { id: `fence:${goodExec}`, rev: 1, resolution: "fenced" });
		await gw.journal.append("attention", { item: { id: `finished:${good}`, rev: 1, kind: "finished", wid: good, text: "done" } });
		assert.equal(writeSettled(home, bw, () => assert.fail("quarantine claims are not counted as recovered calls")), true);
		// Version 2 treated an attention resolution as sufficient to cache an otherwise failed fence.
		const priorFacts = readCache(settledPath(home, bad));
		assert.ok(priorFacts);
		const goodCache = settledPath(home, good);
		writeCache(goodCache, { ...priorFacts, v: 2, wid: good, done, journal: journalExpectation(gw.journal), sweep: [goodExec] }, journalPath(home, good));
		assert.equal(readCache(goodCache)?.v, 2);
		await pump.open();
		await pump.flush();
		marks = bw.journal.count();
		assert.equal(pump.marks.get(bad), marks);
	} finally {
		await pump.close();
		await store.close();
	}
	const path = journalPath(home, bad);
	const corrupted = await readFile(path);
	corrupted[0] ^= 1; // Change the interior CRC without changing the inode, size or tail fingerprint.
	await writeFile(path, corrupted);

	const attempts = [];
	const executor = createExecutor(ledgers, { containment: { async scan() { return new Map(); }, async fence(exec) { attempts.push(exec); } } });
	engine = new Engine(ledgers, executor, { evaluator: { async start() {}, send() {}, async close() {} } });
	const recover = executor.recover.bind(executor);
	let badRecovers = 0;
	executor.recover = (wid, j, opts) => {
		if (wid === bad) {
			badRecovers++;
			assert.equal(j.loaded, false, "corruption must surface in executor recovery, not earlier in Store or EventPump");
			assert.equal(engine.events.marks.get(bad), marks, "event pump left the fully watermarked journal lazy");
		} else if (wid === good) {
			assert.equal(j.loaded, true, "the obsolete version 2 cache must not keep the failed fence lazy");
		}
		return recover(wid, j, opts);
	};
	assert.equal((await engine.recover()).workflows, 2);
	assert.equal(badRecovers, 1, "replacement is recovered only by the quarantine callback");
	assert.deepEqual(attempts, [badExec, goodExec], "quarantine and healthy recovery must both freshly fence their claims");
	assert.ok(engine.store.quarantined.has(bad));
	assert.ok(!engine.store.quarantined.has(good));
	assert.ok(orch.entries().some((e) => e.type === "release" && e.exec === goodExec));
	assert.ok(orch.entries().some((e) => e.type === "writer-release" && e.call === badCall));
	const asides = readdirSync(workflowDir(home, bad)).filter((name) => name.startsWith("journal.jsonl.corrupt-"));
	assert.equal(asides.length, 1);
	assert.deepEqual(await readFile(join(workflowDir(home, bad), asides[0])), corrupted);
});

test("Round 13: sweep indexing ignores malformed attention and continues indexing fence outcomes", async (t) => {
	await withFenceFixture(t, async ({ call, journal }) => {
		const { indexSweep } = await importPatched("dist/orchestrator/executor/sweep.js");
		const exec = `${call}#1.1`;
		await journal.append("attention", {});
		await journal.append("fenced", { exec });
		assert.ok(indexSweep(journal).fenced.has(exec));
	});
});

for (const outcome of ["success", "timeout"]) {
	test(`Round 14 P2-1: a rejected fence ${outcome} hook does not skip the next journal`, async (t) => {
		await withFenceFixture(t, async ({ home, call, journal }) => {
			const { openJournal } = await importPatched("dist/kernel/journal.js");
			const { recordFenceFailure, sweepExecutions } = await importPatched("dist/orchestrator/executor/sweep.js");
			const healthy = await openJournal(join(home, "healthy.jsonl"));
			try {
				const badExec = `${call}#1.1`, goodCall = "healthy@1/k@1", goodExec = `${goodCall}#1.1`;
				await journal.append("quarantine-exec", { call, exec: badExec });
				await healthy.append("quarantine-exec", { call: goodCall, exec: goodExec });
				const rejects = [];
				journal.append = async (type) => {
					rejects.push(type);
					throw new Error("fixture: journal rejects fence outcome");
				};
				const attempts = [];
				const containment = {
					async scan() { return new Map(); },
					async fence(exec) {
						attempts.push(exec);
						if (exec === badExec && outcome === "timeout") throw new Error("Fence timeout: fixture");
					},
				};
				const log = t.mock.method(console, "error", () => {});
				await sweepExecutions([journal, healthy], containment, {
					fenced: (j, exec) => j.append("fenced", { exec }),
					failed: recordFenceFailure,
				});
				assert.deepEqual(rejects, [outcome === "timeout" ? "fence-failed" : "fenced"]);
				assert.deepEqual(attempts, [badExec, goodExec]);
				assert.equal(healthy.entries().at(-1).type, "fenced");
				assert.equal(journal.entries().at(-1).type, "quarantine-exec");
				assert.equal(log.mock.callCount(), 1);
				assert.ok(log.mock.calls[0].arguments[0].includes(badExec));
				assert.match(log.mock.calls[0].arguments[0], /fixture: journal rejects fence outcome/);
			} finally {
				await healthy.close();
			}
		});
	});
}

test("Round 14 P2-2: a failed identity append does not prevent fencing or unblock holds", async (t) => {
	await withFenceFixture(t, async ({ home, wid, call, orch, journal, create }) => {
		const exec = `${call}#1.1`;
		const identity = { pid: 9196, ppid: 1, start: "639000000000000003" };
		await orch.append("writer-hold", { root: home, call });
		await orch.append("hold", { pool: "memory", slot: 0, exec });
		await journal.append("quarantine-exec", { call, exec });
		const append = journal.append.bind(journal);
		let allowTrack = false, rejected = 0;
		journal.append = async (type, fields) => {
			if (type === "tracked" && !allowTrack) {
				rejected++;
				throw new Error("fixture: journal rejects sweep identity");
			}
			return append(type, fields);
		};
		let beginSweep, retrySweep;
		const start = new Promise((resolve) => { beginSweep = resolve; });
		const retry = new Promise((resolve) => { retrySweep = resolve; });
		let scans = 0, live = true;
		const attempts = [];
		const executor = create({
			async scan(targets) {
				if (!targets.has(exec)) return new Map();
				await start;
				if (++scans === 1) return new Map([[exec, [identity]]]);
				await retry;
				return new Map();
			},
			async fence(_exec, known) {
				if (!scans) throw new Error("Fence timeout: hold until the sweep");
				attempts.push(known);
				if (known.some((p) => p.pid === identity.pid && p.start === identity.start)) live = false;
			},
		});
		const released = (type) => orch.entries().some((e) => e.type === type && (e.exec === exec || e.call === call));
		try {
			await executor.recover(wid, journal, { batch: true });
			await executor.finishRecovery();
			beginSweep();
			await waitUntil(() => scans >= 2, 5000, 15, "the sweep retry after identity persistence fails");
			assert.equal(rejected, 1);
			assert.deepEqual(attempts, [[identity]], "the first sweep must fence with the uncommitted identity");
			assert.equal(live, false);
			assert.ok(!journal.entries().some((e) => e.type === "tracked" || e.type === "fenced"));
			assert.equal(released("release"), false, "slot retained despite the successful kill");
			assert.equal(released("writer-release"), false, "writer retained despite the successful kill");
			allowTrack = true;
			retrySweep();
			await waitUntil(() => released("writer-release"), 5000, 15, "writer release after the identity commits");
			assert.deepEqual(attempts, [[identity], [identity]], "retry retains the identity even after an empty observation");
			const tracked = journal.entries().find((e) => e.type === "tracked" && e.exec === exec && e.pid === identity.pid && e.start === identity.start);
			const fenced = journal.entries().find((e) => e.type === "fenced" && e.exec === exec);
			assert.ok(tracked && fenced && tracked.seq < fenced.seq, "identity must commit before confirming the fence");
			assert.equal(released("release"), true);
		} finally {
			beginSweep();
			retrySweep();
		}
	});
});

for (const replay of ["outbox", "revise-intent"]) {
	test(`Round 14 P2-3: startup quarantines lazy journal corruption in ${replay} replay`, async (t) => {
		const { openJournal } = await importPatched("dist/kernel/journal.js");
		const { Outbox } = await importPatched("dist/kernel/mailbox.js");
		const { EventPump } = await importPatched("dist/events/pump.js");
		const { Store } = await importPatched("dist/orchestrator/store.js");
		const { Engine } = await importPatched("dist/orchestrator/engine.js");
		const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
		const { completeCalls, RECOVERY_VERSION } = await importPatched("dist/orchestrator/executor/recovered.js");
		const { writeSettled } = await importPatched("dist/orchestrator/settled.js");
		const { callInbox, journalPath, orchLedger, outboxRoot, workflowDir } = await importPatched("dist/paths.js");
		const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-lazy-replay-"));
		const orch = await openJournal(orchLedger(home));
		const ledgers = { home, config: {}, orch };
		const bad = "01MA6LAZ000000000000000011", good = "01MA6LAZ000000000000000012";
		const call = (wid) => `${wid}@1/k@1`;
		const inbox = (id) => callInbox(home, id.split("@")[0], "k", 1);
		const pins = { source: "export default () => 1;", args: null, agents: [], inputs: {} };
		let engine;
		t.after(async () => {
			await engine?.close();
			await orch.close();
			await rm(home, { recursive: true, force: true });
		});
		for (const wid of [bad, good]) {
			await orch.append("create-intent", { rid: `r-${wid}`, wid, origin: "main:s1", cwd: home, pins });
		}
		if (replay === "revise-intent") {
			await orch.append("revise-intent", { rid: "pending-revise", wid: bad, revision: 2, pins });
		}
		const store = new Store(ledgers);
		const pump = new EventPump({ home, orch, store });
		let mark;
		try {
			await store.recover();
			for (const wid of [bad, good]) {
				const wf = store.workflows.get(wid), id = call(wid), exec = `${id}#1.1`;
				await wf.journal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fixture" });
				await wf.journal.append("exec", { call: id, exec });
				await wf.journal.append("fenced", { exec });
				await wf.journal.append("sealed", { call: id, result: { status: "stopped" } });
				await wf.journal.append("recovered", { call: id, v: RECOVERY_VERSION });
				await wf.journal.append("workflow-done", { status: "ok", result: 1 });
				await wf.journal.append("attention", { item: { id: `finished:${wid}`, rev: 1, kind: "finished", text: "done", wid } });
				assert.equal(writeSettled(home, wf, (c) => completeCalls(wf.journal, wid).has(c)), true);
			}
			await pump.open();
			await pump.flush();
			mark = store.workflows.get(bad).journal.count();
			assert.equal(pump.marks.get(bad), mark);
		} finally {
			await pump.close();
			await store.close();
		}
		const sender = await Outbox.open(outboxRoot(home), "orch", inbox);
		try {
			// A crash can leave a pending envelope for an already recovered and sealed call.
			if (replay === "outbox") await sender.send(call(bad), "task", { message: "bad" });
			await sender.send(call(good), "task", { message: "good" });
		} finally {
			await sender.close();
		}
		const path = journalPath(home, bad), corrupted = await readFile(path);
		corrupted[0] ^= 1; // Keep the valid settled-cache identity and event watermark while corrupting an interior frame.
		await writeFile(path, corrupted);

		const executor = createExecutor(ledgers, { containment: { async scan() { return new Map(); }, async fence() {} } });
		engine = new Engine(ledgers, executor, { evaluator: { async start() {}, send() {}, async close() {} } });
		const assertLazy = () => {
			assert.equal(engine.store.workflows.get(bad).journal.loaded, false, "the corrupt journal must reach the intended site without decoding");
			assert.equal(engine.events.marks.get(bad), mark);
		};
		if (replay === "outbox") {
			const finish = executor.finishRecovery.bind(executor);
			executor.finishRecovery = (...args) => { assertLazy(); return finish(...args); };
		} else {
			const retire = executor.retire.bind(executor);
			executor.retire = (revision) => { assert.equal(revision, `${bad}@1`); assertLazy(); return retire(revision); };
		}
		assert.equal((await engine.recover()).workflows, 2);
		assert.deepEqual([...engine.store.quarantined], [bad]);
		const replacement = engine.store.workflows.get(bad);
		assert.equal(replacement.revision, replay === "revise-intent" ? 2 : 1);
		assert.equal(engine.terminal(replacement).quarantined, true);
		const dir = workflowDir(home, bad);
		const asides = readdirSync(dir).filter((name) => name.startsWith("journal.jsonl.corrupt-"));
		assert.equal(asides.length, 1);
		assert.deepEqual(await readFile(join(dir, asides[0])), corrupted);
		await engine.close();
		engine = undefined;
		const remaining = await Outbox.open(outboxRoot(home), "orch", inbox);
		try {
			assert.deepEqual([...remaining.pendingDestinations()], replay === "outbox" ? [call(bad)] : [], "the healthy seal clears its envelope; quarantine cannot infer the corrupt seal");
		} finally {
			await remaining.close();
		}
	});
}

test("Round 15: a committed gate outcome repairs rejected attention without another fence", async (t) => {
	await withFenceFixture(t, async ({ wid, call, journal, create }) => {
		const { recordFenceFailure } = await importPatched("dist/orchestrator/executor/sweep.js");
		const id = `gate:${call}#1`, alert = `fence:${id}`;
		await journal.append("gate-intent", { id, call, exec: `${call}#1.1` });
		await recordFenceFailure(journal, id, call, new Error("Fence timeout: prior gate attempt"));
		const append = journal.append.bind(journal);
		let resolutionAttempts = 0, outcomeAtRejection;
		journal.append = async (type, fields) => {
			if (type === "attention-resolved" && fields.id === alert && ++resolutionAttempts === 1) {
				outcomeAtRejection = journal.entries().find((e) => e.type === "gate" && e.id === id);
				throw new Error("fixture: reject gate attention resolution once");
			}
			return append(type, fields);
		};
		const fences = [];
		const executor = create({
			async scan() { return new Map(); },
			async fence(exec) {
				fences.push(exec);
				// The first sweep failure sets the in-memory blocker as well as the seeded durable failure.
				if (fences.length === 1) throw new Error("Fence timeout: gate still alive");
			},
		});
		await executor.recoverQuarantined(wid, journal);
		await waitUntil(() => resolutionAttempts > 0, 5000, 15, "first gate attention resolution attempt");
		assert.equal(outcomeAtRejection?.unknown, true, "gate outcome must already be durable at rejection");
		const resolutions = () => journal.entries().filter((e) => e.type === "attention-resolved" && e.id === alert);
		await waitUntil(() => resolutions().length, 5000, 15, "gate attention repair after the rejected append");
		assert.deepEqual(fences, [id, id], "repair must not re-fence a committed gate");
		assert.equal(resolutionAttempts, 2);
		assert.deepEqual(resolutions().map(({ rev, resolution }) => ({ rev, resolution })), [{ rev: 1, resolution: "fenced" }]);
	});
});

test("Round 15: a swept execution releases holds and repairs rejected attention without another fence", async (t) => {
	await withFenceFixture(t, async ({ home, wid, call, orch, journal, create }) => {
		const exec = `${call}#1.1`, alert = `fence:${exec}`;
		const identity = { pid: 9197, ppid: 1, start: "639000000000000004" };
		await orch.append("hold", { pool: "memory", slot: 0, exec });
		await orch.append("writer-hold", { root: home, call });
		await journal.append("quarantine-exec", { call, exec });
		const released = (type) => orch.entries().some((e) => e.type === type && (e.exec === exec || e.call === call));
		const append = journal.append.bind(journal);
		let resolutionAttempts = 0, fenceAtRejection, holdsReleasedAtRepair;
		journal.append = async (type, fields) => {
			if (type === "attention-resolved" && fields.id === alert) {
				if (++resolutionAttempts === 1) {
					fenceAtRejection = journal.entries().find((e) => e.type === "fenced" && e.exec === exec);
					throw new Error("fixture: reject execution attention resolution once");
				}
				holdsReleasedAtRepair = released("release") && released("writer-release");
			}
			return append(type, fields);
		};
		let beginSweep;
		const start = new Promise((resolve) => { beginSweep = resolve; });
		let scans = 0;
		const fences = [];
		const executor = create({
			async scan() {
				await start;
				return ++scans === 1 ? new Map([[exec, [identity]]]) : new Map();
			},
			async fence(id, known) {
				fences.push({ id, known: [...known] });
				if (!scans) throw new Error("Fence timeout: execution still alive");
			},
		});
		try {
			await executor.recover(wid, journal, { batch: true });
			await executor.finishRecovery();
			beginSweep();
			const resolution = () => journal.entries().find((e) => e.type === "attention-resolved" && e.id === alert);
			await waitUntil(() => resolution() && released("writer-release"), 5000, 15, "execution attention repair and writer release");
			assert.ok(fenceAtRejection, "fence must already be durable at rejection");
			assert.deepEqual(fences, [{ id: exec, known: [] }, { id: exec, known: [identity] }], "repair must not re-fence a committed execution");
			assert.equal(holdsReleasedAtRepair, true, "slot and writer release must not wait for attention repair");
			assert.equal(resolutionAttempts, 2);
			assert.equal(resolution().rev, 1);
			assert.equal(resolution().resolution, "fenced");
		} finally {
			beginSweep();
		}
	});
});

test("Round 15: a direct execution fence releases its slot despite rejected attention resolution", async (t) => {
	await withFenceFixture(t, async ({ wid, call, orch, journal, create }) => {
		const exec = `${call}#1.1`, alert = `fence:${exec}`;
		await orch.append("hold", { pool: "memory", slot: 0, exec });
		await journal.append("quarantine-exec", { call, exec });
		await journal.append("fence-failed", { exec, error: "Fence timeout: prior attempt" });
		await journal.append("attention", { item: { id: alert, rev: 1, kind: "unknown", text: "fixture", wid, call } });
		const append = journal.append.bind(journal);
		let rejected = false;
		journal.append = async (type, fields) => {
			if (type === "attention-resolved" && fields.id === alert && !rejected) {
				rejected = true;
				throw new Error("fixture: reject direct fence attention resolution once");
			}
			return append(type, fields);
		};
		let observerAvailable = false;
		const fences = [];
		const executor = create({
			async scan() {
				if (!observerAvailable) throw new Error("fixture: no observer scan during direct recovery");
				return new Map();
			},
			async fence(id) { fences.push(id); },
		});
		await executor.recoverQuarantined(wid, journal);
		assert.equal(rejected, true);
		assert.ok(journal.entries().some((e) => e.type === "fenced" && e.exec === exec));
		assert.ok(orch.entries().some((e) => e.type === "release" && e.exec === exec));
		observerAvailable = true;
		await waitUntil(() => journal.entries().some((e) => e.type === "attention-resolved" && e.id === alert), 5000, 15, "direct execution attention repair");
		assert.deepEqual(fences, [exec]);
	});
});

test("Round 16 P2-1: startup releases a ledger-only hold despite a rejected attention resolution", async (t) => {
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
	const { recordFenceFailure } = await importPatched("dist/orchestrator/executor/sweep.js");
	const { orchLedger } = await importPatched("dist/paths.js");
	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-orphan-startup-"));
	const orch = await openJournal(orchLedger(home));
	const ledgers = { home, config: {}, orch };
	const wid = "01MA6FNC000000000000000016", call = `${wid}@1/k@1`, exec = `${call}#1.1`, alert = `fence:${exec}`;
	let engine;
	t.after(async () => {
		await engine?.close();
		await orch.close();
		await rm(home, { recursive: true, force: true });
	});
	const pins = { source: "export default () => 1;", args: null, agents: [], inputs: {} };
	await orch.append("create-intent", { rid: "r16", wid, origin: "main:s1", cwd: home, pins });
	const store = new Store(ledgers);
	try {
		await store.recover();
		await recordFenceFailure(store.workflows.get(wid).journal, exec, call, new Error("Fence timeout: prior start"));
	} finally {
		await store.close();
	}
	await orch.append("hold", { pool: "memory", slot: 0, exec });

	const fences = [];
	const executor = createExecutor(ledgers, {
		containment: { async scan() { return new Map(); }, async fence(id) { fences.push(id); } },
		sweepMs: 25,
	});
	let journal, fenceAtRejection, finished = false;
	const recover = executor.recover.bind(executor);
	executor.recover = (id, opened, options) => {
		journal = opened;
		const append = opened.append.bind(opened);
		opened.append = async (type, fields) => {
			if (type === "attention-resolved" && fields.id === alert && !fenceAtRejection) {
				fenceAtRejection = opened.entries().find((e) => e.type === "fenced" && e.exec === exec);
				throw new Error("fixture: reject orphan attention resolution once");
			}
			return append(type, fields);
		};
		return recover(id, opened, options);
	};
	const finishRecovery = executor.finishRecovery.bind(executor);
	executor.finishRecovery = async (...args) => {
		await finishRecovery(...args);
		assert.ok(orch.entries().some((e) => e.type === "release" && e.exec === exec), "finishRecovery must release the slot");
		finished = true;
	};
	engine = new Engine(ledgers, executor, { evaluator: { async start() {}, send() {}, async close() {} } });
	assert.equal((await engine.recover()).workflows, 1, "startup must complete");
	assert.equal(finished, true);
	assert.equal(fenceAtRejection?.orphan, true, "the orphan fence must already be durable at rejection");
	const resolutions = () => journal.entries().filter((e) => e.type === "attention-resolved" && e.id === alert);
	await waitUntil(() => resolutions().length, 5000, 15, "orphan attention repair after startup");
	assert.deepEqual(resolutions().map(({ rev, resolution }) => ({ rev, resolution })), [{ rev: 1, resolution: "fenced" }]);
	assert.deepEqual(fences, [exec], "repair must not re-fence a committed orphan");
});

test("Round 16 P2-2: an orphan fence retry releases its slot without another fence after a rejected attention resolution", async (t) => {
	await withFenceFixture(t, async ({ wid, call, orch, journal, create }) => {
		const exec = `${call}#1.1`, alert = `fence:${exec}`;
		await orch.append("hold", { pool: "memory", slot: 0, exec });
		const append = journal.append.bind(journal);
		let resolutionAttempts = 0, fenceAtRejection, releasedAtRepair;
		const releases = () => orch.entries().filter((e) => e.type === "release" && e.exec === exec);
		journal.append = async (type, fields) => {
			if (type === "attention-resolved" && fields.id === alert) {
				if (++resolutionAttempts === 1) {
					fenceAtRejection = journal.entries().find((e) => e.type === "fenced" && e.exec === exec);
					throw new Error("fixture: reject orphan retry attention resolution once");
				}
				releasedAtRepair = releases().length;
			}
			return append(type, fields);
		};
		const fences = [];
		const executor = create({
			// Only the orphan retry may fence here: the ordinary sweep never gets past its observer scan.
			async scan() { throw new Error("fixture: observer unavailable"); },
			async fence(id) {
				fences.push(id);
				if (fences.length === 1) throw new Error("Fence timeout: orphan still alive");
			},
		});
		await executor.recover(wid, journal, { batch: true });
		await executor.finishRecovery();
		assert.equal(releases().length, 0, "the failed fence must keep the slot");
		await waitUntil(() => releases().length && journal.entries().some((e) => e.type === "attention-resolved" && e.id === alert), 5000, 15, "orphan retry release and attention repair");
		assert.equal(fenceAtRejection?.orphan, true, "the orphan fence must already be durable at rejection");
		assert.deepEqual(fences, [exec, exec], "a committed orphan fence must not be repeated");
		assert.equal(resolutionAttempts, 2);
		assert.equal(releasedAtRepair, 1, "slot release must not wait for attention repair");
	});
});

test("Round 16 P3: a late gate fence timeout does not reopen the alert of a gate with an outcome", async (t) => {
	await withFenceFixture(t, async ({ call, journal }) => {
		const { recordFenceFailure, sweepExecutions } = await importPatched("dist/orchestrator/executor/sweep.js");
		const { recoverGates } = await importPatched("dist/orchestrator/executor/effects/gate.js");
		const id = `gate:${call}#1`, alert = `fence:${id}`;
		await journal.append("gate-intent", { id, call, exec: `${call}#1.1` });
		await recordFenceFailure(journal, id, call, new Error("Fence timeout: prior gate attempt"));
		let sweepFencing, failSweepFence;
		const started = new Promise((resolve) => { sweepFencing = resolve; });
		const late = new Promise((_resolve, reject) => { failSweepFence = () => reject(new Error("Fence timeout: late sweep fence")); });
		let reported = 0;
		const sweeping = sweepExecutions([journal], {
			async scan() { return new Map(); },
			async fence() { sweepFencing(); await late; },
		}, {
			failed: (j, exec, owner, error) => { reported++; return recordFenceFailure(j, exec, owner, error); },
		});
		await waitFor(started, 5000, "the sweep's gate fence");
		// Gate recovery retires the gate while the sweep's own fence is still pending.
		await recoverGates(journal, { async fence() {} });
		const outcome = journal.entries().find((e) => e.type === "gate" && e.id === id);
		assert.equal(outcome?.unknown, true);
		failSweepFence();
		await sweeping;
		assert.equal(reported, 1, "the late timeout must reach the failure recorder");
		assert.deepEqual(journal.entries().filter((e) => e.type === "fence-failed" && e.exec === id && e.seq > outcome.seq), []);
		assert.deepEqual(journal.entries().filter((e) => e.type === "attention" && e.item.id === alert).map((e) => e.item.rev), [1]);
		assert.deepEqual(journal.entries().filter((e) => e.type === "attention-resolved" && e.id === alert).map((e) => e.rev), [1]);
	});
});

test("BUG-005: stalled observer scan bypassed by fresh fence scan, 0-scan fail-closed retry, PID reuse safety, and sweep/beforeKill shutdown guard", async (t) => {
	const { ProcessTable } = await importPatched("dist/platform/proctable.js");
	const { Containment } = await importPatched("dist/platform/containment.js");
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { sweepExecutions, recordFenceFailure, resolveFenceAttention } = await importPatched("dist/orchestrator/executor/sweep.js");
	const { fenceAgent } = await importPatched("dist/orchestrator/executor/ended.js");

	// 1. Stalled prior non-fresh observer scan MUST NOT block `{ fresh: true }` fence scan.
	let callCount = 0;
	let releaseHungObserver;
	const table = new ProcessTable({
		platform: "win32",
		winRows: async () => {
			callCount++;
			if (callCount === 1) {
				await new Promise((resolve) => { releaseHungObserver = resolve; });
				return [];
			}
			return [];
		},
	});
	const containment = new Containment(table, { platform: "win32", fenceTimeoutMs: 1500 });
	const observerPromise = table.list(new Set(["exec-a"]), { maxAgeMs: 1000 });
	const started = performance.now();
	await containment.fence("exec-a", []);
	assert.ok(performance.now() - started < 1000);
	assert.ok(callCount >= 2);
	releaseHungObserver?.();
	await observerPromise;

	// 2. Stalled fresh scan fails closed with Fence timeout (0 scans), then later healthy scan fences and resolves attention.
	let failFresh = true;
	const flakeyTable = new ProcessTable({
		platform: "win32",
		winRows: async (opts) => {
			if (failFresh) {
				await new Promise((_resolve, reject) => {
					const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" }));
					if (opts?.signal?.aborted) return onAbort();
					opts?.signal?.addEventListener("abort", onAbort, { once: true });
				});
			}
			return [];
		},
	});
	const flakeyContainment = new Containment(flakeyTable, { platform: "win32", fenceTimeoutMs: 200 });
	const tmp = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug005-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));
	const j = await openJournal(join(tmp, "wf.jsonl"));
	const execId = "w1@1/k@1#1";
	await j.append("exec", { call: "w1@1/k@1", exec: execId });

	await assert.rejects(() => flakeyContainment.fence(execId, []), /Fence timeout: .*0 scan\(s\) completed/);
	await recordFenceFailure(j, execId, "w1@1/k@1", new Error("Fence timeout: synthetic"));
	assert.equal(j.entries().some((e) => e.type === "fenced" && e.exec === execId), false);
	assert.ok(j.entries().some((e) => e.type === "fence-failed" && e.exec === execId));

	failFresh = false;
	await sweepExecutions([j], flakeyContainment, {
		failing: (id) => id === execId,
		fenced: async (journal, id) => {
			await journal.append("fenced", { exec: id });
			await resolveFenceAttention(journal, id);
		},
	});
	assert.ok(j.entries().some((e) => e.type === "fenced" && e.exec === execId));
	assert.ok(j.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${execId}`));

	// 3. PID reuse safety.
	let killInvoked = false;
	const reuseTable = new ProcessTable({
		platform: "win32",
		winRows: async () => [{ pid: 4242, ppid: 1, start: "639000000000000000", command: "unrelated.exe" }],
	});
	const reuseContainment = new Containment(reuseTable, { platform: "win32", fenceTimeoutMs: 500, killWindows: async () => { killInvoked = true; } });
	await reuseContainment.fence("exec-reuse", [{ pid: 4242, ppid: 1, start: "638000000000000000" }]);
	assert.equal(killInvoked, false);

	// 4. Shutdown-during-sweep guard + fenceAgent beforeKill closed-journal guard.
	const j2 = await openJournal(join(tmp, "wf2.jsonl"));
	await j2.append("exec", { call: "w2@1/k@1", exec: "w2@1/k@1#1" });
	await j2.append("fence-failed", { exec: "w2@1/k@1#1", error: "Fence timeout" });
	let resumeScan;
	const slowScanContainment = {
		async scan() { await new Promise((resolve) => { resumeScan = resolve; }); return new Map([["w2@1/k@1#1", []]]); },
		async fence() {},
	};
	let hookError;
	const sweepPromise = sweepExecutions([j2], slowScanContainment, {
		isClosed: () => j2.closed,
		fenced: async (journal, id) => { await journal.append("fenced", { exec: id }); },
		failed: async (journal, id, call, err) => { await recordFenceFailure(journal, id, call, err); },
	}).catch((err) => { hookError = err; });
	await waitUntil(() => Boolean(resumeScan), 2000, 10, "slow scan to start");
	await j2.close();
	resumeScan?.();
	await sweepPromise;
	assert.equal(hookError, undefined);

	const j3 = await openJournal(join(tmp, "wf3.jsonl"));
	await j3.append("tracked", { exec: "w3@1/k@1#1.1", pid: 1001, start: "639000000000000000", child: true });
	let releaseReadCmd;
	let readStarted = false;
	const fenceAgentPromise = fenceAgent(
		{
			async fence(_exec, _tracked, opts) {
				await opts.beforeKill(
					[{ pid: 1001, ppid: 1, start: "639000000000000000" }, { pid: 1002, ppid: 1001, start: "639000000000000010" }],
					new AbortController().signal,
				);
			},
		},
		j3, "w3@1/k@1#1.1", [], undefined,
		{ readCommand: async () => { readStarted = true; await new Promise((r) => { releaseReadCmd = r; }); return "child-helper.exe"; } },
	);
	await waitUntil(() => readStarted, 2000, 10, "beforeKill readCommand to start");
	await j3.close();
	releaseReadCmd?.();
	await fenceAgentPromise;
	assert.equal(j3.entries().some((e) => e.type === "ended"), false);

	await j.close();
});

test("BUG-006: derived event-log interior CRC failover (open, compact, broken-writer flush, transient reopen retry) and watermarked lazy-journal quarantine on prune", async (t) => {
	const { openJournal, frameLine } = await importPatched("dist/kernel/journal.js");
	const { EventLog, readPage, LogCorrupt } = await importPatched("dist/events/log.js");
	const { EventPump } = await importPatched("dist/events/pump.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { writeSettled } = await importPatched("dist/orchestrator/settled.js");
	const { eventsLog, journalPath, orchLedger, workflowDir } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug006-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	const wid = "01MA6EV0000000000000000001";
	const orch = await openJournal(orchLedger(home));
	await orch.append("created", { rid: "r1", wid, origin: "main:s1" });
	const wfJournal = await openJournal(journalPath(home, wid));
	await wfJournal.append("wf-created", { rid: "r1", origin: "main:s1", cwd: home, revision: 1 });
	await wfJournal.append("workflow-done", { status: "done", result: "ok" });
	const wfHashBefore = sha256(await readFile(journalPath(home, wid)));

	const store = { workflows: new Map([[wid, { wid, journal: wfJournal }]]), quarantined: new Set(), appended: undefined };

	// 1. Open-time interior CRC failover archives verbatim and backfills healthy workflow.
	const oldEpoch = "0deb2a66e558d958";
	const logPath = eventsLog(home);
	const corruptContent =
		frameLine(JSON.stringify({ k: "log", v: 1, epoch: oldEpoch, dropped: 0 })) +
		frameLine(JSON.stringify({ k: "ev", seq: 1, at: Date.now() - 5000, e: { id: "e1", type: "submitted", wid, ts: Date.now() - 5000 } })) +
		'deadbeef {"k":"ev","seq":2,"broken":true}\n' +
		frameLine(JSON.stringify({ k: "ev", seq: 3, at: Date.now(), e: { id: "e3", type: "done", wid, ts: Date.now() } }));
	await writeFile(logPath, corruptContent, "utf8");
	const corruptHash = sha256(Buffer.from(corruptContent, "utf8"));

	const pump = new EventPump({ home, orch, store, delayMs: 10 });
	await pump.open();
	await pump.flush();
	const archived = readdirSync(home).filter((n) => n.startsWith("events.jsonl.corrupt-"));
	assert.equal(archived.length, 1);
	assert.equal(sha256(await readFile(join(home, archived[0]))), corruptHash);
	assert.ok(pump.head && pump.head.epoch !== oldEpoch);
	assert.equal(sha256(await readFile(journalPath(home, wid))), wfHashBefore);
	assert.ok(readPage(logPath, 0, 100).events.some((e) => e.wid === wid));

	// 2. Runtime interior corruption during EventLog.compact() fails closed without overwriting.
	const compactHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug006-compact-"));
	t.after(() => rm(compactHome, { recursive: true, force: true }));
	const cLogPath = eventsLog(compactHome);
	const { log } = await EventLog.open(cLogPath);
	await log.append([
		{ id: "a1", type: "submitted", wid, ts: Date.now() - 10_000 },
		{ id: "a2", type: "done", wid, ts: Date.now() - 10_000 },
	]);
	const raw = Buffer.from(await readFile(cLogPath));
	const firstNl = raw.indexOf(10);
	raw[firstNl + 1] = raw[firstNl + 1] === 0x30 ? 0x31 : 0x30;
	await writeFile(cLogPath, raw);
	const badCompactHash = sha256(raw);
	await assert.rejects(() => log.compact(() => true, new Map()), LogCorrupt);
	assert.equal(log.broken, true);
	assert.equal(sha256(await readFile(cLogPath)), badCompactHash, "invalid event log must never be overwritten by compact()");
	await log.close();

	// 3. EventPump.flush() & compact() reject before backfill on failover (including already-broken writer).
	const flushHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug006-flush-"));
	t.after(() => rm(flushHome, { recursive: true, force: true }));
	const fWid = "01MA6FL0000000000000000001";
	const fOrch = await openJournal(orchLedger(flushHome));
	await fOrch.append("created", { rid: "rf1", wid: fWid, origin: "main:s1" });
	const fWf = await openJournal(journalPath(flushHome, fWid));
	await fWf.append("wf-created", { rid: "rf1", origin: "main:s1", cwd: flushHome, revision: 1 });
	await fWf.append("workflow-done", { status: "done", result: "ok" });
	const fPump = new EventPump({ home: flushHome, orch: fOrch, store: { workflows: new Map([[fWid, { wid: fWid, journal: fWf }]]), quarantined: new Set(), appended: undefined }, delayMs: 60_000, retentionMs: () => 60_000 });
	await fPump.open();
	await fPump.flush();
	const fLogPath = eventsLog(flushHome);
	const corruptFirstEv = async () => {
		const buf = Buffer.from(await readFile(fLogPath));
		const nl = buf.indexOf(10);
		buf[nl + 1] = buf[nl + 1] === 0x30 ? 0x31 : 0x30;
		await writeFile(fLogPath, buf);
	};
	await corruptFirstEv();
	fPump.compactedAt = 0;
	await assert.rejects(() => fPump.flush(), /event log replaced by a new epoch/);
	await fPump.flush();
	assert.ok(readPage(fLogPath, 0, 100).events.some((e) => e.wid === fWid));

	await corruptFirstEv();
	fPump.log.failed = new Error("already-broken-before-compact");
	await assert.rejects(() => fPump.compact(), /event log replaced by a new epoch/);
	await fPump.flush();

	await corruptFirstEv();
	fPump.log.failed = new Error("already-broken-before-flush");
	fPump.compactedAt = 0;
	await assert.rejects(() => fPump.flush(), /event log replaced by a new epoch/);
	await fPump.flush();
	await fPump.close();
	await fWf.close();
	await fOrch.close();

	// 3b. Transient event-log reopen failure in timer-driven pass() schedules a retry and completes backfill without unrelated activity!
	const retryHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug006-reopen-retry-"));
	t.after(() => rm(retryHome, { recursive: true, force: true }));
	const rWid = "01MA6RT0000000000000000001";
	const rOrch = await openJournal(orchLedger(retryHome));
	await rOrch.append("created", { rid: "rrt", wid: rWid, origin: "main:s1" });
	const rWf = await openJournal(journalPath(retryHome, rWid));
	await rWf.append("wf-created", { rid: "rrt", origin: "main:s1", cwd: retryHome, revision: 1 });
	await rWf.append("workflow-done", { status: "done", result: "ok" });
	const rPump = new EventPump({ home: retryHome, orch: rOrch, store: { workflows: new Map([[rWid, { wid: rWid, journal: rWf }]]), quarantined: new Set(), appended: undefined }, delayMs: 20 });
	await rPump.open();
	await rPump.flush();
	const oldRetryEpoch = rPump.head.epoch;
	const rLogPath = eventsLog(retryHome);
	await rPump.log.close();
	rPump.log.failed = new Error("broken-before-reopen");
	await rm(rLogPath, { force: true });
	const origEventLogOpen = EventLog.open;
	let reopenAttempts = 0;
	EventLog.open = async (...args) => {
		reopenAttempts++;
		if (reopenAttempts === 1) throw Object.assign(new Error("EBUSY: transient reopen failure"), { code: "EBUSY" });
		return origEventLogOpen.apply(EventLog, args);
	};
	t.after(() => { EventLog.open = origEventLogOpen; });
	// Trigger timer-driven pass() once (no flush, no second kick): transient reopen failure must schedule retry and backfill automatically!
	rPump.kick(rWid);
	await waitUntil(
		() => reopenAttempts >= 2 && Boolean(rPump.head && rPump.head.epoch !== oldRetryEpoch && existsSync(rLogPath) && readPage(rLogPath, 0, 100).events.some((e) => e.wid === rWid)),
		4000,
		25,
		"scheduled retry timer to reopen event log and backfill workflow without unrelated activity",
	);
	EventLog.open = origEventLogOpen;
	await rPump.close();
	await rWf.close();
	await rOrch.close();

	// 3c (Finding 2 regression): Reopen failure AFTER publishing the new epoch file leaves an existing file on disk;
	// the retry gets `created: false` with a NEW epoch and MUST still reject flush() and backfill before prune can run!
	{
		const postPubHome = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug006-postpub-"));
		t.after(() => rm(postPubHome, { recursive: true, force: true }));
		const ppWid = "01MA6PP0000000000000000001";
		const ppOrch = await openJournal(orchLedger(postPubHome));
		await ppOrch.append("created", { rid: "rpp", wid: ppWid, origin: "main:s1" });
		const ppWf = await openJournal(journalPath(postPubHome, ppWid));
		await ppWf.append("wf-created", { rid: "rpp", origin: "main:s1", cwd: postPubHome, revision: 1 });
		await ppWf.append("workflow-done", { status: "done", result: "ok" });
		const ppPump = new EventPump({ home: postPubHome, orch: ppOrch, store: { workflows: new Map([[ppWid, { wid: ppWid, journal: ppWf }]]), quarantined: new Set(), appended: undefined }, delayMs: 60_000 });
		await ppPump.open();
		await ppPump.flush();
		const oldEpochPp = ppPump.head.epoch;
		const ppLogPath = eventsLog(postPubHome);
		await ppPump.log.close();
		ppPump.log.failed = new Error("broken-before-post-pub-reopen");
		await rm(ppLogPath, { force: true });

		const origOpenPp = EventLog.open;
		let attemptsPp = 0;
		let publishedEpoch;
		let secondCreated;
		let secondEpoch;
		EventLog.open = async (...args) => {
			attemptsPp++;
			const res = await origOpenPp.apply(EventLog, args);
			if (attemptsPp === 1) {
				// Simulate failure AFTER createExclusive published the new-epoch file (e.g. open(path, "r+") transient EBUSY).
				assert.equal(res.created, true);
				assert.notEqual(res.log.epoch, oldEpochPp);
				publishedEpoch = res.log.epoch;
				await res.log.close();
				throw Object.assign(new Error("EBUSY: simulated r+ open failure after new-epoch publication"), { code: "EBUSY" });
			}
			secondCreated = res.created;
			secondEpoch = res.log.epoch;
			return res;
		};
		t.after(() => { EventLog.open = origOpenPp; });

		await assert.rejects(() => ppPump.flush(), /EBUSY/);
		assert.equal(existsSync(ppLogPath), true, "new-epoch file must already exist on disk after attempt 1");
		assert.equal(readPage(ppLogPath, 0, 100).events.length, 0, "published new-epoch file has no backfilled events yet");

		// Attempt 2 opens the already-published file (`created: false`, `epoch !== oldEpochPp`):
		// MUST STILL reject flush() so prune cannot delete ppWf before backfill!
		await assert.rejects(() => ppPump.flush(), /event log replaced by a new epoch/);
		assert.equal(secondCreated, false, "retry after publication must observe created: false");
		assert.equal(secondEpoch, publishedEpoch, "retry must open the previously published new epoch");

		// Now the next flush backfills all events of ppWid into the new epoch!
		EventLog.open = origOpenPp;
		await ppPump.flush();
		assert.equal(ppPump.head.epoch, publishedEpoch);
		assert.ok(readPage(ppLogPath, 0, 100).events.some((e) => e.wid === ppWid && e.type === "workflow-done"), "new epoch must contain backfilled workflow events");
		await ppPump.close();
		await ppWf.close();
		await ppOrch.close();
	}

	// 4. Lazy settled journal corruption discovered during send, pruneWorkflow flush, and EventPump backfill runs upstream aside+replacement quarantine!
	async function seedLazyCorruptHome(tag) {
		const dir = await mkdtemp(join(tmpdir(), `vertebral-dsa182-lazy-${tag}-`));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const badWid = "01MA6LZ0000000000000000001";
		const goodWid = "01MA6LZ0000000000000000002";
		const lOrch = await openJournal(orchLedger(dir));
		await lOrch.append("create-intent", { rid: "rl1", wid: badWid, origin: "main:s1", cwd: dir, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
		await lOrch.append("create-intent", { rid: "rl2", wid: goodWid, origin: "main:s1", cwd: dir, pins: { source: "export default () => 2;", args: null, agents: [], inputs: {} } });
		const initStore = new Store({ home: dir, config: {}, orch: lOrch });
		await initStore.recover();
		const bw = initStore.workflows.get(badWid);
		await bw.journal.append("ev", { n: 1 });
		await bw.journal.append("workflow-done", { status: "done", result: "ok" });
		await bw.journal.append("attention", { item: { id: `finished:${badWid}`, rev: 1, kind: "finished", wid: badWid, text: "done" } });
		writeSettled(dir, bw, () => true);
		await initStore.workflows.get(goodWid).journal.append("workflow-done", { status: "done", result: "ok" });
		await initStore.close();
		// Flip byte 0 of badWid (same size + intact tail -> openLazyJournal accepts it).
		const bPath = journalPath(dir, badWid);
		const bBuf = Buffer.from(await readFile(bPath));
		bBuf[0] = bBuf[0] === 0x30 ? 0x31 : 0x30;
		await writeFile(bPath, bBuf);
		return { dir, badWid, goodWid, lOrch, bPath, corruptHash: sha256(bBuf) };
	}

	// 4a. Lazy corruption on `send`: quarantines via upstream aside+replacement and rejects cleanly.
	{
		const { dir, badWid, lOrch, corruptHash } = await seedLazyCorruptHome("send");
		const eng = new Engine(
			{ home: dir, config: {}, orch: lOrch },
			{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
			{ evaluator: { async start() {}, send() {}, async close() {} } },
		);
		await eng.store.recover();
		assert.equal(eng.store.workflows.get(badWid)?.journal.loaded, false);
		const res = await eng.decide({ rid: "send-lazy-1", kind: "send", body: { to: `${badWid}/k`, kind: "steer", message: "hi" } });
		assert.equal(res.action, "reject");
		assert.match(res.reason, new RegExp(`^quarantined:${badWid}:`));
		const asides = readdirSync(workflowDir(dir, badWid)).filter((n) => n.startsWith("journal.jsonl.corrupt-"));
		assert.equal(asides.length, 1);
		assert.equal(sha256(await readFile(join(workflowDir(dir, badWid), asides[0]))), corruptHash);
		await eng.close();
		await lOrch.close();
	}

	// 4b. Lazy corruption on a FULLY WATERMARKED settled journal during normal prune (single-wid AND bulk) aborts prune and preserves corrupt aside!
	for (const bulk of [false, true]) {
		const pDir = await mkdtemp(join(tmpdir(), `vertebral-dsa182-prune-lazy-${bulk ? "bulk" : "single"}-`));
		t.after(() => rm(pDir, { recursive: true, force: true }));
		const pWid = "01MA6PL0000000000000000001";
		const pOrch = await openJournal(orchLedger(pDir));
		await pOrch.append("create-intent", { rid: "rpl", wid: pWid, origin: "main:s1", cwd: pDir, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
		const initS = new Store({ home: pDir, config: {}, orch: pOrch });
		await initS.recover();
		const pw = initS.workflows.get(pWid);
		await pw.journal.append("ev", { n: 1 });
		await pw.journal.append("workflow-done", { status: "done", result: "ok" });
		await pw.journal.append("attention", { item: { id: `finished:${pWid}`, rev: 1, kind: "finished", wid: pWid, text: "done" } });
		writeSettled(pDir, pw, () => true);
		await initS.close();
		const seedEng = new Engine(
			{ home: pDir, config: {}, orch: pOrch },
			{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
			{ evaluator: { async start() {}, send() {}, async close() {} } },
		);
		await seedEng.store.recover();
		await seedEng.events.open();
		await seedEng.events.flush();
		await seedEng.close();
		const pPath = journalPath(pDir, pWid);
		const pBuf = Buffer.from(await readFile(pPath));
		pBuf[0] = pBuf[0] === 0x30 ? 0x31 : 0x30;
		await writeFile(pPath, pBuf);
		const pCorruptHash = sha256(pBuf);

		const runEng = new Engine(
			{ home: pDir, config: {}, orch: pOrch },
			{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
			{ evaluator: { async start() {}, send() {}, async close() {} } },
		);
		await runEng.store.recover();
		await runEng.events.open();
		const pWf = runEng.store.workflows.get(pWid);
		assert.equal(pWf?.journal.loaded, false);
		// Keep the watermark completely INTACT (do not delete marks or dirty): normal prune must still decode & quarantine!
		assert.equal(runEng.events.marks.get(pWid), pWf.journal.count());
		const pRes = await runEng.decide({ rid: "prune-lazy-wm", kind: "prune", body: bulk ? {} : { wid: pWid } });
		assert.equal(pRes.action, "reject");
		assert.match(pRes.reason, new RegExp(`^quarantined:${pWid}:`));
		assert.equal(pOrch.entries().some((e) => e.type === "pruned" && e.wid === pWid), false);
		const asides = readdirSync(workflowDir(pDir, pWid)).filter((n) => n.startsWith("journal.jsonl.corrupt-"));
		assert.equal(asides.length, 1);
		assert.equal(sha256(await readFile(join(workflowDir(pDir, pWid), asides[0]))), pCorruptHash);
		await runEng.close();
		await pOrch.close();
	}

	// 4c. Lazy corruption during EventPump backfill: quarantines badWid, emits replacement workflow-done, AND backfills healthy sibling!
	{
		const { dir, badWid, goodWid, lOrch, corruptHash } = await seedLazyCorruptHome("backfill");
		const lStore = new Store({ home: dir, config: {}, orch: lOrch });
		await lStore.recover();
		assert.equal(lStore.workflows.get(badWid)?.journal.loaded, false);
		const lPump = new EventPump({ home: dir, orch: lOrch, store: lStore, delayMs: 60_000 });
		await lPump.open();
		await lPump.flush();
		assert.ok(lStore.quarantined.has(badWid));
		const asides = readdirSync(workflowDir(dir, badWid)).filter((n) => n.startsWith("journal.jsonl.corrupt-"));
		assert.equal(asides.length, 1);
		assert.equal(sha256(await readFile(join(workflowDir(dir, badWid), asides[0]))), corruptHash);
		const page = readPage(eventsLog(dir), 0, 100);
		assert.ok(page.events.some((e) => e.wid === goodWid), "healthy sibling must backfill");
		assert.ok(page.events.some((e) => e.wid === badWid && e.type === "workflow-done"), "quarantined replacement workflow-done must emit");
		await lPump.close();
		await lStore.close();
		await lOrch.close();
	}

	// 4d (Finding 1 regression): Overlapping prune and event backfill on the same lazy corrupt workflow share ONE in-flight quarantine
	// and never overwrite the original corrupt aside backup (even within the same millisecond).
	for (const backfillFirst of [false, true]) {
		const dir = await mkdtemp(join(tmpdir(), `vertebral-dsa182-overlap-${backfillFirst ? "bf" : "pr"}-`));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const badWid = "01MA6OV0000000000000000001";
		const goodWid = "01MA6OV0000000000000000002";
		const lOrch = await openJournal(orchLedger(dir));
		await lOrch.append("create-intent", { rid: "rov1", wid: badWid, origin: "main:s1", cwd: dir, pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} } });
		await lOrch.append("create-intent", { rid: "rov2", wid: goodWid, origin: "main:s1", cwd: dir, pins: { source: "export default () => 2;", args: null, agents: [], inputs: {} } });
		const initStore = new Store({ home: dir, config: {}, orch: lOrch });
		await initStore.recover();
		const bw = initStore.workflows.get(badWid);
		await bw.journal.append("ev", { n: 1 });
		await bw.journal.append("workflow-done", { status: "done", result: "ok" });
		await bw.journal.append("attention", { item: { id: `finished:${badWid}`, rev: 1, kind: "finished", wid: badWid, text: "done" } });
		writeSettled(dir, bw, () => true);
		await initStore.workflows.get(goodWid).journal.append("workflow-done", { status: "done", result: "ok" });
		await initStore.close();

		// Seed events.jsonl with watermarks so the restarted Engine keeps badWid lazy during open().
		const seedEng = new Engine(
			{ home: dir, config: {}, orch: lOrch },
			{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
			{ evaluator: { async start() {}, send() {}, async close() {} } },
		);
		await seedEng.store.recover();
		await seedEng.events.open();
		await seedEng.events.flush();
		await seedEng.close();

		// Flip byte 0 of badWid (same size + intact tail -> openLazyJournal accepts it).
		const bPath = journalPath(dir, badWid);
		const bBuf = Buffer.from(await readFile(bPath));
		bBuf[0] = bBuf[0] === 0x30 ? 0x31 : 0x30;
		await writeFile(bPath, bBuf);
		const corruptHash = sha256(bBuf);

		const eng = new Engine(
			{ home: dir, config: {}, orch: lOrch },
			{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
			{ evaluator: { async start() {}, send() {}, async close() {} } },
		);
		await eng.store.recover();
		await eng.events.open();
		assert.equal(eng.store.workflows.get(badWid)?.journal.loaded, false);
		// Trigger a backfill pass on badWid concurrently with prune.
		eng.events.marks.delete(badWid);
		eng.events.dirty.add(badWid);

		const origQuarantineJournal = eng.store.quarantineJournal.bind(eng.store);
		const origQuarantineLazy = eng.store.quarantineLazy.bind(eng.store);
		let quarantineJournalCalls = 0;
		let quarantineLazyCalls = 0;
		const origDateNow = Date.now;
		Date.now = () => 1_700_000_123_456;
		eng.store.quarantineLazy = (...args) => {
			quarantineLazyCalls++;
			return origQuarantineLazy(...args);
		};
		eng.store.quarantineJournal = async (...args) => {
			quarantineJournalCalls++;
			await new Promise((r) => setTimeout(r, 40));
			return origQuarantineJournal(...args);
		};
		t.after(() => { Date.now = origDateNow; });

		const tasks = backfillFirst
			? [eng.events.flush(), eng.decide({ rid: "prune-overlap-bf", kind: "prune", body: { wid: badWid } })]
			: [eng.decide({ rid: "prune-overlap-pr", kind: "prune", body: { wid: badWid } }), eng.events.flush()];
		const results = await Promise.allSettled(tasks);
		Date.now = origDateNow;
		const pruneRes = backfillFirst ? results[1] : results[0];
		const flushRes = backfillFirst ? results[0] : results[1];

		assert.equal(quarantineJournalCalls, 1, "overlapping prune and backfill must share one in-flight quarantine");
		if (!backfillFirst) {
			assert.equal(quarantineLazyCalls, 2, "both prune and backfill entered quarantineLazy concurrently and shared the promise");
		}
		assert.equal(pruneRes.status, "fulfilled");
		assert.equal(pruneRes.value.action, "reject");
		assert.match(pruneRes.value.reason, new RegExp(`^quarantined:${badWid}:`));
		assert.equal(flushRes.status, "fulfilled");
		assert.equal(lOrch.entries().some((e) => e.type === "pruned" && e.wid === badWid), false, "quarantined workflow must not be pruned");
		const asides = readdirSync(workflowDir(dir, badWid)).filter((n) => n.startsWith("journal.jsonl.corrupt-"));
		assert.equal(asides.length, 1, "must keep exactly one corrupt aside backup");
		assert.equal(sha256(await readFile(join(workflowDir(dir, badWid), asides[0]))), corruptHash, "original corrupt backup bytes must not be overwritten");
		const page = readPage(eventsLog(dir), 0, 100);
		assert.ok(page.events.some((e) => e.wid === goodWid));
		assert.ok(page.events.some((e) => e.wid === badWid && e.type === "workflow-done"));
		await eng.close();
		await lOrch.close();
	}

	await pump.close();
	await wfJournal.close();
	await orch.close();
});

test("BUG-007: per-exec phase timestamps, handshake vs progress stall distinction, silent tool control, and exec-scoped live.json", async (t) => {
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { observeExecution } = await importPatched("dist/orchestrator/executor/observe.js");
	const { snapshotFromEntries } = await importPatched("dist/orchestrator/snapshot.js");
	const { readLive } = await importPatched("dist/agent/child/live.js");
	const { configProblem, orchestratorSettings } = await importPatched("dist/orchestrator/config.js");
	const { CT } = await importPatched("dist/types.js");
	const { callDir } = await importPatched("dist/paths.js");

	assert.equal(configProblem({ k: { readyMs: 120_000 } }), undefined);
	assert.match(configProblem({ k: { readyMs: 0 } }) ?? "", /k\.readyMs must be a positive number/);
	assert.match(configProblem({ k: { readyMs: -10 } }) ?? "", /k\.readyMs must be a positive number/);
	assert.equal(orchestratorSettings({ k: { readyMs: 45_000 } }).k.readyMs, 45_000);

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug007-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	const wid = "01MA6OBS000000000000000001";
	const callId = `${wid}@1/k@1`;
	const execId = `${callId}#1`;
	await mkdir(callDir(home, wid, "k", 1), { recursive: true });
	const journal = await openJournal(join(home, "wf.jsonl"));
	await journal.append("wf-created", { rid: "r1", origin: "main:s1", cwd: home, revision: 1 });
	await journal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fp" });
	await journal.append("exec", { call: callId, exec: execId });
	await journal.append("selected", { exec: execId, model: { provider: "openai", id: "gpt-5" } });
	await journal.append("tracked", { exec: execId, pid: 37300, start: "639000000000000000", child: true });

	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const stdin = new PassThrough();
	let resolveExit;
	const child = { pid: 37300, stdout, stderr, stdin, exited: new Promise((r) => { resolveExit = r; }) };

	let queue = Promise.resolve();
	const serial = (fn) => { const next = queue.then(fn); queue = next.catch(() => {}); return next; };
	const obsPromise = observeExecution({
		home,
		config: { k: { readyMs: 60, progressMs: 80, stallMs: 80, trackerMs: 20, checkpointMs: 50 } },
		ticket: { wid, widRev: `${wid}@1`, key: "k", gen: 1, callId, spec: { agent: "a", task: "t" }, journal },
		exec: execId, child, serial, setWake() {}, interrupted: () => false,
		track: async () => [{ pid: 37300, ppid: 1, start: "639000000000000000", cpuMs: 10 }],
		fence: async () => {}, read: async () => [], questions: async () => {}, recordUsage: async () => {},
		modelControl: async (ev) => {
			if (ev.type === CT.modelReady) await serial(() => journal.append("model-ready", { exec: execId, selected: ev.selected, model: ev.model, virtual: false }));
			return true;
		},
		switched: async () => true, pendingSwitch: () => undefined,
	});
	let settled = false;
	t.after(async () => {
		if (!settled) { stdout.end(); resolveExit({ code: 0, signal: null }); await obsPromise.catch(() => {}); }
		await journal.close().catch(() => {});
	});

	await waitUntil(() => journal.entries().some((e) => e.type === "attention" && e.item?.id === `handshake:${callId}`), 3000, 15, "handshake alert");
	let snap = snapshotFromEntries(wid, journal.entries());
	assert.equal(snap.calls[0].subphase, "awaiting-model-ready");
	assert.ok(snap.calls[0].execPhases?.launchedAt);
	assert.equal(snap.calls[0].execPhases?.modelReadyAt, undefined);
	assert.equal(journal.entries().some((e) => e.type === "attention" && e.item?.id === `noprogress:${callId}`), false);

	stdout.write(`${JSON.stringify({ type: CT.modelReady, exec: execId, selected: { provider: "openai", id: "gpt-5" }, model: { provider: "openai", id: "gpt-5" } })}\n`);
	await waitUntil(() => journal.entries().some((e) => e.type === "attention-resolved" && e.id === `handshake:${callId}` && e.resolution === "model-ready"), 3000, 15, "handshake resolve");
	snap = snapshotFromEntries(wid, journal.entries());
	assert.equal(snap.calls[0].subphase, "awaiting-first-output");
	assert.ok(snap.calls[0].execPhases?.modelReadyAt);

	stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "sleep 60" } })}\n`);
	await waitUntil(() => snapshotFromEntries(wid, journal.entries()).calls[0].subphase === "running-tool", 3000, 15, "running-tool subphase");
	const timeBefore = journal.entries().filter((e) => e.type === "time").length;
	await waitUntil(() => journal.entries().filter((e) => e.type === "time").length >= timeBefore + 2, 3000, 15, "two time checkpoints during silent tool");
	assert.equal(journal.entries().some((e) => e.type === "attention" && e.item?.id === `noprogress:${callId}`), false);

	stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", isError: false })}\n`);
	stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta" } })}\n`);
	await waitUntil(() => snapshotFromEntries(wid, journal.entries()).calls[0].subphase === "streaming", 3000, 15, "streaming subphase");
	stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
	stdout.end();
	resolveExit({ code: 0, signal: null });
	await obsPromise;
	settled = true;

	const livePath = join(home, "live.json");
	await writeFile(livePath, JSON.stringify({ phase: "streaming", exec: `${callId}#1`, at: Date.now() }), "utf8");
	assert.equal(readLive(livePath, `${callId}#2`), undefined);
	assert.equal(readLive(livePath, `${callId}#1`)?.phase, "streaming");
});

test("BUG-008: five-state ledger-only statusView projection and background starter backoff", async (t) => {
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { startupFailureBackoffMs } = await importPatched("dist/orchestrator/ledger.js");
	const { statusView } = await importPatched("dist/orchestrator/snapshot.js");
	const { start: cliStart } = await importPatched("dist/cli/control.js");
	const { main: cliMain, parseArgs: cliParseArgs } = await importPatched("dist/cli/main.js");
	const { serviceFiles } = await importPatched("dist/cli/service.js");
	const { captureStart } = await importPatched("dist/platform/proctable.js");
	const { orchInbox, orchLedger } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa182-bug008-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const orch = await openJournal(orchLedger(home));
	const myStart = await captureStart(process.pid).catch(() => "");

	// State 1: Healthy idle.
	await orch.append("orchestrator", { version: "1.8.2", pid: 999991, recovery: true });
	await orch.append("recovered", { pid: 999991, ms: 5, workflows: 0, calls: 0, skipped: 0 });
	await orch.append("orchestrator-exit", { pid: 999991, reason: "idle" });
	let sv = statusView(home);
	assert.equal(sv.orchestrator, undefined);
	assert.equal(sv.orchestratorError, undefined);

	// State 2: Recovering.
	await orch.append("orchestrator", { version: "1.8.2", pid: process.pid, ...(myStart ? { start: myStart } : {}), recovery: true });
	sv = statusView(home);
	assert.match(sv.orchestrator ?? "", /starting/);
	assert.equal(sv.orchestratorError, undefined);
	await orch.append("orchestrator-exit", { pid: process.pid, reason: "idle" });

	// State 3: Repeated startup failure + queued inbox requests.
	mkdirSync(orchInbox(home), { recursive: true });
	writeFileSync(join(orchInbox(home), "req1.json"), JSON.stringify({ rid: "req1", from: "cli:test", to: "orch", sseq: 1, kind: "run", body: { cwd: home, source: "export default () => 1;" } }));
	writeFileSync(join(orchInbox(home), "req2.json"), JSON.stringify({ rid: "req2", from: "cli:test", to: "orch", sseq: 2, kind: "run", body: { cwd: home, source: "export default () => 2;" } }));
	for (let i = 0; i < 5; i++) {
		const deadPid = 999900 + i;
		await orch.append("orchestrator", { version: "1.8.2", pid: deadPid, recovery: true });
		await orch.append("orchestrator-exit", { pid: deadPid, reason: "error", error: "Error: Journal corruption at byte 354631" });
	}
	sv = statusView(home);
	assert.equal(sv.orchestratorError?.count, 5);
	assert.match(sv.orchestrator ?? "", /startup failed ×5/);
	assert.equal(sv.queuedNotAdmitted, 2);

	// Backoff checks (background backs off; interactive runs immediately).
	assert.equal(startupFailureBackoffMs({ count: 2, lastTs: Date.now() }), 0);
	assert.ok(startupFailureBackoffMs({ count: 5, lastTs: Date.now() }) > 0);
	assert.equal(startupFailureBackoffMs({ count: 5, lastTs: Date.now() - 120_000 }), 0);
	let launchedCount = 0;
	const stubStarter = async () => { launchedCount++; return true; };
	assert.equal(await cliStart(home, process.env, stubStarter, { background: true }), false);
	assert.equal(launchedCount, 0);
	assert.equal(await cliStart(home, process.env, stubStarter, { background: false }), true);
	assert.equal(launchedCount, 1);

	for (const platform of ["linux", "darwin", "win32"]) {
		const files = serviceFiles(home, home, "/path/to/cli.js", platform, "/usr/bin/node");
		assert.ok(files.some((f) => f.content.includes("start") && f.content.includes("--background")));
	}
	assert.throws(() => cliParseArgs(["status", "--background"]), /--background is only supported by start/);
	let cliLaunched = 0;
	const cliStub = async () => { cliLaunched++; return true; };
	const envWithHome = { ...process.env, DSA_HOME: home };
	assert.equal(await cliMain(["start", "--background"], { env: envWithHome, starter: cliStub, write() {} }), 0);
	assert.equal(cliLaunched, 0);
	assert.equal(await cliMain(["start"], { env: envWithHome, starter: cliStub, write() {} }), 0);
	assert.equal(cliLaunched, 1);

	// State 4: Recovered after failure -> clears startupFailures.
	await orch.append("orchestrator", { version: "1.8.2", pid: process.pid, ...(myStart ? { start: myStart } : {}), recovery: true });
	await orch.append("recovered", { pid: process.pid, ms: 12, workflows: 1, calls: 0, skipped: 0 });
	sv = statusView(home);
	assert.equal(sv.orchestratorError, undefined);
	assert.equal(sv.queuedNotAdmitted, undefined);
	assert.match(sv.orchestrator ?? "", new RegExp(`pid ${process.pid}`));

	// State 5: Ready with quarantines.
	await orch.append("wf-quarantined", { wid: "01MA6Q99999999999999999999", byte: 17635, aside: "journal.jsonl.corrupt-1", reason: "Journal corruption at byte 17635" });
	sv = statusView(home);
	assert.match(sv.orchestrator ?? "", /1 quarantined/);
	assert.equal(sv.quarantined?.length, 1);
	assert.equal(sv.quarantined?.[0]?.byte, 17635);

	await orch.close();
});
