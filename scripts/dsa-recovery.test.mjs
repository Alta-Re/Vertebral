import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RECOVERY_PATCHES } from "./apply-dsa-recovery-patches.mjs";

const applicatorScript = fileURLToPath(new URL("./apply-dsa-recovery-patches.mjs", import.meta.url));
const patchDir = fileURLToPath(new URL("../patches/harness-dsa-recovery/", import.meta.url));
const winhidePatchPath = fileURLToPath(new URL("../patches/harness-windows-hide/durable-subagents-1.8.1-winhide.patch", import.meta.url));
const baselineVendorDir = process.env.PI_DSA_VENDOR_DIR ?? join(homedir(), ".vertebral", "agent", "vendor", "pi-durable-subagents");

function runApplicator(agentDir, args = [], extraEnv) {
	return spawnSync(process.execPath, [applicatorScript, "--agent-dir", agentDir, ...args], {
		env: extraEnv ?? process.env,
		encoding: "utf8",
		windowsHide: true,
	});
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

function hasPinnedVendorBaseline() {
	try {
		const pkg = JSON.parse(readFileSync(join(baselineVendorDir, "package.json"), "utf8"));
		return pkg?.name === "pi-durable-subagents" && pkg?.version === "1.8.1" && existsSync(join(baselineVendorDir, "dist", "kernel", "journal.js"));
	} catch {
		return false;
	}
}

const VENDOR_AVAILABLE = hasPinnedVendorBaseline();

// Shared patched temp copy for the runtime acceptance suite (never touches ~/.vertebral/agent).
let sharedPatchedRoot;
let sharedPatchedPkg;

async function ensurePatchedVendor() {
	if (sharedPatchedPkg) return sharedPatchedPkg;
	sharedPatchedRoot = await mkdtemp(join(tmpdir(), "vertebral-dsa-recovery-suite-"));
	const agentDir = join(sharedPatchedRoot, "agent");
	const vendorDst = join(agentDir, "vendor", "pi-durable-subagents");
	await mkdir(dirname(vendorDst), { recursive: true });
	await cp(baselineVendorDir, vendorDst, { recursive: true });
	const res = runApplicator(agentDir);
	assert.equal(res.status, 0, `expected recovery patches to apply cleanly: ${res.stderr}\n${res.stdout}`);
	assert.match(res.stdout, /pi-durable-subagents@1\.8\.1 \(dsa-recovery\): applied/);
	sharedPatchedPkg = vendorDst;
	return sharedPatchedPkg;
}

async function importPatched(relPath) {
	const pkg = await ensurePatchedVendor();
	return import(pathToFileURL(join(pkg, relPath)).href);
}

test.after(async () => {
	if (sharedPatchedRoot) {
		await rm(sharedPatchedRoot, { recursive: true, force: true }).catch(() => {});
	}
});

// ---------------------------------------------------------------------------
// Part A: Patch series & applicator CLI contract tests (run on every host/CI)
// ---------------------------------------------------------------------------

test("patch series directory contains all 6 ordered unified diffs documented in README", async () => {
	const readme = await readFile(join(patchDir, "README.md"), "utf8");
	assert.equal(RECOVERY_PATCHES.length, 6);
	for (const file of RECOVERY_PATCHES) {
		const full = join(patchDir, file);
		const text = await readFile(full, "utf8");
		assert.match(text, /^diff --git a\/dist\//m, `${file} must contain package-relative a/dist/ diffs`);
		assert.ok(readme.includes(file), `README.md must document ${file}`);
	}
});

test("applicator CLI flags: --help, mutually exclusive modes, empty --agent-dir, missing package", async (t) => {
	const help = runApplicator("unused", ["--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /^Usage: node scripts\/apply-dsa-recovery-patches\.mjs/);

	const both = runApplicator("unused", ["--check", "--dry-run"]);
	assert.equal(both.status, 1);
	assert.match(both.stderr, /Choose either --check or --dry-run/);

	const empty = runApplicator("   ");
	assert.equal(empty.status, 1);
	assert.match(empty.stderr, /--agent-dir requires a non-empty path/);

	const tmp = await mkdtemp(join(tmpdir(), "vertebral-dsa-missing-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));
	const missing = runApplicator(tmp);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /cannot read package metadata/);

	const wrongDir = join(tmp, "vendor", "pi-durable-subagents");
	await mkdir(wrongDir, { recursive: true });
	await writeFile(join(wrongDir, "package.json"), JSON.stringify({ name: "pi-durable-subagents", version: "9.9.9" }));
	const wrong = runApplicator(tmp);
	assert.equal(wrong.status, 1);
	assert.match(wrong.stderr, /expected pi-durable-subagents@1\.8\.1, found pi-durable-subagents@9\.9\.9/);
});

// ---------------------------------------------------------------------------
// Part B: Isolated runtime acceptance fixtures against temp copy of baseline
// ---------------------------------------------------------------------------

test("applicator applies 01..06 cleanly to a fresh temp baseline, stays idempotent, preserves winhide, and rejects conflicts", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const tmp = await mkdtemp(join(tmpdir(), "vertebral-dsa-apply-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));
	const agentDir = join(tmp, "agent");
	const vendorDst = join(agentDir, "vendor", "pi-durable-subagents");
	await mkdir(dirname(vendorDst), { recursive: true });
	await cp(baselineVendorDir, vendorDst, { recursive: true });

	// Before apply: --check -> exit 1, --dry-run -> exit 0
	const checkBefore = runApplicator(agentDir, ["--check"]);
	assert.equal(checkBefore.status, 1);
	assert.match(checkBefore.stdout, /not applied/);

	const dryBefore = runApplicator(agentDir, ["--dry-run"]);
	assert.equal(dryBefore.status, 0, dryBefore.stderr);
	assert.match(dryBefore.stdout, /would apply/);

	// Apply + re-verify
	const applied = runApplicator(agentDir);
	assert.equal(applied.status, 0, applied.stderr);
	assert.match(applied.stdout, /: applied/);

	const checkAfter = runApplicator(agentDir, ["--check"]);
	assert.equal(checkAfter.status, 0, checkAfter.stderr);
	assert.match(checkAfter.stdout, /already applied/);

	const repeat = runApplicator(agentDir);
	assert.equal(repeat.status, 0, repeat.stderr);
	assert.match(repeat.stdout, /already applied/);

	// Verify winhide patch reverse-check STILL passes after all 6 recovery patches
	const winhideCheck = spawnSync("git", ["-c", "apply.ignoreWhitespace=no", "-c", "core.autocrlf=false", "apply", "-p1", "--reverse", "--check", winhidePatchPath], {
		cwd: vendorDst,
		env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(vendorDst) },
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(winhideCheck.status, 0, `winhide reverse check must still pass after 01..06: ${winhideCheck.stderr}`);

	// Verify prerequisite check catches unapplied winhide on a reversed copy
	const preAgent = join(tmp, "pre-agent");
	const preVendor = join(preAgent, "vendor", "pi-durable-subagents");
	await mkdir(dirname(preVendor), { recursive: true });
	await cp(baselineVendorDir, preVendor, { recursive: true });
	const revWin = spawnSync("git", ["-c", "apply.ignoreWhitespace=no", "-c", "core.autocrlf=false", "apply", "-p1", "--reverse", winhidePatchPath], {
		cwd: preVendor,
		env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(preVendor) },
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(revWin.status, 0, revWin.stderr);
	const missingPrereq = runApplicator(preAgent, ["--dry-run"]);
	assert.equal(missingPrereq.status, 1);
	assert.match(missingPrereq.stderr, /prerequisite not applied/);

	// Verify corrupted context causes clean conflict with zero partial changes
	const badAgent = join(tmp, "bad-agent");
	const badVendor = join(badAgent, "vendor", "pi-durable-subagents");
	await mkdir(dirname(badVendor), { recursive: true });
	await cp(baselineVendorDir, badVendor, { recursive: true });
	const lockFile = join(badVendor, "dist", "platform", "lock.js");
	const lockBefore = await readFile(lockFile, "utf8");
	await writeFile(lockFile, lockBefore.replace("if (!acquired)", "if (!acquired_corrupted)"));
	const snapJournalBefore = await readFile(join(badVendor, "dist", "kernel", "journal.js"));
	const conflict = runApplicator(badAgent);
	assert.equal(conflict.status, 1);
	assert.match(conflict.stderr, /conflict: baseline/);
	assert.deepEqual(await readFile(join(badVendor, "dist", "kernel", "journal.js")), snapJournalBefore);

	// P2 regression: broken winhide prerequisite MUST fail even when recovery series is already applied.
	const brokenWinhideAgent = join(tmp, "broken-winhide-agent");
	const brokenWinhideVendor = join(brokenWinhideAgent, "vendor", "pi-durable-subagents");
	await mkdir(dirname(brokenWinhideVendor), { recursive: true });
	await cp(vendorDst, brokenWinhideVendor, { recursive: true });
	const ptFile = join(brokenWinhideVendor, "dist", "platform", "proctable.js");
	const ptBefore = await readFile(ptFile, "utf8");
	const ptBroken = ptBefore.replace('timeout: 10_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true', 'timeout: 10_000, maxBuffer: 32 * 1024 * 1024, brokenWinhide: true');
	assert.notEqual(ptBroken, ptBefore);
	await writeFile(ptFile, ptBroken);
	for (const flags of [["--check"], ["--dry-run"], []]) {
		const broken = runApplicator(brokenWinhideAgent, flags);
		assert.equal(broken.status, 1, `expected broken winhide prerequisite to fail with flags ${JSON.stringify(flags)}`);
		assert.match(broken.stderr, /prerequisite conflict/);
	}
});

test("BUG-001: OsLock lock-loss watchdog, pre-write fstat drift guard, and fence-timeout starter handoff", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { OsLock } = await importPatched("dist/platform/lock.js");
	const { openJournal, readJournalSnapshot, JournalOwnershipError, frameLine } = await importPatched("dist/kernel/journal.js");
	const { main: orchMain } = await importPatched("dist/orchestrator/main.js");
	const { orchLedger, orchLock } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug001-lock-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	// 1. Lock helper death revokes writer authority and prevents stale appends.
	const lockPath = join(home, "test.lock");
	const lock1 = await new OsLock().tryAcquire(lockPath);
	assert.ok(lock1, "first lock acquisition must succeed");
	assert.equal(lock1.alive(), true);
	assert.ok(lock1.pid > 0);
	const contender = await new OsLock().tryAcquire(lockPath);
	assert.equal(contender, null, "contending lock acquisition must fail while held");

	const jPath = join(home, "w.jsonl");
	const journal = await openJournal(jPath, { authority: { alive: () => lock1.alive(), reason: () => "lock helper died" } });
	await journal.append("wf-created", { rid: "r1", origin: "test", cwd: home, revision: 1 });
	const bytesBeforeKill = await readFile(jPath);

	// Kill the lock helper process unexpectedly.
	process.kill(lock1.pid, "SIGKILL");
	await lock1.lost;
	assert.equal(lock1.alive(), false);

	await assert.rejects(
		() => journal.append("ev", { n: 1 }),
		(err) => err instanceof JournalOwnershipError && /authority lost/i.test(err.message),
	);
	assert.deepEqual(await readFile(jPath), bytesBeforeKill, "journal bytes must be untouched after authority loss");
	await journal.close();

	// 2. Active-handle pre-write fstat drift check catches external mutation before writeAt.
	const driftPath = join(home, "drift.jsonl");
	const driftJournal = await openJournal(driftPath);
	await driftJournal.append("wf-created", { rid: "r2", origin: "test", cwd: home, revision: 1 });
	// Simulate an external writer appending a valid line behind the handle's back.
	const existing = await readFile(driftPath, "utf8");
	const externalLine = frameLine(JSON.stringify({ seq: 2, ts: Date.now(), type: "ev", n: 1 }));
	await writeFile(driftPath, existing + externalLine, "utf8");
	const afterExternal = await readFile(driftPath);
	await assert.rejects(
		() => driftJournal.append("ev", { n: 2 }),
		(err) => err instanceof JournalOwnershipError && /Journal changed while open/.test(err.message),
	);
	assert.deepEqual(await readFile(driftPath), afterExternal, "stale writer must never overwrite or interleave");
	await driftJournal.close();

	// 3. Fence-timeout exit releases lock cleanly AFTER writing orchestrator-exit; contender acquires only afterward.
	const handoffHome = join(home, "handoff");
	await mkdir(handoffHome, { recursive: true });
	let lockHeldDuringError = false;
	const fakeExecutor = () => ({
		async recover() {
			return { calls: 0, skipped: 0 };
		},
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
	assert.equal(lockHeldDuringError, true, "lock must stay held during recovery failure");

	// Lock must be released now, and orchLedger must have contiguous CRC-valid orchestrator + orchestrator-exit entries.
	const afterLock = await new OsLock().tryAcquire(orchLock(handoffHome));
	assert.ok(afterLock, "contender must acquire lock after orchestrator exits");
	await afterLock.release();
	const ledgerEntries = readJournalSnapshot(orchLedger(handoffHome));
	assert.ok(ledgerEntries.some((e) => e.type === "orchestrator"));
	assert.ok(ledgerEntries.some((e) => e.type === "orchestrator-exit" && e.reason === "error" && /Fence timeout/.test(e.error)));

	// 4. P0 regression: revoked authority refuses open-time torn-tail truncation, EventLog mutations, EventPump close flush, and Engine recover/intake.
	const { EventLog } = await importPatched("dist/events/log.js");
	const { EventPump } = await importPatched("dist/events/pump.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { eventsLog } = await importPatched("dist/paths.js");
	const tornPath = join(home, "torn-open.jsonl");
	const validLine = frameLine(JSON.stringify({ seq: 1, ts: 1, type: "ev", n: 1 }));
	const tornBytes = Buffer.from(`${validLine}partial`, "utf8");
	await writeFile(tornPath, tornBytes);
	const deadAuthority = { alive: () => false, reason: () => "lock revoked" };
	await assert.rejects(() => openJournal(tornPath, { authority: deadAuthority }), JournalOwnershipError);
	assert.deepEqual(await readFile(tornPath), tornBytes, "revoked open must never truncate a torn journal");

	// EventLog open and append must refuse when authority is revoked; EventPump.close skips final flush when revoked.
	const evHome = join(home, "ev-auth");
	await mkdir(evHome, { recursive: true });
	await assert.rejects(() => EventLog.open(eventsLog(evHome), { authority: deadAuthority }), JournalOwnershipError);
	assert.equal(existsSync(eventsLog(evHome)), false, "revoked EventLog.open must not create events.jsonl");

	let authLive = true;
	const toggleAuth = { alive: () => authLive, reason: () => "lock lost mid-run" };
	const authOrch = await openJournal(orchLedger(evHome), { authority: toggleAuth });
	await authOrch.append("created", { rid: "r-ev", wid: "01MA6AUTH00000000000000001", origin: "main:s1" });
	const authPump = new EventPump({
		home: evHome,
		orch: authOrch,
		store: { workflows: new Map(), quarantined: new Map(), appended: undefined },
		authority: toggleAuth,
		delayMs: 60_000,
	});
	await authPump.open();
	const evBytesBeforeRevoke = await readFile(eventsLog(evHome));
	authLive = false;
	await assert.rejects(() => authPump.emit([{ id: "late", type: "waiting", wid: "w", ts: Date.now() }]), JournalOwnershipError);
	await authPump.close();
	assert.deepEqual(await readFile(eventsLog(evHome)), evBytesBeforeRevoke, "EventPump.close must not flush after authority loss");

	// Engine.recover and Engine.consume fail closed immediately when authority is revoked.
	const revokedEngine = new Engine(
		{ home: evHome, config: {}, orch: authOrch, authority: deadAuthority },
		{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
		{ evaluator: { async start() {}, send() {}, async close() {} } },
	);
	await assert.rejects(() => revokedEngine.recover(), JournalOwnershipError);
	await assert.rejects(() => revokedEngine.consume(), JournalOwnershipError);
	await revokedEngine.close();

	// 5. P0-2 regression: replacePath rechecks beforeRename, EventLog.compact aborts if authority dies mid-compaction, and EventLog.open never clobbers an existing successor file.
	const { replacePath } = await importPatched("dist/kernel/fsx.js");
	const renameSrc = join(home, "rename-src.tmp");
	const renameDst = join(home, "rename-dst.jsonl");
	await writeFile(renameSrc, "old-writer\n", "utf8");
	await writeFile(renameDst, "successor-log\n", "utf8");
	await assert.rejects(
		() =>
			replacePath(renameSrc, renameDst, {
				beforeRename: () => {
					throw new JournalOwnershipError("revoked before rename");
				},
			}),
		JournalOwnershipError,
	);
	assert.equal(await readFile(renameDst, "utf8"), "successor-log\n", "revoked beforeRename must not overwrite destination");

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
		() =>
			openedCompact.log.compact(() => {
				compactAuthLive = false;
				return true;
			}, new Map()),
		JournalOwnershipError,
	);
	assert.deepEqual(await readFile(compactLogPath), bytesBeforeCompact, "revocation mid-compaction must not clobber events.jsonl");
	await openedCompact.log.close();

	// Exclusive-create race: if a successor creates events.jsonl before our brand-new log is published, EventLog.open refuses to clobber it.
	const raceHome = join(home, "exclusive-create-race");
	await mkdir(raceHome, { recursive: true });
	const raceLogPath = eventsLog(raceHome);
	let authCalls = 0;
	const raceAuth = {
		alive: () => {
			authCalls++;
			if (authCalls === 2) {
				// Simulate a successor winning the race right before our link/wx publish step.
				writeFileSync(raceLogPath, "successor-epoch-header\n", "utf8");
			}
			return true;
		},
		reason: () => "race",
	};
	await assert.rejects(() => EventLog.open(raceLogPath, { authority: raceAuth }), JournalOwnershipError);
	assert.equal(await readFile(raceLogPath, "utf8"), "successor-epoch-header\n", "exclusive create must never clobber a successor event log");

	// 6. P1-4 regression: revoking authority during events.open() stops finishRecovery() and never starts evaluator.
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
		{
			evaluator: {
				async start() { evaluatorStartCalled = true; },
				send() {},
				async close() {},
			},
		},
	);
	const origEventsOpen = midEngine.events.open.bind(midEngine.events);
	midEngine.events.open = async () => {
		await origEventsOpen();
		midAuthLive = false;
		midEngine.revokeAuthority();
	};
	await assert.rejects(() => midEngine.recover(), JournalOwnershipError);
	assert.equal(executorRevoked, true, "revokeAuthority must propagate to executor");
	assert.equal(finishRecoveryCalled, false, "revocation during events.open must prevent finishRecovery");
	assert.equal(evaluatorStartCalled, false, "revocation during events.open must prevent evaluator start");
	await midEngine.close();
	await midOrch.close();

	await authOrch.close();
});

test("BUG-001: synthetic interior-damage fixtures (4 backup shapes), per-WID quarantine, and global ledger fail-closed", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { frameLine, openJournal, readJournalSnapshot, forgetJournalSnapshot } = await importPatched("dist/kernel/journal.js");
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { statusView, statusBrief, statusDetail } = await importPatched("dist/orchestrator/snapshot.js");
	const { journalPath, orchLedger } = await importPatched("dist/paths.js");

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
		{ name: "single-bad-interior-frame-plus-suffix", bytes: prefix + "deadbeef {\"seq\":4,\"broken\":true}\n" + validSuffix(6, 6), expectedByte: badOffset },
		{ name: "corrupt-line-with-embedded-crc-valid-ev", bytes: prefix + `00000000 garbage ${nestedEv}\n` + validSuffix(6, 8), expectedByte: badOffset },
		{
			name: "forked-tail-duplicate-crc-valid-seq",
			bytes: prefix + makeEntry(4, "time", { exec: "w@1/k@1#1", active: 100 }) + makeEntry(4, "loss", { exec: "w@1/k@1#1" }) + validSuffix(5, 4),
			expectedByte: badOffset + Buffer.byteLength(makeEntry(4, "time", { exec: "w@1/k@1#1", active: 100 })),
		},
		{ name: "short-7-byte-torn-fragment-before-LF", bytes: prefix + "1234567\n" + validSuffix(6, 5), expectedByte: badOffset },
	];

	for (const shape of shapes) {
		const home = await mkdtemp(join(tmpdir(), `vertebral-dsa-tear-${shape.name}-`));
		t.after(() => rm(home, { recursive: true, force: true }));
		const badWid = "01MA6BAD000000000000000001";
		const goodWid = "01MA6GOOD00000000000000002";

		// Seed damaged journal on disk.
		const badPath = journalPath(home, badWid);
		await mkdir(dirname(badPath), { recursive: true });
		await writeFile(badPath, shape.bytes, "utf8");
		const origHash = sha256(await readFile(badPath));

		// Strict reader must report the exact first bad byte and never accept valid suffix.
		forgetJournalSnapshot(badPath);
		assert.throws(
			() => readJournalSnapshot(badPath),
			(err) => err.message === `Journal corruption at byte ${shape.expectedByte}`,
			`${shape.name}: strict reader must report byte ${shape.expectedByte}`,
		);

		// Seed healthy workflow journal + orchestrator ledger with both create-intents and a conserved slot hold for badWid.
		const goodPath = journalPath(home, goodWid);
		await mkdir(dirname(goodPath), { recursive: true });
		await writeFile(
			goodPath,
			makeEntry(1, "wf-created", { rid: "rid-good", origin: "main:sess1", cwd: home, revision: 1 }) +
				makeEntry(2, "workflow-done", { status: "done", result: "ok" }),
			"utf8",
		);
		const orch = await openJournal(orchLedger(home));
		await orch.append("create-intent", {
			rid: "rid-bad",
			wid: badWid,
			origin: "main:sess1",
			cwd: home,
			pins: { source: "export default () => 'ok';", args: null, agents: [], inputs: {} },
		});
		await orch.append("create-intent", {
			rid: "rid-good",
			wid: goodWid,
			origin: "main:sess1",
			cwd: home,
			pins: { source: "export default () => 'ok';", args: null, agents: [], inputs: {} },
		});
		await orch.append("hold", { pool: "codex", slot: 0, exec: `${badWid}@1/k@1#1` });

		const ledgers = { home, config: {}, orch };
		const stubExecutor = { async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false };
		const stubEvaluator = { async start() {}, send() {}, async close() {} };
		const engine = new Engine(ledgers, stubExecutor, { evaluator: stubEvaluator });
		await engine.store.recover();

		// 1. Damaged WID is quarantined; file is preserved byte-for-byte; healthy WID is materialized.
		assert.ok(engine.store.quarantined.has(badWid), `${shape.name}: bad WID must be quarantined`);
		assert.equal(engine.store.workflows.has(badWid), false);
		assert.equal(engine.store.workflows.has(goodWid), true);
		assert.equal(sha256(await readFile(badPath)), origHash, `${shape.name}: corrupt file must stay byte-identical`);
		const qEntries = orch.entries().filter((e) => e.type === "wf-quarantined" && e.wid === badWid);
		assert.equal(qEntries.length, 1);
		assert.equal(qEntries[0].byte, shape.expectedByte);

		// 2. Engine.decide refuses send/revise/stop/resume on quarantined WID.
		for (const req of [
			{ rid: "s1", kind: "send", body: { to: `${badWid}/k`, kind: "steer", message: "hi" } },
			{ rid: "r1", kind: "revise", body: { wid: badWid, source: "x" } },
			{ rid: "st1", kind: "stop", body: { target: badWid } },
			{ rid: "rs1", kind: "resume", body: { wid: badWid } },
		]) {
			const decision = await engine.decide(req);
			assert.equal(decision.action, "reject");
			assert.match(decision.reason, new RegExp(`^quarantined:${badWid}:`));
		}

		// 3. statusView / statusBrief / statusDetail remain healthy and expose quarantined status.
		const sv = statusView(home);
		const qView = sv.workflows.find((w) => w.wid === badWid);
		const gView = sv.workflows.find((w) => w.wid === goodWid);
		assert.equal(qView?.status, "quarantined");
		assert.equal(qView?.quarantined, true);
		assert.equal(gView?.status, "done");
		const sb = statusBrief(home);
		assert.ok(sb.active.some((w) => w.wid === badWid && w.quarantined === true));
		const sd = statusDetail(home, badWid);
		assert.equal(sd.status, "quarantined");

		// 4. Restarting Store.recover() is idempotent (no duplicate wf-quarantined).
		const store2 = new Store(ledgers);
		await store2.recover();
		assert.equal(orch.entries().filter((e) => e.type === "wf-quarantined" && e.wid === badWid).length, 1);
		await store2.close();

		// 5. Offline repair + restart clears quarantine and appends wf-unquarantined.
		await writeFile(
			badPath,
			makeEntry(1, "wf-created", { rid: "rid-bad", origin: "main:sess1", cwd: home, revision: 1 }) +
				makeEntry(2, "workflow-done", { status: "stopped" }),
			"utf8",
		);
		forgetJournalSnapshot(badPath);
		const store3 = new Store(ledgers);
		await store3.recover();
		assert.equal(store3.quarantined.has(badWid), false);
		assert.equal(store3.workflows.has(badWid), true);
		assert.equal(orch.entries().filter((e) => e.type === "wf-unquarantined" && e.wid === badWid).length, 1);
		await store3.close();

		await engine.close();
		await orch.close();
	}

	// Global orchestrator ledger corruption MUST still fail closed.
	const corruptLedgerHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-bad-ledger-"));
	t.after(() => rm(corruptLedgerHome, { recursive: true, force: true }));
	const lPath = orchLedger(corruptLedgerHome);
	await mkdir(dirname(lPath), { recursive: true });
	const l1 = makeEntry(1, "orchestrator", { version: "1.8.1", pid: 999999 });
	const badLedgerOffset = Buffer.byteLength(l1);
	await writeFile(lPath, l1 + "bad00000 {corrupt}\n" + makeEntry(3, "orchestrator-exit", { pid: 999999, reason: "idle" }), "utf8");
	await assert.rejects(
		() => openJournal(lPath),
		(err) => err.message === `Journal corruption at byte ${badLedgerOffset}`,
	);
	const svCorrupt = statusView(corruptLedgerHome);
	assert.match(svCorrupt.orchestratorError?.error ?? "", new RegExp(`orchestrator ledger corrupt at byte ${badLedgerOffset}`));
});

test("BUG-002: cross-journal orphan-hold reconciliation, quarantine hold conservation, and idempotent admission", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { default: createExecutor } = await importPatched("dist/orchestrator/executor/index.js");
	const { serialContainment } = await importPatched("dist/orchestrator/executor/sweep.js");
	const { emptyLedger, foldLedger, holdings } = await importPatched("dist/orchestrator/ledger.js");
	const { journalPath, orchLedger } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug002-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	const wid = "01MA6SLOT00000000000000001";
	const qWid = "01MA6QUAR00000000000000002";
	const orphanExec = `${wid}@1/doc@1#1`;
	const quarExec = `${qWid}@1/doc@1#1`;

	const orch = await openJournal(orchLedger(home));
	// Seed ledger with holds for orphanExec (truncated out of worker journal) and quarExec (quarantined WID).
	await orch.append("hold", { pool: "memory", slot: 0, exec: orphanExec });
	await orch.append("hold", { pool: "codex", slot: 0, exec: orphanExec });
	await orch.append("wf-quarantined", { wid: qWid, byte: 100, size: 500, reason: "Journal corruption at byte 100" });
	await orch.append("hold", { pool: "memory", slot: 1, exec: quarExec });
	await orch.append("hold", { pool: "codex", slot: 1, exec: quarExec });

	const wfJournal = await openJournal(journalPath(home, wid));
	await wfJournal.append("wf-created", { rid: "r1", origin: "main:s1", cwd: home, revision: 1 });
	await wfJournal.append("call", { pos: 0, key: "doc", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fp" });
	// Notice: NO JT.exec for orphanExec in wfJournal (simulating truncation before #1).

	// Case A: When orphan fence fails (timeout), recovery keeps the hold and marks exec failing.
	const failingTable = {
		async list() {
			throw new Error("Fence timeout: synthetic orphan stuck");
		},
	};
	const execFail = createExecutor(
		{ home, config: { providers: { codex: { slots: 2 } } }, orch },
		{ containment: serialContainment(failingTable), sweepMs: 60_000 },
	);
	await execFail.recover(wid, wfJournal, { batch: true });
	await execFail.finishRecovery();
	let held = holdings(foldLedger(emptyLedger(), orch.entries()));
	assert.equal(held.filter((h) => h.exec === orphanExec).length, 2, "failed orphan fence must NOT release holds");
	assert.equal(held.filter((h) => h.exec === quarExec).length, 2, "quarantined WID holds must stay conserved");
	await execFail.shutdown();

	// Case B: When orphan fence succeeds (empty live table), recovery fences + releases orphanExec while keeping quarExec.
	const cleanTable = { async list() { return []; } };
	const execClean = createExecutor(
		{ home, config: { providers: { codex: { slots: 2 } } }, orch },
		{ containment: serialContainment(cleanTable), sweepMs: 60_000 },
	);
	await execClean.recover(wid, wfJournal, { batch: true });
	await execClean.finishRecovery();
	held = holdings(foldLedger(emptyLedger(), orch.entries()));
	assert.equal(held.filter((h) => h.exec === orphanExec).length, 0, "reconciled orphan holds must be released");
	assert.equal(held.filter((h) => h.exec === quarExec).length, 2, "quarantined WID holds must STILL stay conserved");
	assert.ok(wfJournal.entries().some((e) => e.type === "fenced" && e.exec === orphanExec));
	await execClean.shutdown();

	// Case C: Single-hold-per-(pool, exec) + own-hold-aware local admission under maxRunning:1 + maxWipPerOrigin:1.
	const localHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-local-ownhold-"));
	t.after(() => rm(localHome, { recursive: true, force: true }));
	const localOrch = await openJournal(orchLedger(localHome));
	const dupWid = "01MA6DUP000000000000000003";
	await localOrch.append("created", { rid: "r3", wid: dupWid, origin: "main:s1" });
	const dupJournal = await openJournal(journalPath(localHome, dupWid));
	await dupJournal.append("wf-created", { rid: "r3", origin: "main:s1", cwd: localHome, revision: 1 });
	let localSpawned = false;
	const localContainment = {
		async scan() { return new Map(); },
		async fence() {},
		async spawn() {
			localSpawned = true;
			throw Object.assign(new Error("stop-after-local-admit"), { code: "EFAULT" });
		},
	};
	const execDup = createExecutor(
		{ home: localHome, config: { providers: { codex: { slots: 1 } }, defaultModel: "codex/gpt-5", maxRunning: 1, maxWipPerOrigin: 1 }, orch: localOrch },
		{ containment: localContainment, sweepMs: 60_000, memory: async () => 16_000, pi: join(localHome, "nonexistent-pi-binary") },
	);
	dupJournal.onAppend = () => {
		const last = dupJournal.entries().at(-1);
		if (last?.type === "exec") {
			void localOrch.append("hold", { pool: "memory", slot: 0, exec: last.exec });
			void localOrch.append("hold", { pool: "codex", slot: 0, exec: last.exec });
		}
	};
	const localRes = await execDup.run({
		wid: dupWid,
		widRev: `${dupWid}@1`,
		key: "k",
		gen: 1,
		callId: `${dupWid}@1/k@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: localHome,
		journal: dupJournal,
	});
	assert.equal(localSpawned, true, "local admission must not self-deadlock on own maxRunning:1/maxWipPerOrigin:1 hold");
	assert.equal(localRes.status, "failed");
	const dupExec = dupJournal.entries().find((e) => e.type === "exec")?.exec;
	assert.ok(dupExec);
	const dupHolds = localOrch.entries().filter((e) => e.type === "hold" && e.exec === dupExec);
	assert.equal(dupHolds.filter((e) => e.pool === "codex").length, 1, "codex hold must never be duplicated for the same exec");
	assert.equal(dupHolds.filter((e) => e.pool === "memory").length, 1, "memory hold must never be duplicated for the same exec");
	await execDup.shutdown();
	await dupJournal.close();
	await localOrch.close();

	// Case C1 (P0 #1 regression): Orphan reconciliation reserves reconciled epoch #1.1 durably so new worker gets #1.2 and MUST run its own retirement fence!
	const orphanEpochWid = "01MA6EP0000000000000000004";
	const orphanEpochExec = `${orphanEpochWid}@1/k@1#1.1`;
	await orch.append("hold", { pool: "memory", slot: 0, exec: orphanEpochExec });
	await orch.append("hold", { pool: "codex", slot: 0, exec: orphanEpochExec });
	const epJournal = await openJournal(journalPath(home, orphanEpochWid));
	await epJournal.append("wf-created", { rid: "r4", origin: "main:s1", cwd: home, revision: 1 });
	await epJournal.append("call", { pos: 0, key: "k", gen: 1, spec: { agent: "a", task: "t" }, fingerprint: "fp4" });
	const fencedIds = [];
	const trackingContainment = {
		async scan() { return new Map(); },
		async fence(execId) { fencedIds.push(execId); },
		async spawn() { throw Object.assign(new Error("synthetic fatal spawn"), { code: "EFAULT" }); },
	};
	const execEp = createExecutor(
		{ home, config: { providers: { codex: { slots: 2 } }, defaultModel: "codex/gpt-5" }, orch },
		{ containment: trackingContainment, sweepMs: 60_000, memory: async () => 16_000, pi: join(home, "nonexistent-pi-binary") },
	);
	await execEp.recover(orphanEpochWid, epJournal, { batch: true });
	await execEp.finishRecovery();
	assert.ok(fencedIds.includes(orphanEpochExec), "orphan #1.1 must be fenced during recovery");
	const epTicket = {
		wid: orphanEpochWid,
		widRev: `${orphanEpochWid}@1`,
		key: "k",
		gen: 1,
		callId: `${orphanEpochWid}@1/k@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: home,
		journal: epJournal,
	};
	const epResult = await execEp.run(epTicket);
	assert.equal(epResult.status, "failed");
	const allocatedExec = epJournal.entries().find((e) => e.type === "exec")?.exec;
	assert.equal(allocatedExec, `${orphanEpochWid}@1/k@1#1.2`, "new worker must allocate strictly newer epoch #1.2, never reuse orphan-fenced #1.1");
	assert.ok(fencedIds.includes(`${orphanEpochWid}@1/k@1#1.2`), "new worker #1.2 must execute its own retirement fence");
	await execEp.shutdown();
	await epJournal.close();

	// Case C2 (P1 #1 regression): Timed-out orphan fence on a LOADED workflow journal retries on sweep and releases holds once healthy.
	const retryWid = "01MA6RET000000000000000005";
	const retryExec = `${retryWid}@1/k@1#1.1`;
	await orch.append("hold", { pool: "memory", slot: 0, exec: retryExec });
	await orch.append("hold", { pool: "codex", slot: 0, exec: retryExec });
	const retryJournal = await openJournal(journalPath(home, retryWid));
	await retryJournal.append("wf-created", { rid: "r5", origin: "main:s1", cwd: home, revision: 1 });
	let orphanRetryFail = true;
	const retryTable = {
		async list() {
			if (orphanRetryFail) throw new Error("Fence timeout: synthetic loaded orphan stuck");
			return [];
		},
	};
	const execRetry = createExecutor(
		{ home, config: { providers: { codex: { slots: 2 } } }, orch },
		{ containment: serialContainment(retryTable), sweepMs: 40 },
	);
	t.after(() => execRetry.shutdown());
	await execRetry.recover(retryWid, retryJournal, { batch: true });
	await execRetry.finishRecovery();
	assert.equal(holdings(foldLedger(emptyLedger(), orch.entries())).filter((h) => h.exec === retryExec).length, 2, "failed loaded orphan must remain held");
	orphanRetryFail = false;
	await waitUntil(
		() => holdings(foldLedger(emptyLedger(), orch.entries())).filter((h) => h.exec === retryExec).length === 0,
		3000,
		20,
		"loaded-journal failed orphan to be retried and released by sweep",
	);
	assert.ok(retryJournal.entries().some((e) => e.type === "fenced" && e.exec === retryExec));
	assert.ok(retryJournal.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${retryExec}`));
	await execRetry.shutdown();
	await retryJournal.close();

	// Case C3 (P1 #5 regression): Own-hold-aware admission under maxRunning:1 + maxWipPerOrigin:1 on external router phase1/phase3 paths.
	const routerWid = "01MA6RTR000000000000000006";
	const routerHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-router-ownhold-"));
	t.after(() => rm(routerHome, { recursive: true, force: true }));
	const routerOrch = await openJournal(orchLedger(routerHome));
	await routerOrch.append("created", { rid: "rr1", wid: routerWid, origin: "main:s1" });
	const routerJournal = await openJournal(journalPath(routerHome, routerWid));
	await routerJournal.append("wf-created", { rid: "rr1", origin: "main:s1", cwd: routerHome, revision: 1 });
	const routerScript = join(routerHome, "router.mjs");
	await writeFile(
		routerScript,
		'process.stdout.write(JSON.stringify({ action: "proceed", model: "codex/gpt-5" }) + "\\n");\n',
		"utf8",
	);
	let routerSpawned = false;
	const routerContainment = {
		async scan() { return new Map(); },
		async fence() {},
		async spawn() {
			routerSpawned = true;
			throw Object.assign(new Error("stop-after-admit"), { code: "EFAULT" });
		},
	};
	const execRouter = createExecutor(
		{
			home: routerHome,
			config: {
				maxRunning: 1,
				maxWipPerOrigin: 1,
				providers: { codex: { slots: 1 } },
				router: { command: [process.execPath, routerScript], holdProviderSlots: true, onError: "fail" },
			},
			orch: routerOrch,
		},
		{ containment: routerContainment, sweepMs: 60_000, memory: async () => 16_000, pi: join(routerHome, "nonexistent-pi") },
	);
	// Seed own hold right after JT.exec is appended (before router phase1/phase3) to verify phase1 + phase3 own-hold-aware checks.
	routerJournal.onAppend = () => {
		const last = routerJournal.entries().at(-1);
		if (last?.type === "exec") {
			void routerOrch.append("hold", { pool: "memory", slot: 0, exec: last.exec });
			void routerOrch.append("hold", { pool: "codex", slot: 0, exec: last.exec });
		}
	};
	const rRes = await execRouter.run({
		wid: routerWid,
		widRev: `${routerWid}@1`,
		key: "k",
		gen: 1,
		callId: `${routerWid}@1/k@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: routerHome,
		journal: routerJournal,
	});
	assert.equal(routerSpawned, true, "router phase1 and phase3 must not self-deadlock on own maxRunning:1/maxWipPerOrigin:1 hold");
	assert.equal(rRes.status, "failed");
	const rExec = routerJournal.entries().find((e) => e.type === "exec")?.exec;
	assert.ok(rExec);
	const rHolds = routerOrch.entries().filter((e) => e.type === "hold" && e.exec === rExec);
	assert.equal(rHolds.filter((e) => e.pool === "memory").length, 1, "memory hold must not be duplicated on router admission");
	assert.equal(rHolds.filter((e) => e.pool === "codex").length, 1, "provider hold must not be duplicated on router admission");
	await execRouter.shutdown();
	await routerJournal.close();
	await routerOrch.close();

	// Case D (P1 #2 + P0-3 regressions): Quarantined writer hold makes healthy writer wait cleanly, and prune verifies BOTH agent and command-only writer retirement.
	const wHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-quar-writer-"));
	t.after(() => rm(wHome, { recursive: true, force: true }));
	const qWriterWid = "01MA6QWR000000000000000007";
	const hWriterWid = "01MA6HWR000000000000000008";
	const sharedCwd = join(wHome, "repo");
	await mkdir(sharedCwd, { recursive: true });
	const qPath = journalPath(wHome, qWriterWid);
	await mkdir(dirname(qPath), { recursive: true });
	await writeFile(qPath, "deadbeef {corrupt}\n00000000 {\"seq\":2}\n", "utf8");
	const wOrch = await openJournal(orchLedger(wHome));
	await wOrch.append("create-intent", {
		rid: "rqw",
		wid: qWriterWid,
		origin: "main:s1",
		cwd: sharedCwd,
		pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} },
	});
	await wOrch.append("hold", { pool: "codex", slot: 0, exec: `${qWriterWid}@1/k@1#1.1` });
	await wOrch.append("writer-hold", { root: sharedCwd, call: `${qWriterWid}@1/k@1` });
	const hJournal = await openJournal(journalPath(wHome, hWriterWid));
	await hJournal.append("wf-created", { rid: "rhw", origin: "main:s1", cwd: sharedCwd, revision: 1 });
	let qFenceFail = true;
	const qContainment = {
		async scan() { return new Map(); },
		async fence() {
			if (qFenceFail) throw new Error("Fence timeout: quarantined writer still alive");
		},
		async spawn() { throw Object.assign(new Error("spawn-reached"), { code: "EFAULT" }); },
	};
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const wExec = createExecutor(
		{ home: wHome, config: { providers: { codex: { slots: 2 } }, defaultModel: "codex/gpt-5", writerLock: "queue" }, orch: wOrch },
		{ containment: qContainment, sweepMs: 60_000, memory: async () => 16_000, pi: join(wHome, "nonexistent-pi") },
	);
	const wEngine = new Engine({ home: wHome, config: {}, orch: wOrch }, wExec, { evaluator: { async start() {}, send() {}, async close() {} } });
	await wEngine.store.recover();
	assert.ok(wEngine.store.quarantined.has(qWriterWid));

	// Launch a healthy writer in the same cwd: it must record writer-wait (not seal failed with Journal corruption!).
	const hRun = wExec.run({
		wid: hWriterWid,
		widRev: `${hWriterWid}@1`,
		key: "h",
		gen: 1,
		callId: `${hWriterWid}@1/h@1`,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: true },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: sharedCwd,
		journal: hJournal,
	}).catch(() => {});
	await waitUntil(
		() => hJournal.entries().some((e) => e.type === "writer-wait"),
		3000,
		15,
		"healthy writer to wait on quarantined owner without throwing Journal corruption",
	);
	assert.equal(hJournal.entries().some((e) => e.type === "sealed"), false, "healthy writer must not fail on quarantined owner's corrupt journal");

	// Prune of quarantined WID while fence fails MUST reject with fence-failed and preserve journal + writer hold!
	const pruneDenied = await wEngine.decide({ rid: "prune-q-1", kind: "prune", body: { wid: qWriterWid } });
	assert.deepEqual(pruneDenied, { action: "reject", reason: "fence-failed" });
	assert.equal(existsSync(qPath), true, "failed quarantined prune must preserve corrupt journal evidence");

	// Once retirement fence succeeds, prune applies, releases writer hold, and healthy writer acquires the writer lock!
	qFenceFail = false;
	const pruneOk = await wEngine.decide({ rid: "prune-q-2", kind: "prune", body: { wid: qWriterWid } });
	assert.deepEqual(pruneOk, { action: "apply" });
	await waitUntil(
		() => hJournal.entries().some((e) => e.type === "writer-acquired"),
		3000,
		15,
		"healthy writer to acquire writer lock after verified quarantined prune",
	);
	await wExec.shutdown();
	await hRun;
	await wEngine.close();
	await hJournal.close();
	await wOrch.close();

	// Case D2 (P0-3 regression): Command-only quarantined writer (ZERO agent slot holds!) must fence command attempts before releasing writer-hold or pruning.
	const cmdHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-quar-cmd-"));
	t.after(() => rm(cmdHome, { recursive: true, force: true }));
	const qCmdWid = "01MA6QCM000000000000000009";
	const qCmdCall = `${qCmdWid}@1/build@1`;
	const cmdCwd = join(cmdHome, "repo");
	await mkdir(cmdCwd, { recursive: true });
	const qCmdPath = journalPath(cmdHome, qCmdWid);
	await mkdir(dirname(qCmdPath), { recursive: true });
	await writeFile(qCmdPath, "deadbeef {corrupt}\n00000000 {\"seq\":2}\n", "utf8");
	const cmdOrch = await openJournal(orchLedger(cmdHome));
	await cmdOrch.append("create-intent", {
		rid: "rcmd",
		wid: qCmdWid,
		origin: "main:s1",
		cwd: cmdCwd,
		pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} },
	});
	// ONLY a writer-hold (no agent `hold` entry at all).
	await cmdOrch.append("writer-hold", { root: cmdCwd, call: qCmdCall });
	let cmdFenceFail = true;
	const cmdFencedIds = [];
	const cmdContainment = {
		async scan() { return new Map(); },
		async fence(id) {
			cmdFencedIds.push(id);
			if (cmdFenceFail) throw new Error(`Fence timeout: command ${id} still running`);
		},
	};
	const cmdExec = createExecutor(
		{ home: cmdHome, config: { writerLock: "queue" }, orch: cmdOrch },
		{ containment: cmdContainment, sweepMs: 60_000 },
	);
	const cmdEngine = new Engine({ home: cmdHome, config: {}, orch: cmdOrch }, cmdExec, { evaluator: { async start() {}, send() {}, async close() {} } });
	await cmdEngine.store.recover();
	assert.ok(cmdEngine.store.quarantined.has(qCmdWid));
	const cmdPruneFail = await cmdEngine.decide({ rid: "pcmd-1", kind: "prune", body: { wid: qCmdWid } });
	assert.deepEqual(cmdPruneFail, { action: "reject", reason: "fence-failed" });
	assert.ok(cmdFencedIds.includes(`command:${qCmdCall}#1`), "command-only quarantined writer must fence command attempt #1");
	assert.equal(existsSync(qCmdPath), true, "failed command retirement must preserve corrupt journal");
	assert.equal(foldLedger(emptyLedger(), cmdOrch.entries()).writers.get(cmdCwd)?.call, qCmdCall, "writer hold must remain until command retirement is proved");
	cmdFenceFail = false;
	const cmdPruneOk = await cmdEngine.decide({ rid: "pcmd-2", kind: "prune", body: { wid: qCmdWid } });
	assert.deepEqual(cmdPruneOk, { action: "apply" });
	assert.equal(foldLedger(emptyLedger(), cmdOrch.entries()).writers.has(cmdCwd), false, "writer hold released after verified command retirement");
	await cmdExec.shutdown();
	await cmdEngine.close();
	await cmdOrch.close();

	// Case E (P0-1 + P1-7 regressions): Failed orphan fence parks the CALL even with spare slots, and orphan retry runs independently of a failing observer scan.
	const parkHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-park-orphan-"));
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
	// Seed a second journal with a fenced entry so ordinary sweepExecutions invokes containment.scan() and fails.
	const otherWid = "01MA6OTH000000000000000011";
	const otherJournal = await openJournal(journalPath(parkHome, otherWid));
	await otherJournal.append("wf-created", { rid: "ro1", origin: "main:s1", cwd: parkHome, revision: 1 });
	await otherJournal.append("fenced", { exec: `${otherWid}@1/k@1#1.1` });

	let parkFenceFail = true;
	let parkSpawned = false;
	let observerScanCalls = 0;
	const parkContainment = {
		async scan() {
			observerScanCalls++;
			throw new Error("ordinary observer scan failed");
		},
		async fence(execId) {
			if (execId === pOrphanExec && parkFenceFail)
				throw new Error("Fence timeout: orphan #1.1 still alive");
		},
		async spawn() {
			parkSpawned = true;
			throw Object.assign(new Error("stop-after-park-release"), { code: "EFAULT" });
		},
	};
	// Plenty of spare capacity (slots: 4, maxRunning: 4), yet #1.2 must NOT launch while orphan #1.1 is failing!
	const pExec = createExecutor(
		{ home: parkHome, config: { providers: { codex: { slots: 4 } }, maxRunning: 4, defaultModel: "codex/gpt-5", k: { trackerMs: 30 } }, orch: pOrch },
		{ containment: parkContainment, sweepMs: 40, memory: async () => 16_000, pi: join(parkHome, "nonexistent-pi") },
	);
	t.after(() => pExec.shutdown());
	await pExec.recover(otherWid, otherJournal, { batch: true });
	await pExec.recover(pWid, pJournal, { batch: true });
	await pExec.finishRecovery();

	const pRun = pExec.run({
		wid: pWid,
		widRev: `${pWid}@1`,
		key: "k",
		gen: 1,
		callId: pCall,
		spec: { agent: "a", task: "t", model: "codex/gpt-5", writer: false },
		agent: { name: "a", description: "", body: "", sourcePath: "", source: "project", systemPromptMode: "append", inheritProjectContext: false, inheritSkills: false },
		cwd: parkHome,
		journal: pJournal,
	});
	// Wait for at least two failed ordinary observer sweeps while orphan #1.1 is still failing.
	await waitUntil(() => observerScanCalls >= 2, 3000, 15, "two failed ordinary observer scans while call stays parked");
	assert.equal(parkSpawned, false, "call must stay parked with spare capacity while orphan #1.1 fence is failing");
	assert.equal(pJournal.entries().some((e) => e.type === "exec"), false, "no new #1.2 exec may be allocated while orphan #1.1 is failing");

	// Allow fresh orphan fence to succeed even though ordinary observer scan() STILL throws on every tick (P1-7)!
	parkFenceFail = false;
	const pResult = await pRun;
	assert.equal(parkSpawned, true, "parked call must wake and launch #1.2 after independent orphan retry frees #1.1");
	assert.equal(pResult.status, "failed");
	assert.equal(pJournal.entries().find((e) => e.type === "exec")?.exec, `${pCall}#1.2`);
	assert.equal(holdings(foldLedger(emptyLedger(), pOrch.entries())).filter((h) => h.exec === pOrphanExec).length, 0);
	await pExec.shutdown();
	await otherJournal.close();
	await pJournal.close();
	await pOrch.close();

	await wfJournal.close();
	await orch.close();
});

test("BUG-005: stalled observer scan bypassed by fresh fence scan, 0-scan fail-closed retry, PID reuse safety, and sweep-during-shutdown guard", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { ProcessTable } = await importPatched("dist/platform/proctable.js");
	const { Containment } = await importPatched("dist/platform/containment.js");
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { sweepExecutions, recordFenceFailure, resolveFenceAttention } = await importPatched("dist/orchestrator/executor/sweep.js");

	// 1. Stalled prior non-fresh observer scan MUST NOT block a `{ fresh: true }` fence scan.
	let callCount = 0;
	let releaseHungObserver;
	const table = new ProcessTable({
		platform: "win32",
		winRows: async () => {
			callCount++;
			if (callCount === 1) {
				// Observer scan stalls indefinitely.
				await new Promise((resolve) => {
					releaseHungObserver = resolve;
				});
				return [];
			}
			// Fresh fence scan returns immediately.
			return [];
		},
	});
	const containment = new Containment(table, { platform: "win32", fenceTimeoutMs: 1500 });
	const observerPromise = table.list(new Set(["exec-a"]), { maxAgeMs: 1000 });
	const started = performance.now();
	await containment.fence("exec-a", []);
	const elapsed = performance.now() - started;
	assert.ok(elapsed < 1000, `fresh fence scan should bypass stalled observer scan (took ${Math.round(elapsed)} ms)`);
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
	const tmp = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug005-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));
	const j = await openJournal(join(tmp, "wf.jsonl"));
	const execId = "w1@1/k@1#1";
	await j.append("exec", { call: "w1@1/k@1", exec: execId });

	await assert.rejects(() => flakeyContainment.fence(execId, []), /Fence timeout: .*0 scan\(s\) completed/);
	await recordFenceFailure(j, execId, "w1@1/k@1", new Error("Fence timeout: synthetic"));
	assert.equal(j.entries().some((e) => e.type === "fenced" && e.exec === execId), false, "must never write fenced on timeout");
	assert.ok(j.entries().some((e) => e.type === "fence-failed" && e.exec === execId));

	// Now allow fresh scans to succeed -> sweep fences and resolves attention.
	failFresh = false;
	let sweptCalled = false;
	await sweepExecutions([j], flakeyContainment, {
		failing: (id) => id === execId,
		fenced: async (journal, id) => {
			sweptCalled = true;
			await journal.append("fenced", { exec: id });
			await resolveFenceAttention(journal, id);
		},
	});
	assert.equal(sweptCalled, true);
	assert.ok(j.entries().some((e) => e.type === "fenced" && e.exec === execId));
	assert.ok(j.entries().some((e) => e.type === "attention-resolved" && e.id === `fence:${execId}`));

	// 3. PID reuse safety: live PID with different creation ticks is NOT killed.
	let killInvoked = false;
	const reuseTable = new ProcessTable({
		platform: "win32",
		winRows: async () => [{ pid: 4242, ppid: 1, start: "639000000000000000", command: "unrelated.exe" }],
	});
	const reuseContainment = new Containment(reuseTable, {
		platform: "win32",
		fenceTimeoutMs: 500,
		killWindows: async () => {
			killInvoked = true;
		},
	});
	await reuseContainment.fence("exec-reuse", [{ pid: 4242, ppid: 1, start: "638000000000000000" }]);
	assert.equal(killInvoked, false, "recycled PID with different creation ticks must never be killed");

	// 4. Shutdown-during-sweep guard: closing journal mid-scan produces zero Journal closed errors.
	const j2 = await openJournal(join(tmp, "wf2.jsonl"));
	await j2.append("exec", { call: "w2@1/k@1", exec: "w2@1/k@1#1" });
	await j2.append("fence-failed", { exec: "w2@1/k@1#1", error: "Fence timeout" });
	let resumeScan;
	const slowScanContainment = {
		async scan() {
			await new Promise((resolve) => {
				resumeScan = resolve;
			});
			return new Map([["w2@1/k@1#1", []]]);
		},
		async fence() {},
	};
	let hookError;
	const sweepPromise = sweepExecutions([j2], slowScanContainment, {
		isClosed: () => j2.closed,
		fenced: async (journal, id) => {
			await journal.append("fenced", { exec: id });
		},
		failed: async (journal, id, call, err) => {
			await recordFenceFailure(journal, id, call, err);
		},
	}).catch((err) => {
		hookError = err;
	});
	await waitUntil(() => Boolean(resumeScan), 2000, 10, "slow scan to start");
	await j2.close();
	resumeScan?.();
	await sweepPromise;
	assert.equal(hookError, undefined, `closing journal mid-sweep must not throw: ${hookError}`);

	// 5. P2 regression: fenceAgent beforeKill async diagnostic callback must not throw Journal closed after journal closes.
	const { fenceAgent } = await importPatched("dist/orchestrator/executor/ended.js");
	const j3 = await openJournal(join(tmp, "wf3.jsonl"));
	await j3.append("tracked", { exec: "w3@1/k@1#1.1", pid: 1001, start: "639000000000000000", child: true });
	let releaseReadCmd;
	let readStarted = false;
	const barrierContainment = {
		async fence(_exec, _tracked, opts) {
			await opts.beforeKill(
				[
					{ pid: 1001, ppid: 1, start: "639000000000000000" },
					{ pid: 1002, ppid: 1001, start: "639000000000000010" },
				],
				new AbortController().signal,
			);
		},
	};
	const fenceAgentPromise = fenceAgent(
		barrierContainment,
		j3,
		"w3@1/k@1#1.1",
		[],
		undefined,
		{
			readCommand: async () => {
				readStarted = true;
				await new Promise((r) => {
					releaseReadCmd = r;
				});
				return "child-helper.exe";
			},
		},
	);
	await waitUntil(() => readStarted, 2000, 10, "beforeKill readCommand to start");
	await j3.close();
	releaseReadCmd?.();
	await fenceAgentPromise;
	assert.equal(j3.entries().some((e) => e.type === "ended"), false, "closed journal must not receive late ended diagnostic");

	await j.close();
});

test("BUG-006: derived event-log interior CRC failover (open + compaction) and quarantine-safe backfill", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { openJournal, frameLine } = await importPatched("dist/kernel/journal.js");
	const { EventLog, readPage, LogCorrupt } = await importPatched("dist/events/log.js");
	const { EventPump } = await importPatched("dist/events/pump.js");
	const { eventsLog, journalPath, orchLedger } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug006-"));
	t.after(() => rm(home, { recursive: true, force: true }));

	const wid = "01MA6EV0000000000000000001";
	const qWid = "01MA6EVQ000000000000000002";
	const orch = await openJournal(orchLedger(home));
	await orch.append("created", { rid: "r1", wid, origin: "main:s1" });
	const wfJournal = await openJournal(journalPath(home, wid));
	await wfJournal.append("wf-created", { rid: "r1", origin: "main:s1", cwd: home, revision: 1 });
	await wfJournal.append("workflow-done", { status: "done", result: "ok" });
	const wfHashBefore = sha256(await readFile(journalPath(home, wid)));

	const store = {
		workflows: new Map([[wid, { wid, journal: wfJournal }]]),
		quarantined: new Map([[qWid, { wid: qWid, byte: 50, size: 200, reason: "Journal corruption at byte 50" }]]),
		appended: undefined,
	};

	// 1. Seed events.jsonl with interior CRC corruption before trailing valid lines.
	const oldEpoch = "0deb2a66e558d958";
	const logPath = eventsLog(home);
	const corruptContent =
		frameLine(JSON.stringify({ k: "log", v: 1, epoch: oldEpoch, dropped: 0 })) +
		frameLine(JSON.stringify({ k: "ev", seq: 1, at: Date.now() - 5000, e: { id: "e1", type: "submitted", wid, ts: Date.now() - 5000 } })) +
		"deadbeef {\"k\":\"ev\",\"seq\":2,\"broken\":true}\n" +
		frameLine(JSON.stringify({ k: "ev", seq: 3, at: Date.now(), e: { id: "e3", type: "done", wid, ts: Date.now() } }));
	await writeFile(logPath, corruptContent, "utf8");
	const corruptHash = sha256(Buffer.from(corruptContent, "utf8"));

	const pump = new EventPump({ home, orch, store, delayMs: 10 });
	await pump.open();
	await pump.flush();

	// Original corrupt file must be archived verbatim; new epoch created; worker journal untouched.
	const archived = readdirSync(home).filter((n) => n.startsWith("events.jsonl.corrupt-"));
	assert.equal(archived.length, 1, "corrupt events.jsonl must be archived");
	assert.equal(sha256(await readFile(join(home, archived[0]))), corruptHash);
	assert.ok(pump.head && pump.head.epoch !== oldEpoch, "new epoch must differ from corrupt epoch");
	assert.equal(sha256(await readFile(journalPath(home, wid))), wfHashBefore, "worker journal must be byte-identical");

	// Reading with old-epoch cursor detects epoch change; reading new epoch returns backfilled events.
	const page = readPage(logPath, 0, 100);
	assert.ok(page && page.epoch === pump.head.epoch);
	assert.notEqual(page.epoch, oldEpoch);
	assert.ok(page.events.some((e) => e.wid === wid));

	// 2. Runtime interior corruption during EventLog.compact() MUST fail closed (never silently drop corrupt line).
	const compactHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug006-compact-"));
	t.after(() => rm(compactHome, { recursive: true, force: true }));
	const cLogPath = eventsLog(compactHome);
	const { log } = await EventLog.open(cLogPath);
	await log.append([
		{ id: "a1", type: "submitted", wid, ts: Date.now() - 10_000 },
		{ id: "a2", type: "done", wid, ts: Date.now() - 10_000 },
	]);
	// Mutate an interior line byte inside committed length while keeping total length identical.
	const raw = Buffer.from(await readFile(cLogPath));
	const firstNl = raw.indexOf(10);
	const secondNl = raw.indexOf(10, firstNl + 1);
	assert.ok(firstNl > 0 && secondNl > firstNl + 10);
	raw[firstNl + 1] = raw[firstNl + 1] === 0x30 ? 0x31 : 0x30; // flip one CRC hex digit
	await writeFile(cLogPath, raw);
	await assert.rejects(() => log.compact(() => true, new Map()), LogCorrupt);
	assert.equal(log.broken, true, "EventLog must mark itself broken on interior corruption during compact");
	await log.close();

	// 3. P1 #4 regression: EventPump.flush() MUST reject on compaction epoch-replacement failover before backfill completes (protecting prune).
	const flushHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug006-flush-"));
	t.after(() => rm(flushHome, { recursive: true, force: true }));
	const fWid = "01MA6FL0000000000000000001";
	const fOrch = await openJournal(orchLedger(flushHome));
	await fOrch.append("created", { rid: "rf1", wid: fWid, origin: "main:s1" });
	const fWf = await openJournal(journalPath(flushHome, fWid));
	await fWf.append("wf-created", { rid: "rf1", origin: "main:s1", cwd: flushHome, revision: 1 });
	await fWf.append("workflow-done", { status: "done", result: "ok" });
	const fStore = { workflows: new Map([[fWid, { wid: fWid, journal: fWf }]]), quarantined: new Map(), appended: undefined };
	const fPump = new EventPump({ home: flushHome, orch: fOrch, store: fStore, delayMs: 60_000, retentionMs: () => 60_000 });
	await fPump.open();
	await fPump.flush();
	const epochBeforeFailover = fPump.head.epoch;
	// Corrupt an interior byte of the live events.jsonl and force compaction on next flush().
	const fLogPath = eventsLog(flushHome);
	const fRaw = Buffer.from(await readFile(fLogPath));
	const fNl1 = fRaw.indexOf(10);
	fRaw[fNl1 + 1] = fRaw[fNl1 + 1] === 0x30 ? 0x31 : 0x30;
	await writeFile(fLogPath, fRaw);
	fPump.compactedAt = 0;
	await assert.rejects(() => fPump.flush(), /event log replaced by a new epoch/);
	assert.notEqual(fPump.head.epoch, epochBeforeFailover, "failover must switch to a new epoch");
	// Next flush completes backfill on the new epoch cleanly.
	await fPump.flush();
	const fPage = readPage(fLogPath, 0, 100);
	assert.equal(fPage.epoch, fPump.head.epoch);
	assert.ok(fPage.events.some((e) => e.wid === fWid), "healthy workflow must be backfilled on new epoch");

	// 3b. P1-5 regression: starting compact() OR flush() when writer is ALREADY broken must still reject before backfill (never swallow epoch replacement).
	const brokenEpochBeforeCompact = fPump.head.epoch;
	const fRaw2 = Buffer.from(await readFile(fLogPath));
	const fNl2 = fRaw2.indexOf(10);
	fRaw2[fNl2 + 1] = fRaw2[fNl2 + 1] === 0x30 ? 0x31 : 0x30;
	await writeFile(fLogPath, fRaw2);
	fPump.log.failed = new Error("already-broken-before-compact");
	await assert.rejects(() => fPump.compact(), /event log replaced by a new epoch/);
	assert.notEqual(fPump.head.epoch, brokenEpochBeforeCompact);
	await fPump.flush();
	const fPage2 = readPage(fLogPath, 0, 100);
	assert.equal(fPage2.epoch, fPump.head.epoch);
	assert.ok(fPage2.events.some((e) => e.wid === fWid));

	const brokenEpochBeforeFlush = fPump.head.epoch;
	const fRaw3 = Buffer.from(await readFile(fLogPath));
	const fNl3 = fRaw3.indexOf(10);
	fRaw3[fNl3 + 1] = fRaw3[fNl3 + 1] === 0x30 ? 0x31 : 0x30;
	await writeFile(fLogPath, fRaw3);
	fPump.log.failed = new Error("already-broken-before-flush");
	fPump.compactedAt = 0;
	await assert.rejects(() => fPump.flush(), /event log replaced by a new epoch/);
	assert.notEqual(fPump.head.epoch, brokenEpochBeforeFlush);
	await fPump.flush();
	const fPage3 = readPage(fLogPath, 0, 100);
	assert.equal(fPage3.epoch, fPump.head.epoch);
	assert.ok(fPage3.events.some((e) => e.wid === fWid));
	await fPump.close();
	await fWf.close();
	await fOrch.close();

	// 4. P1 #3 + P1-6 regressions: Settled lazy journal with same-size interior mutation quarantines on backfill, on intake send, and during normal prune (aborting unverified deletion).
	const lazyHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug006-lazy-"));
	t.after(() => rm(lazyHome, { recursive: true, force: true }));
	const { Store } = await importPatched("dist/orchestrator/store.js");
	const { Engine } = await importPatched("dist/orchestrator/engine.js");
	const { writeSettled } = await importPatched("dist/orchestrator/settled.js");
	const lBadWid = "01MA6LZ0000000000000000001";
	const lGoodWid = "01MA6LZ0000000000000000002";
	const lOrch = await openJournal(orchLedger(lazyHome));
	await lOrch.append("create-intent", {
		rid: "rl1",
		wid: lBadWid,
		origin: "main:s1",
		cwd: lazyHome,
		pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} },
	});
	await lOrch.append("create-intent", {
		rid: "rl2",
		wid: lGoodWid,
		origin: "main:s1",
		cwd: lazyHome,
		pins: { source: "export default () => 2;", args: null, agents: [], inputs: {} },
	});
	const lStoreInit = new Store({ home: lazyHome, config: {}, orch: lOrch });
	await lStoreInit.recover();
	const badWf = lStoreInit.workflows.get(lBadWid);
	await badWf.journal.append("ev", { n: 1 });
	await badWf.journal.append("workflow-done", { status: "done", result: "ok" });
	await badWf.journal.append("attention", { item: { id: `finished:${lBadWid}`, rev: 1, kind: "finished", wid: lBadWid, text: "done" } });
	writeSettled(lazyHome, badWf, () => true);
	const goodWf = lStoreInit.workflows.get(lGoodWid);
	await goodWf.journal.append("workflow-done", { status: "done", result: "ok" });
	await lStoreInit.close();

	// Flip 1 byte in interior line 1 of lBadWid (same file size + intact tail so openLazyJournal accepts it!).
	const lBadPath = journalPath(lazyHome, lBadWid);
	const lBadBuf = Buffer.from(await readFile(lBadPath));
	lBadBuf[0] = lBadBuf[0] === 0x30 ? 0x31 : 0x30;
	await writeFile(lBadPath, lBadBuf);

	// 4a. P1-6 send path: fully watermarked lazy journal first decoded by `send` quarantines WID cleanly instead of crashing intake.
	const sendEngine = new Engine(
		{ home: lazyHome, config: {}, orch: lOrch },
		{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
		{ evaluator: { async start() {}, send() {}, async close() {} } },
	);
	await sendEngine.store.recover();
	assert.equal(sendEngine.store.workflows.get(lBadWid)?.journal.loaded, false);
	const sendLazyRes = await sendEngine.decide({ rid: "send-lazy-1", kind: "send", body: { to: `${lBadWid}/k`, kind: "steer", message: "hi" } });
	assert.equal(sendLazyRes.action, "reject");
	assert.match(sendLazyRes.reason, new RegExp(`^quarantined:${lBadWid}:`));
	assert.ok(sendEngine.store.quarantined.has(lBadWid));
	await sendEngine.close();

	// 4b. P1-6 prune path: when flush() discovers corruption on a lazy journal during normal pruneWorkflow, prune aborts without deleting the file.
	const pruneLazyHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-prune-lazy-"));
	t.after(() => rm(pruneLazyHome, { recursive: true, force: true }));
	const plWid = "01MA6PL0000000000000000001";
	const plOrch = await openJournal(orchLedger(pruneLazyHome));
	await plOrch.append("create-intent", {
		rid: "rpl1",
		wid: plWid,
		origin: "main:s1",
		cwd: pruneLazyHome,
		pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} },
	});
	const plStoreInit = new Store({ home: pruneLazyHome, config: {}, orch: plOrch });
	await plStoreInit.recover();
	const plWfInit = plStoreInit.workflows.get(plWid);
	await plWfInit.journal.append("ev", { n: 1 });
	await plWfInit.journal.append("workflow-done", { status: "done", result: "ok" });
	await plWfInit.journal.append("attention", { item: { id: `finished:${plWid}`, rev: 1, kind: "finished", wid: plWid, text: "done" } });
	writeSettled(pruneLazyHome, plWfInit, () => true);
	await plStoreInit.close();
	// Seed events.jsonl while plWid is still healthy so events.open() records its watermark and leaves it lazy on restart.
	const plSeedEngine = new Engine(
		{ home: pruneLazyHome, config: {}, orch: plOrch },
		{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
		{ evaluator: { async start() {}, send() {}, async close() {} } },
	);
	await plSeedEngine.store.recover();
	await plSeedEngine.events.open();
	await plSeedEngine.events.flush();
	await plSeedEngine.close();
	// Now corrupt byte 0 of plWid (same file size + intact tail -> openLazyJournal accepts it).
	const plPath = journalPath(pruneLazyHome, plWid);
	const plBuf = Buffer.from(await readFile(plPath));
	plBuf[0] = plBuf[0] === 0x30 ? 0x31 : 0x30;
	await writeFile(plPath, plBuf);
	const plEngine = new Engine(
		{ home: pruneLazyHome, config: {}, orch: plOrch },
		{ async recover() { return { calls: 0, skipped: 0 }; }, async finishRecovery() {}, async shutdown() {}, busy: () => false },
		{ evaluator: { async start() {}, send() {}, async close() {} } },
	);
	await plEngine.store.recover();
	await plEngine.events.open();
	assert.equal(plEngine.store.workflows.get(plWid)?.journal.loaded, false, "plWid must remain lazy after watermarked events.open()");
	// Mark plWid dirty with watermark 0 so pruneWorkflow's flush() triggers lazy decode and quarantines it!
	plEngine.events.marks.delete(plWid);
	plEngine.events.dirty.add(plWid);
	const plPruneRes = await plEngine.decide({ rid: "prune-lazy-1", kind: "prune", body: { wid: plWid } });
	assert.equal(plPruneRes.action, "reject");
	assert.match(plPruneRes.reason, new RegExp(`^quarantined:${plWid}:`));
	assert.equal(existsSync(plPath), true, "normal prune must NOT delete journal quarantined during flush()");
	assert.equal(plOrch.entries().some((e) => e.type === "pruned" && e.wid === plWid), false);
	await plEngine.close();
	await plOrch.close();

	// 4c. Backfill quarantine + never clear existing quarantine via tail-only settled check.
	// Reset orch without prior wf-quarantined for clean backfill check first, then verify restart preserves quarantine.
	const bfHome = await mkdtemp(join(tmpdir(), "vertebral-dsa-bf-lazy-"));
	t.after(() => rm(bfHome, { recursive: true, force: true }));
	const bfOrch = await openJournal(orchLedger(bfHome));
	await bfOrch.append("create-intent", {
		rid: "rbf1",
		wid: lBadWid,
		origin: "main:s1",
		cwd: bfHome,
		pins: { source: "export default () => 1;", args: null, agents: [], inputs: {} },
	});
	await bfOrch.append("create-intent", {
		rid: "rbf2",
		wid: lGoodWid,
		origin: "main:s1",
		cwd: bfHome,
		pins: { source: "export default () => 2;", args: null, agents: [], inputs: {} },
	});
	const bfStoreInit = new Store({ home: bfHome, config: {}, orch: bfOrch });
	await bfStoreInit.recover();
	const bfBad = bfStoreInit.workflows.get(lBadWid);
	await bfBad.journal.append("ev", { n: 1 });
	await bfBad.journal.append("workflow-done", { status: "done", result: "ok" });
	await bfBad.journal.append("attention", { item: { id: `finished:${lBadWid}`, rev: 1, kind: "finished", wid: lBadWid, text: "done" } });
	writeSettled(bfHome, bfBad, () => true);
	await bfStoreInit.workflows.get(lGoodWid).journal.append("workflow-done", { status: "done", result: "ok" });
	await bfStoreInit.close();
	const bfBadPath = journalPath(bfHome, lBadWid);
	const bfBadBuf = Buffer.from(await readFile(bfBadPath));
	bfBadBuf[0] = bfBadBuf[0] === 0x30 ? 0x31 : 0x30;
	await writeFile(bfBadPath, bfBadBuf);

	const lStore = new Store({ home: bfHome, config: {}, orch: bfOrch });
	await lStore.recover();
	assert.equal(lStore.workflows.get(lBadWid)?.journal.loaded, false, "settled cache loads lazily before decode");
	const lPump = new EventPump({ home: bfHome, orch: bfOrch, store: lStore, delayMs: 60_000 });
	await lPump.open();
	await lPump.flush();
	assert.ok(lStore.quarantined.has(lBadWid), "lazy decode corruption during backfill must quarantine bad WID");
	const lPage = readPage(eventsLog(bfHome), 0, 100);
	assert.ok(lPage.events.some((e) => e.wid === lGoodWid), "healthy workflow must still backfill despite lazy-corrupt sibling");
	await lPump.close();
	await lStore.close();

	// Restarting Store.recover() when wf-quarantined is already in orch MUST open eagerly and MUST NOT clear quarantine via tail-only check!
	const lStoreRestart = new Store({ home: bfHome, config: {}, orch: bfOrch });
	await lStoreRestart.recover();
	assert.ok(lStoreRestart.quarantined.has(lBadWid), "existing quarantine must never be cleared by tail-only settled check");
	assert.equal(bfOrch.entries().filter((e) => e.type === "wf-unquarantined" && e.wid === lBadWid).length, 0);
	await lStoreRestart.close();
	await bfOrch.close();
	await lOrch.close();

	await pump.close();
	await wfJournal.close();
	await orch.close();
});

test("BUG-007: per-exec phase timestamps, handshake vs progress stall distinction, silent tool control, and exec-scoped live.json", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { observeExecution } = await importPatched("dist/orchestrator/executor/observe.js");
	const { snapshotFromEntries } = await importPatched("dist/orchestrator/snapshot.js");
	const { readLive } = await importPatched("dist/agent/child/live.js");
	const { configProblem, orchestratorSettings } = await importPatched("dist/orchestrator/config.js");
	const { CT } = await importPatched("dist/types.js");
	const { callDir } = await importPatched("dist/paths.js");

	// P2 regression: k.readyMs must pass config validation for positive numbers and fail for invalid values.
	assert.equal(configProblem({ k: { readyMs: 120_000 } }), undefined);
	assert.match(configProblem({ k: { readyMs: 0 } }) ?? "", /k\.readyMs must be a positive number/);
	assert.match(configProblem({ k: { readyMs: -10 } }) ?? "", /k\.readyMs must be a positive number/);
	assert.match(configProblem({ k: { readyMs: "100" } }) ?? "", /k\.readyMs must be a positive number/);
	assert.equal(orchestratorSettings({ k: { readyMs: 45_000 } }).k.readyMs, 45_000);

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug007-"));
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
	const serial = (fn) => {
		const next = queue.then(fn);
		queue = next.catch(() => {});
		return next;
	};
	const ticket = { wid, widRev: `${wid}@1`, key: "k", gen: 1, callId, spec: { agent: "a", task: "t" }, journal };
	const obsPromise = observeExecution({
		home,
		config: { k: { readyMs: 60, progressMs: 80, stallMs: 80, trackerMs: 20, checkpointMs: 50 } },
		ticket,
		exec: execId,
		child,
		serial,
		setWake() {},
		interrupted: () => false,
		track: async () => [{ pid: 37300, ppid: 1, start: "639000000000000000", cpuMs: 10 }],
		fence: async () => {},
		read: async () => [],
		questions: async () => {},
		recordUsage: async () => {},
		modelControl: async (ev) => {
			if (ev.type === CT.modelReady) {
				await serial(() => journal.append("model-ready", { exec: execId, selected: ev.selected, model: ev.model, virtual: false }));
			}
			return true;
		},
		switched: async () => true,
		pendingSwitch: () => undefined,
	});
	// Unconditional observer cleanup even if an assertion throws mid-test.
	let settled = false;
	t.after(async () => {
		if (!settled) {
			stdout.end();
			resolveExit({ code: 0, signal: null });
			await obsPromise.catch(() => {});
		}
		await journal.close().catch(() => {});
	});

	// 1. Wait for handshake alert without model-ready -> handshake alert fires, no noprogress, subphase = awaiting-model-ready.
	await waitUntil(
		() => journal.entries().some((e) => e.type === "attention" && e.item?.id === `handshake:${callId}`),
		3000,
		15,
		"handshake alert before model-ready",
	);
	let snap = snapshotFromEntries(wid, journal.entries());
	assert.equal(snap.calls[0].subphase, "awaiting-model-ready");
	assert.ok(snap.calls[0].execPhases?.launchedAt);
	assert.equal(snap.calls[0].execPhases?.modelReadyAt, undefined);
	assert.ok(journal.entries().some((e) => e.type === "attention" && e.item?.id === `handshake:${callId}` && /pid 37300/.test(e.item.text)));
	assert.equal(journal.entries().some((e) => e.type === "attention" && e.item?.id === `noprogress:${callId}`), false);

	// 2. Late model-ready arrives -> handshake resolves with "model-ready", subphase advances to awaiting-first-output.
	stdout.write(`${JSON.stringify({ type: CT.modelReady, exec: execId, selected: { provider: "openai", id: "gpt-5" }, model: { provider: "openai", id: "gpt-5" } })}\n`);
	await waitUntil(
		() => journal.entries().some((e) => e.type === "attention-resolved" && e.id === `handshake:${callId}` && e.resolution === "model-ready"),
		3000,
		15,
		"handshake alert resolution on model-ready",
	);
	snap = snapshotFromEntries(wid, journal.entries());
	assert.equal(snap.calls[0].subphase, "awaiting-first-output");
	assert.ok(snap.calls[0].execPhases?.modelReadyAt);

	// 3. Silent long tool control -> tool_execution_start sets subphase = running-tool and suppresses noprogress past progressMs.
	stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "sleep 60" } })}\n`);
	await waitUntil(
		() => snapshotFromEntries(wid, journal.entries()).calls[0].subphase === "running-tool",
		3000,
		15,
		"running-tool subphase",
	);
	// Wait for at least two time checkpoints past progressMs while tool remains open.
	const timeBeforeToolWait = journal.entries().filter((e) => e.type === "time").length;
	await waitUntil(
		() => journal.entries().filter((e) => e.type === "time").length >= timeBeforeToolWait + 2,
		3000,
		15,
		"two time checkpoints during silent tool",
	);
	snap = snapshotFromEntries(wid, journal.entries());
	assert.equal(snap.calls[0].subphase, "running-tool");
	assert.ok(snap.calls[0].execPhases?.firstOutputAt);
	assert.equal(journal.entries().some((e) => e.type === "attention" && e.item?.id === `noprogress:${callId}`), false, "open silent tool must suppress noprogress");

	// 4. End tool and emit stream output -> subphase transitions to streaming, then settle cleanly.
	stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", isError: false })}\n`);
	stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta" } })}\n`);
	await waitUntil(
		() => snapshotFromEntries(wid, journal.entries()).calls[0].subphase === "streaming",
		3000,
		15,
		"streaming subphase after tool_execution_end",
	);
	stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
	stdout.end();
	resolveExit({ code: 0, signal: null });
	await obsPromise;
	settled = true;

	// 5. Exec-scoped live.json: stale exec sidecar is ignored for a newer exec.
	const livePath = join(home, "live.json");
	await writeFile(livePath, JSON.stringify({ phase: "streaming", exec: `${callId}#1`, at: Date.now() }), "utf8");
	assert.equal(readLive(livePath, `${callId}#2`), undefined, "live.json from prior exec must be ignored");
	assert.equal(readLive(livePath, `${callId}#1`)?.phase, "streaming");
});

test("BUG-008: five-state ledger-only statusView projection and background starter backoff", async (t) => {
	if (!VENDOR_AVAILABLE) return t.skip(`baseline vendor not installed at ${baselineVendorDir}`);
	const { openJournal } = await importPatched("dist/kernel/journal.js");
	const { startupFailureBackoffMs } = await importPatched("dist/orchestrator/ledger.js");
	const { statusView } = await importPatched("dist/orchestrator/snapshot.js");
	const { start: cliStart } = await importPatched("dist/cli/control.js");
	const { main: cliMain, parseArgs: cliParseArgs } = await importPatched("dist/cli/main.js");
	const { serviceFiles } = await importPatched("dist/cli/service.js");
	const { captureStart } = await importPatched("dist/platform/proctable.js");
	const { orchInbox, orchLedger } = await importPatched("dist/paths.js");

	const home = await mkdtemp(join(tmpdir(), "vertebral-dsa-bug008-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const orch = await openJournal(orchLedger(home));
	const myStart = await captureStart(process.pid).catch(() => "");

	// State 1: Healthy idle -> no orchestrator, no orchestratorError.
	await orch.append("orchestrator", { version: "1.8.1", pid: 999991, recovery: true });
	await orch.append("recovered", { pid: 999991, ms: 5, workflows: 0, calls: 0, skipped: 0 });
	await orch.append("orchestrator-exit", { pid: 999991, reason: "idle" });
	let sv = statusView(home);
	assert.equal(sv.orchestrator, undefined);
	assert.equal(sv.orchestratorError, undefined);

	// State 2: Recovering (live PID, recovery:true without recovered yet) -> starting.
	await orch.append("orchestrator", { version: "1.8.1", pid: process.pid, ...(myStart ? { start: myStart } : {}), recovery: true });
	sv = statusView(home);
	assert.match(sv.orchestrator ?? "", /starting/);
	assert.equal(sv.orchestratorError, undefined);
	await orch.append("orchestrator-exit", { pid: process.pid, reason: "idle" });

	// State 3: Repeated startup failure (5 dead error exits + 2 pending inbox requests).
	mkdirSync(orchInbox(home), { recursive: true });
	writeFileSync(join(orchInbox(home), "req1.json"), JSON.stringify({ rid: "req1", from: "cli:test", to: "orch", sseq: 1, kind: "run", body: { cwd: home, source: "export default () => 1;" } }));
	writeFileSync(join(orchInbox(home), "req2.json"), JSON.stringify({ rid: "req2", from: "cli:test", to: "orch", sseq: 2, kind: "run", body: { cwd: home, source: "export default () => 2;" } }));
	for (let i = 0; i < 5; i++) {
		const deadPid = 999900 + i;
		await orch.append("orchestrator", { version: "1.8.1", pid: deadPid, recovery: true });
		await orch.append("orchestrator-exit", { pid: deadPid, reason: "error", error: "Error: Journal corruption at byte 354631" });
	}
	sv = statusView(home);
	assert.equal(sv.orchestratorError?.count, 5);
	assert.match(sv.orchestrator ?? "", /startup failed ×5/);
	assert.equal(sv.queuedNotAdmitted, 2);

	// Backoff checks: count >= 3 backs off background starter, while explicit starter still runs.
	assert.equal(startupFailureBackoffMs({ count: 2, lastTs: Date.now() }), 0);
	assert.ok(startupFailureBackoffMs({ count: 5, lastTs: Date.now() }) > 0);
	assert.equal(startupFailureBackoffMs({ count: 5, lastTs: Date.now() - 120_000 }), 0);
	let launchedCount = 0;
	const stubStarter = async () => {
		launchedCount++;
		return true;
	};
	const bgLaunched = await cliStart(home, process.env, stubStarter, { background: true });
	assert.equal(bgLaunched, false, "background start must back off during repeated startup failures");
	assert.equal(launchedCount, 0);
	const explicitLaunched = await cliStart(home, process.env, stubStarter, { background: false });
	assert.equal(explicitLaunched, true, "explicit start must bypass background backoff");
	assert.equal(launchedCount, 1);

	// P1 #6 regression: scheduled service templates invoke `start --background`, CLI `start --background` backs off, interactive `start` launches immediately.
	for (const platform of ["linux", "darwin", "win32"]) {
		const files = serviceFiles(home, home, "/path/to/cli.js", platform, "/usr/bin/node");
		assert.ok(files.some((f) => f.content.includes("start") && f.content.includes("--background")), `${platform} service template must pass --background to start`);
	}
	assert.throws(() => cliParseArgs(["status", "--background"]), /--background is only supported by start/);
	let cliLaunched = 0;
	const cliStub = async () => {
		cliLaunched++;
		return true;
	};
	const envWithHome = { ...process.env, DSA_HOME: home };
	assert.equal(await cliMain(["start", "--background"], { env: envWithHome, starter: cliStub, write() {} }), 0);
	assert.equal(cliLaunched, 0, "CLI start --background must back off during startup failures");
	assert.equal(await cliMain(["start"], { env: envWithHome, starter: cliStub, write() {} }), 0);
	assert.equal(cliLaunched, 1, "interactive CLI start must bypass background backoff");

	// State 4: Recovered after failure -> clears startupFailures.
	await orch.append("orchestrator", { version: "1.8.1", pid: process.pid, ...(myStart ? { start: myStart } : {}), recovery: true });
	await orch.append("recovered", { pid: process.pid, ms: 12, workflows: 1, calls: 0, skipped: 0 });
	sv = statusView(home);
	assert.equal(sv.orchestratorError, undefined);
	assert.equal(sv.queuedNotAdmitted, undefined);
	assert.match(sv.orchestrator ?? "", new RegExp(`pid ${process.pid}`));

	// State 5: Ready with quarantines -> shows live orchestrator + quarantined count & list.
	await orch.append("wf-quarantined", { wid: "01MA6Q99999999999999999999", byte: 17635, size: 22000, reason: "Journal corruption at byte 17635" });
	sv = statusView(home);
	assert.match(sv.orchestrator ?? "", /1 quarantined/);
	assert.equal(sv.quarantined?.length, 1);
	assert.equal(sv.quarantined?.[0]?.byte, 17635);

	await orch.close();
});
