// Runs p2's tests file by file, each bounded, and reports what each file did.
//
// A single `--test` invocation over all 251 files is not usable here: some files leave handles open after their tests
// finish, so the runner never exits, and one file's hang costs the whole run. Bounding every file separately turns a
// hang into a named line rather than a silent stall, and `--test-force-exit` lets a file that finished its tests exit
// even when something still holds the loop.
//
// Files are run in a pool, but not all of them at once: a file measured at 20s or more runs alone, one at a time,
// because the long files are where CPU contention turns a generous timeout into a spurious failure. The timings that
// decide this are recorded in test/p2-timings.tsv; a wrong guess there costs time, never correctness — the outcome of
// every file is what the gate reads.
//
// Excluded files are printed with the reason they are excluded. The job may shrink for a documented reason; it may
// never shrink quietly.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = resolve(import.meta.dirname, "..");
const FLAGS = {
	timeout: 180,
	"test-timeout": 60000,
	jobs: 4,
	tsv: "",
	only: "",
	redo: "",
	baseline: "",
	timings: "test/p2-timings.tsv",
	browser: "",
	"write-baseline": "",
	// A lane meeting a platform for the first time has no baseline there yet. It must be able to run and report
	// without either failing on unknown debt or passing as if it had verified something.
	bootstrap: "",
	repeat: 1,
	// Files whose verdict is not stable between runs of the same code. A suite that answers differently each time cannot
	// gate: recording them as known-failing hides a real regression behind a name, and leaving them unrecorded fails the
	// lane for nothing. They are excluded from every judgement and reported, so the exclusion stays visible.
	unstable: "",
	// Say why each known-failing file failed. The lane named the file and stopped there, so two days of logs carried
	// "7 known-failing" and not one reason — which is how a fixture defect goes on reading as product damage.
	reasons: "",
};
for (const arg of process.argv.slice(2)) {
	const [key, ...rest] = arg.replace(/^--/, "").split("=");
	if (!(key in FLAGS)) throw new Error(`unknown flag --${key}`);
	FLAGS[key] = rest.join("=");
}
const wallTimeout = Number(FLAGS.timeout) * 1000;
const testTimeout = Number(FLAGS["test-timeout"]);
// A per-test bound above the per-file wall bound can never fire: the file is killed at the wall first and the verdict is
// HANG. That makes a lane advertised as "measured at N seconds" a measurement of whatever the wall bound is, and it is
// how the browser lane ran its first 300s measurement with the per-test bound unreachable. Refuse the configuration
// rather than produce a number nobody can interpret.
if (testTimeout >= wallTimeout) {
	throw new Error(
		`--test-timeout=${testTimeout}ms cannot fire: the per-file wall bound is --timeout=${wallTimeout}ms, ` +
			`so a slow test is killed at the wall and reported HANG. Set --timeout above the per-test bound.`,
	);
}
const jobs = Math.max(1, Number(FLAGS.jobs));
/** A flag that takes no value: its presence is what it means. FLAGS.bootstrap is "" for a valueless flag, which
 * is falsy, so testing FLAGS.bootstrap silently disabled the mode. Verified by running it, not by reading it. */
const browserOn = process.argv.includes("--browser");
const bootstrap = process.argv.includes("--bootstrap");
const reasonsOn = process.argv.includes("--reasons");
/** A file measured at or above this wall time runs alone rather than in the pool. */
const HEAVY_MS = 20000;

/** Known-failing files, one per line, `#` for comments: path, a tab, then `n=p=X f=Y` as measured, or `HANG`, then
the names of the tests that failed, as JSON, then an optional `os=` list. Counts alone cannot tell a file that keeps its
own failure from a file that swapped one failure for another of the same size, and an entry measured on one OS cannot
govern another: without that, a file failing only on Windows is reported "fixed" on Linux every run. */
// A file may fail on more than one platform, with different failures on each, so the baseline is a list per file and not
// one entry per file: a single entry would have to either merge two platforms' names (quietly allowing a Linux failure
// to pass on Windows) or drop one measurement.
const baseline = new Map();
if (FLAGS.baseline) {
	for (const line of readFileSync(FLAGS.baseline, "utf8").split("\n")) {
		const trimmed = line.trimEnd();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const [file, recorded = "", names, os] = trimmed.split("\t");
		const entry = {
			fail: Number(/f=(\d+)/.exec(recorded)?.[1] ?? 0),
			hang: /\bHANG\b/.test(recorded),
			// An empty names cell means the measurement recorded counts only, which is honest and leaves the count
			// comparison to do the work; it is not the same as "no names". Treating an empty array as a recorded name
			// set would turn every named failure into a regression.
			names: names?.trim() ? JSON.parse(names) : null,
			// Absent means every platform; present means only the listed ones govern.
			os: os?.startsWith("os=") ? os.slice(3).split(",") : null,
		};
		// Two rows for one file and platform is not "more evidence", it is an edit that appended instead of replacing,
		// and it decides which row governs. The repository had one: shell.test.ts recorded twice. A duplicate is refused
		// here, by name, because the alternative is a baseline whose answer depends on line order.
		const platform = entry.os?.join(",") ?? "every platform";
		if ((baseline.get(file) ?? []).some((seen) => (seen.os?.join(",") ?? "every platform") === platform))
			throw new Error(`${FLAGS.baseline}: ${file} is recorded twice for ${platform}`);
		baseline.set(file, [...(baseline.get(file) ?? []), entry]);
	}
}

/** Measured wall times, used only to decide which files run alone. */
const timings = new Map(
	existsSync(join(HERE, FLAGS.timings))
		? readFileSync(join(HERE, FLAGS.timings), "utf8")
				.split("\n")
				.filter((line) => line && !line.startsWith("#"))
				.map((line) => line.split("\t"))
				.map(([file, wall]) => [file, Number(wall) || 0])
		: [],
);

/** Files whose failure is a documented property of this host or of a service they need, not of the code under test. */
const EXCLUDED = new Map([
	[
		"test/p2/radius.test.ts",
		"live Relay: needs the external relay service, hangs at both revisions on this host (09_output/VERIFICATION_2026-12-12)",
	],
	[
		"test/p2/voice.test.ts",
		".tsx loader: ERR_UNKNOWN_FILE_EXTENSION on src/runtime/web.tsx, pre-existing and separate from these tests",
	],
]);

/** With --redo=<tsv>, only the files that did not come out OK in that run. */
const redo = FLAGS.redo
	? new Set(
			readFileSync(FLAGS.redo, "utf8")
				.split("\n")
				.filter((line) => line && !line.startsWith("DONE"))
				.map((line) => line.split("\t"))
				.filter(([, status]) => status !== "OK")
				.map(([file]) => file),
		)
	: null;

const files = readdirSync(join(HERE, "test/p2"))
	.filter((name) => name.endsWith(".test.ts"))
	.map((name) => `test/p2/${name}`)
	.filter((file) => !FLAGS.only || file.includes(FLAGS.only))
	.filter((file) => !redo || redo.has(file))
	.sort();

/** Runs one file in its own process and turns what it did into a row, whatever it did. */
const runFile = (file) =>
	new Promise((done) => {
		const started = Date.now();
		let output = "";
		let timedOut = false;
		const child = spawn(
			process.execPath,
			[
				"--import",
				"./src/source.ts",
				"--test",
				"--test-concurrency=1",
				`--test-timeout=${testTimeout}`,
				"--test-force-exit",
				// Pinned, never inherited. The default reporter depends on the Node version and on whether stdout is a TTY,
				// and in CI it is TAP — whose summary lines these counts cannot read, so every file reported zero passes and
				// the identity check had nothing to compare. Measured: with --test-reporter=tap, `ℹ pass` appears 0 times.
				"--test-reporter=spec",
				file,
			],
			{
				cwd: HERE,
				// Browser UI tests need Chromium, a browser lane and their own diagnosis; this lane is the non-browser
				// suite on every OS, so that a recorded baseline means the same thing wherever it runs.
				env: { ...process.env, P2_BROWSER_TESTS: browserOn ? "1" : "0" },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, wallTimeout);
		const collect = (chunk) => {
			if (output.length < 64 * 1024 * 1024) output += chunk;
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.on("close", (code) => {
			clearTimeout(timer);
			const wall = Date.now() - started;
			const count = (label) => Number(new RegExp(`^\\u2139 ${label} (\\d+)`, "m").exec(output)?.[1] ?? 0);
			// `ℹ skipped` counts skipped TESTS only. A skipped SUITE prints `﹣ haptics (0.34ms) # SKIP` and then reports
			// `ℹ tests 0`, `ℹ skipped 0` - measured on node 24 - and the suite form is exactly what the browser files use to
			// switch themselves off (`{ skip: !browserTests }`), so the counter alone made all of them look like files that
			// assert nothing. The `﹣` lines are the evidence that something declined to run, whatever node counted.
			const skippedLines = [...output.matchAll(/^\s*\uFE63 /gm)].length;
			const skipCount = Math.max(count("skipped"), skippedLines);
			const skipReasons = [
				...new Set(
					[...output.matchAll(/^\s*\uFE63 (.+?) \(\d+(?:\.\d+)?ms\) # (.+)$/gm)].map((m) =>
						// Node prints its bare marker, not a reason, when the file's skip option is a boolean.
						m[2].trim() === "SKIP" ? "skipped by the file's own condition, no reason given" : m[2].trim(),
					),
				),
			];
			// The spec reporter prints every failure once in its "✖ failing tests:" summary, with the full name path; the
			// lines before it name the describe block that failed as well, which is not a failing test.
			const summary = output.split(/^\u2716 failing tests:\s*$/m)[1] ?? "";
			// The reporter prints each failing test with the duration it took. That duration is the evidence for whether a
			// test reached the per-test bound, and it is the ONLY evidence used: the message text is not, because test prose
			// about timeouts reads exactly like a timeout (a harness test asserting "fails the call after the bound" was
			// classified as a bound hit at 3 seconds, and a file that died outside the reporter was also listed as timed out).
			const failingTests = [
				...new Map(
					[...summary.matchAll(/^\s*\u2716 (.+?) \((\d+(?:\.\d+)?)ms\)\s*$/gm)].map((m) => [m[1], Number(m[2])]),
				).entries(),
			].map(([name, ms]) => ({ name, ms }));
			const named = failingTests.map((test) => test.name);
			// A file path is not a test. It is what the reporter prints when the whole file failed to load, and taking it
			// as a test name turns "this file never ran" into "the failing test was renamed".
			const isPath = (name) =>
				name === file || /^(test|src|plugins)[\\/]/.test(name) || /\.[cm]?[jt]sx?$/.test(name);
			const names = named.filter((name) => !isPath(name)).sort();
			const countedFail = count("fail");
			// Counts and names come from the same output but not from the same line, and they can disagree: a file killed at
			// the bound, or one that threw before any test ran, prints "ℹ fail 0" while naming failures, or names nothing
			// at all. A non-empty name set therefore implies at least that many failures, and a failing file with no counted
			// and no named failure did not fail a test - it died outside the reporter, which gets its own verdict.
			const fail = Math.max(countedFail, names.length);
			const status = timedOut ? "HANG" : code === 0 && fail === 0 ? "OK" : "FAIL";
			// One verdict per file, because a file in two sections is a file nobody can act on. Precedence is structural:
			//   HANG              killed at the wall bound (no verdict from the code at all)
			//   AT_BOUND          every failure it named took at least the per-test bound, so the bound produced the verdict
			//   OUTSIDE_REPORTER  nothing was named and nothing counted: it threw or was killed before a test reported
			//   FAIL              at least one failure with a duration under the bound, i.e. the code failed on its merits
			//   OK / SKIP
			// A file that has both a real failure and a bound hit is a FAIL, and its bound hits are reported as detail: the
			// real failure is the thing to fix, and hiding it because a sibling test also timed out would lose it.
			const bound = Number(FLAGS["test-timeout"]) * 0.99;
			const boundHits = failingTests.filter((test) => !isPath(test.name) && test.ms >= bound);
			const realFailures = failingTests.filter((test) => !isPath(test.name) && test.ms < bound);
			// A failure that hit the bound is not debt to record. When real failures sit beside a bound hit, what goes into a
			// baseline is the number that actually reached a verdict under the bound, so a bound never enters a debt count.
			const failUnderBound =
				realFailures.length > 0 ? Math.max(realFailures.length, countedFail - boundHits.length) : fail;
			const cancelled = Number(/^\u2139 cancelled (\d+)/m.exec(output)?.[1] ?? 0);
			// A file that never loaded is reported by node --test as one "test" named after the file itself, so every name it
			// produced was a path. That is the same event as dying before the reporter, and it gets that verdict, not a
			// renamed failure and not a bound hit.
			const namedOnlyPaths = named.length > 0 && names.length === 0;
			let verdict = status;
			if (status !== "OK") {
				if (boundHits.length > 0 && realFailures.length === 0) verdict = "AT_BOUND";
				else if (fail === 0 || namedOnlyPaths) verdict = "OUTSIDE_REPORTER";
			}
			const atTestBound = verdict === "AT_BOUND";
			const outsideReporter = verdict === "OUTSIDE_REPORTER";
			const passCount = count("pass");
			// Every test skipped, with a reason, is a file that ran and asserted nothing - its own status, because calling it
			// empty loses the reason and calling it OK lets it pass for green. Neither may be reported as a fix either.
			const allSkipped = status === "OK" && passCount === 0 && fail === 0 && skipCount > 0;
			done({
				file,
				status: allSkipped ? "SKIP" : verdict === "AT_BOUND" ? "FAIL" : status,
				verdict: allSkipped ? "SKIP" : verdict,
				reason: allSkipped ? skipReasons.join("; ") || `${skipCount} skipped, no reason given` : undefined,
				code,
				wall,
				pass: passCount,
				fail: failUnderBound,
				skipped: skipCount,
				// The line the suite prints per file carries the counts, because a lane that keeps its numbers only in an exit
				// code cannot be measured from its log, and CI keeps nothing else.
				summaryLine:
					verdict === "OK" || verdict === "SKIP"
						? `n=${passCount} s=${skipCount}`
						: `n=${passCount} f=${failUnderBound} s=${skipCount}`,
				names: realFailures.length > 0 ? realFailures.map((test) => test.name).sort() : names,
				boundHits: boundHits.length,
				cancelled,
				outsideReporter,
				atTestBound,
				output: status === "OK" ? "" : output,
			});
		});
	});

// A suite whose failures move between runs cannot be gated on one run, so it can be repeated and only a failure that
// reproduces every time is judged.
const passes = [];
const repetitions = Math.max(1, Number(FLAGS.repeat) || 1);
for (let pass = 1; pass <= repetitions; pass++) {
	const passRows = [];
	const finish = (row) => {
		passRows.push(row);
		if (row.status === "SKIP") {
			// Excluded files are reported once: repeating a skip proves nothing.
			if (pass === 1) {
				process.stderr.write(`SKIP ${row.file} 0s ${row.summaryLine}\n`);
			}
			return;
		}
		const prefix = repetitions > 1 ? `[${pass}/${repetitions}] ` : "";
		process.stderr.write(
			`${prefix}${row.status.padEnd(4)} ${row.file} ${Math.round(row.wall / 1000)}s ${row.summaryLine}\n`,
		);
	};
	await runPass(finish);
	passes.push(passRows);
}

/** Run every runnable file once, the heavy ones alone first. */
async function runPass(finish) {
	for (const file of files) {
		const reason = EXCLUDED.get(file);
		if (reason)
			finish({
				file,
				status: "SKIP",
				wall: 0,
				pass: 0,
				fail: 0,
				skipped: 0,
				names: [],
				reason,
				summaryLine: "n=0 f=0 s=0",
			});
	}
	const runnable = files.filter((file) => !EXCLUDED.has(file));
	const heavy = runnable.filter((file) => (timings.get(file) ?? 0) >= HEAVY_MS);
	const light = runnable.filter((file) => !heavy.includes(file));

	process.stderr.write(
		`${runnable.length} files to run: ${heavy.length} alone (measured ${HEAVY_MS / 1000}s or more), ${light.length} in a pool of ${jobs}\n`,
	);
	for (const file of heavy) finish(await runFile(file));
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(jobs, light.length) }, async () => {
			while (next < light.length) finish(await runFile(light[next++]));
		}),
	);
}

const rows = mergePasses(passes);
rows.sort((a, b) => a.file.localeCompare(b.file));

/**
 * Fold the passes into one row per file. A file that failed in every pass failed. A file that failed in some passes did
 * not pass and did not fail reproducibly either, so it is FLAKY - a status none of the judgements below match, which is
 * what keeps it out of known-failing, regressions, improvements and --write-baseline without any special case.
 */
function mergePasses(passList) {
	const byFile = new Map();
	for (const passRows of passList) {
		for (const row of passRows) {
			if (!byFile.has(row.file)) byFile.set(row.file, []);
			byFile.get(row.file).push(row);
		}
	}
	const merged = [];
	for (const seen of byFile.values()) {
		if (seen.length === 1 && seen[0].status === "SKIP") {
			merged.push(seen[0]);
			continue;
		}
		const failing = seen.filter(
			(row) => row.status === "FAIL" || row.status === "HANG" || row.status === "AT_BOUND" || row.outsideReporter,
		);
		if (failing.length === 0) {
			merged.push({ ...seen[seen.length - 1], runs: seen.length });
			continue;
		}
		// Prefer a run that named its failures over one that only produced a count.
		const worst = failing.reduce((a, b) =>
			b.fail > a.fail || (b.fail === a.fail && b.names.length > a.names.length) ? b : a,
		);
		const names = [...new Set(failing.flatMap((row) => row.names))].sort();
		const wall = Math.max(...failing.map((row) => row.wall));
		merged.push({
			...worst,
			status: failing.length < seen.length ? "FLAKY" : worst.status,
			verdict: failing.length < seen.length ? "FLAKY" : worst.verdict,
			wall,
			names,
			runs: seen.length,
			failedIn: failing.length,
			passedIn: seen.length - failing.length,
		});
	}
	return merged;
}

const tally = (status) => rows.filter((row) => row.status === status).length;
const tallyVerdict = (verdict) => rows.filter((row) => row.verdict === verdict).length;
// A bound hit is not a failure to fix and not an improvement: it is a measurement of the instrument, so it never gates
// and never enters a count of things that are wrong with the code.
const failed = (row) => (row.status === "FAIL" || row.status === "HANG") && !row.atTestBound;
// A known-failing file may keep failing — but only by as much as it was measured failing. Growing a new failing test is
// a regression wearing a known file's name, which is the one hole a name-only list leaves. A hang is never "as recorded"
// unless a hang is what was recorded, and a file that fails less than recorded is worth saying out loud so the list
// shrinks instead of growing stale.
/** Whether a baseline entry governs this platform: one measured on Windows does not speak for Linux. */
const governs = (recorded) => Boolean(recorded) && (!recorded.os || recorded.os.includes(process.platform));
/** The entry that speaks for this platform, or undefined when the file is not recorded here. */
const baselineFor = (file) => baseline.get(file)?.find((entry) => governs(entry));
/** Files proven to oscillate: not counted as known, not counted as regression, reported every run. */
const unstableFiles = new Set(
	FLAGS.unstable
		? readFileSync(FLAGS.unstable, "utf8")
				.split("\n")
				.map((line) => line.split("\t")[0].trim())
				.filter((line) => line && !line.startsWith("#"))
		: [],
);
const isUnstable = (row) => unstableFiles.has(row.file);
// A regression is a change against a record. A lane started without --baseline has no record, so every failure it meets
// printed "not in the baseline" and was added to a total the summary called regression(s) - a label a reader believes and
// an ad-hoc run cannot earn. Measured in the p2-terminals job of p3-verify at 934955d57: ui-command-menu-workspace FAIL
// f=1 was reported as a regression although its row is in test/p2-browser-known-failing.tsv, simply because that job runs
// each file alone and never passes the flag. Nothing is judged without a record; what fails is printed as unjudged.
const judgedAgainstBaseline = Boolean(FLAGS.baseline);
const unjudged = rows.filter((row) => !judgedAgainstBaseline && !isUnstable(row) && failed(row));
const regressions = rows.filter((row) => {
	if (!judgedAgainstBaseline) return false;
	if (isUnstable(row)) return false;
	// FLAKY is not a failure, so it cannot be a regression. Without this the filters below treat it as one: they assume
	// every row that is not OK, SKIP or outside-the-reporter failed, and a file that failed one pass of two then matched
	// by count and was reported as "recorded f=1, now FLAKY f=2" - a judgement passed on a file whose verdict is unknown.
	if (row.status === "FLAKY") return false;
	const recorded = baselineFor(row.file);
	if (!governs(recorded)) return failed(row);
	if (row.status === "HANG") return !recorded.hang;
	// Died before or outside the reporter: its own verdict, never a renamed failure.
	if (row.outsideReporter) return false;
	if (row.status === "OK") return false;
	// A file that grew a failure is worse; a file whose failures changed names swapped one defect for another, which
	// is exactly what a count alone cannot see. Only when the baseline records names, and only when this run could
	// read them, so an unparseable failure falls back to the count rather than inventing a swap.
	if (recorded.names && row.names.length > 0) {
		return row.names.some((name) => !recorded.names.includes(name));
	}
	return row.fail > recorded.fail;
});
const fixed = rows.filter((row) => !isUnstable(row) && governs(baselineFor(row.file)) && row.status === "OK");
const improved = rows.filter((row) => {
	if (isUnstable(row)) return false;
	const recorded = baselineFor(row.file);
	if (!governs(recorded) || row.status !== "FAIL" || recorded.hang || row.outsideReporter || row.atTestBound) {
		return false;
	}
	if (recorded.names && row.names.length > 0) {
		return row.names.every((name) => recorded.names.includes(name)) && row.fail < recorded.fail;
	}
	return row.fail < recorded.fail;
});
const known = rows.filter(
	(row) => !isUnstable(row) && failed(row) && !regressions.includes(row) && governs(baselineFor(row.file)),
);
// An instrument that cannot tell "no tests" from "could not read the output" reports the first when the second is true.
// If not one file yielded a count, the parse is broken and every count-based judgement below is disabled and said so,
// rather than naming 241 innocent files as empty.
const countsParsed = rows.some((row) => row.status !== "SKIP" && (row.pass > 0 || row.fail > 0));
// Two different nothings, and only one of them is a gap in the suite. A file whose every test skipped printed a reason and is
// capability the lane does not have; a file that reports no tests at all has neither run nor skipped anything, which is a
// defect in the file. Both prove nothing, so neither is green, but they are named apart because the fixes differ.
const empty = countsParsed
	? rows.filter((row) => !isUnstable(row) && row.status === "OK" && row.pass === 0 && row.fail === 0)
	: [];
const allSkipped = rows.filter((row) => !isUnstable(row) && row.status === "SKIP" && row.reason);
if (FLAGS.tsv) {
	const tsv = rows
		.map(
			(row) =>
				`${row.file}\t${row.status}\t${row.wall}\tn=p=${row.pass} f=${row.fail} s=${row.skipped ?? 0}\t${JSON.stringify(row.names)}`,
		)
		.join("\n");
	writeFileSync(FLAGS.tsv, `${tsv}\n`, "utf8");
}

if (!countsParsed) {
	process.stderr.write(
		`\nCOUNTS WERE NOT PARSED: not one file yielded a pass or fail count, so this run certifies statuses only.\n` +
			`The empty-test report and the failing-test-name identity check are OFF for this run, not passed.\n`,
	);
}
const outside = rows.filter((row) => row.outsideReporter);
if (outside.length) {
	process.stderr.write(
		`\nFAILED OUTSIDE THE REPORTER (${outside.length}) — no test reported a failure, so these were killed at a bound\n` +
			`or threw before the reporter ran. They are failures, not renamed ones, and not improvements.\n`,
	);
	for (const row of outside) {
		process.stderr.write(
			`  ${row.file} — ${Math.round(row.wall / 1000)}s, ${row.status === "HANG" ? "killed at the wall bound" : `exit ${row.code}`}\n`,
		);
	}
}
const atBound = rows.filter((row) => row.atTestBound);
if (atBound.length) {
	process.stderr.write(
		`\nTIMED OUT AT THE PER-TEST BOUND (${atBound.length}) — these are not failures and must not be baselined:\n`,
	);
	for (const row of atBound) {
		process.stderr.write(
			`  ${row.file} — ${Math.round(row.wall / 1000)}s wall, ${row.boundHits} test(s) at or over the bound\n`,
		);
	}
	process.stderr.write(
		`Raise the bound and re-measure before recording any of them. A timestamp at the bound is the instrument\n` +
			`talking, not the code.\n`,
	);
}
const alsoBound = rows.filter((row) => row.verdict === "FAIL" && row.boundHits > 0);
if (alsoBound.length) {
	process.stderr.write(
		`\nHit the bound as well but failed on their merits too, so they stay failures and only their real names are\n` +
			`recorded:\n`,
	);
	for (const row of alsoBound) {
		process.stderr.write(`  ${row.file} — ${row.boundHits} bound hit(s), f=${row.fail} recorded\n`);
	}
}
const unstableRows = rows.filter((row) => isUnstable(row));
if (unstableRows.length) {
	process.stderr.write(
		`\nUnstable, so not judged either way (${unstableRows.length}) — these files answered differently in two runs of\n` +
			`the same code, so no verdict of theirs is evidence of anything. They are still counted above at what they measured,\n` +
			`which is why the tallies can move when one of them passes: that is a measurement, not a judgement.\n`,
	);
	for (const row of unstableRows) {
		process.stderr.write(`  ${row.file} — ${row.status}${row.fail > 0 ? ` f=${row.fail}` : ""}\n`);
		// A quarantined file that failed every pass still failed: its own output is what makes that debt payable, and
		// without this the log showed only the status. FLAKY rows print theirs below, once.
		if (reasonsOn && row.fail > 0 && row.status !== "FLAKY")
			process.stderr.write(`${reasonOf(row, 5).replace(/^/gm, "      ")}\n`);
	}
}
const flakyRows = rows.filter((row) => row.status === "FLAKY");
if (flakyRows.length) {
	process.stderr.write(
		`\nFailed in some passes but not all (${flakyRows.length}) — not counted as passing, not counted as failing:\n`,
	);
	for (const row of flakyRows) {
		process.stderr.write(`  ${row.file} — failed in ${row.failedIn} of ${row.runs} passes, f=${row.fail}\n`);
		// The failing pass's own output, for the same reason: a flaky name with no reason is a file nobody can fix.
		if (reasonsOn) process.stderr.write(`${reasonOf(row, 5).replace(/^/gm, "      ")}\n`);
	}
}
const skipped = rows.filter((row) => row.status === "SKIP");
if (skipped.length) {
	process.stderr.write(
		`\nExcluded, or skipped every test of their own accord (${skipped.length}; ${allSkipped.length} of them ran and skipped\n` +
			`every test, so their reason is capability this lane does not have rather than a file that does nothing):\n`,
	);
	for (const row of skipped) process.stderr.write(`  ${row.file} — ${row.reason}\n`);
}
if (empty.length) {
	process.stderr.write(`\nRan no tests at all (${empty.length}), so they prove nothing either way:\n`);
	for (const row of empty) process.stderr.write(`  ${row.file}\n`);
}

/**
 * Why `row` failed, as far as its own output says: the reporter's ✖ and error lines, or the tail when it printed
 * neither (a hang, a kill, a crash before TAP). Bounded: a browser file can print thousands of lines, and the point is to
 * make the reason visible in a log, not to move the log into the log.
 */
function reasonOf(row, limit = 6) {
	const lines = row.output.split("\n");
	// A reporter prints a failing test once in its summary and once again under "failing tests": one copy is enough, and
	// that header says nothing.
	const named = [...new Set(lines.filter((line) => line.startsWith("✖") && line.trim() !== "✖ failing tests:"))];
	// The diagnostic itself, which comes after the names: an assertion diff or a thrown error. Cutting at the names hid it
	// on harness-models, whose five lines were all names and no reason — the one thing this section exists to print.
	const why = lines.find(
		(line) =>
			!line.startsWith("✖") &&
			!line.trimStart().startsWith("at ") &&
			!line.startsWith("npm error") &&
			/\b(assertion)?error\b/i.test(line),
	);
	const picked = [...named.slice(0, why === undefined ? limit : limit - 1), ...(why === undefined ? [] : [why])];
	return (picked.length ? picked : lines.slice(-limit)).slice(0, limit).join("\n");
}

if (reasonsOn && known.length) {
	process.stderr.write(
		`\nKnown-failing, and why (${known.length}) — recorded debt: the reason is what makes it payable:\n`,
	);
	for (const row of known) {
		process.stderr.write(`  ${row.file} — ${row.status} f=${row.fail}\n`);
		process.stderr.write(`${reasonOf(row, 5).replace(/^/gm, "      ")}\n`);
	}
}

if (unjudged.length) {
	process.stderr.write(
		`\nFailing, but unjudged (${unjudged.length}) — no --baseline was given to this run, so nothing here is\n` +
			`known-failing and nothing can be a regression: there is no record to regress against.\n`,
	);
	for (const row of unjudged) process.stderr.write(`  ${row.file} — ${row.status} f=${row.fail}\n`);
}

const bad = regressions;
for (const row of bad) {
	const recorded = baselineFor(row.file);
	process.stderr.write(
		`\n=== REGRESSION ${row.file} (${Math.round(row.wall / 1000)}s)` +
			(governs(recorded)
				? `: recorded f=${recorded.fail}${recorded.hang ? " HANG" : ""}, now ${row.status} f=${row.fail}` +
					(recorded.names && row.names.length
						? ` — new: ${row.names.filter((n) => !recorded.names.includes(n)).join(", ") || "none"}`
						: "")
				: baseline.has(row.file)
					? `: recorded only on ${baseline
							.get(row.file)
							.map((entry) => entry.os?.join("/") ?? process.platform)
							.join(" and ")}, not on ${process.platform}`
					: ": not in the baseline") +
			" ===\n",
	);
	process.stderr.write(`${reasonOf(row)}\n`);
}

if (improved.length) {
	process.stderr.write(`\nFailing, but less than recorded — tighten the baseline:\n`);
	for (const row of improved) {
		process.stderr.write(`  ${row.file} — recorded f=${baselineFor(row.file).fail}, now f=${row.fail}\n`);
	}
}
if (fixed.length) {
	process.stderr.write(`\nKnown-failing but passing now, so remove them from the baseline:\n`);
	for (const row of fixed) process.stderr.write(`  ${row.file}\n`);
}
if (FLAGS["write-baseline"]) {
	const recordable = rows.filter((row) => !isUnstable(row) && failed(row) && !row.atTestBound);
	for (const row of rows.filter((row) => row.verdict === "AT_BOUND")) {
		process.stderr.write(`Excluded ${row.file}: every failure it named reached the per-test bound.\n`);
	}
	const lines = recordable
		.map((row) => `${row.file}\t${row.status} n=p=${row.pass} f=${row.fail}\t${JSON.stringify(row.names)}`)
		.join("\n");
	writeFileSync(FLAGS["write-baseline"], `${lines}\n`, "utf8");
	process.stderr.write(`\nWrote ${recordable.length} known-failing files to ${FLAGS["write-baseline"]}\n`);
	// A baseline that records a timeout teaches the next reader that the timeout is the behaviour.
	if (rows.filter((row) => failed(row)).length !== recordable.length) {
		process.stderr.write(
			`Excluded ${rows.filter((row) => failed(row)).length - recordable.length} file(s) that hit the per-test bound.\n`,
		);
	}
}

process.stderr.write(
	`\n${rows.length} files: ${tally("OK")} OK, ${tallyVerdict("FAIL")} FAIL, ${tallyVerdict("AT_BOUND")} at the per-test bound,` +
		` ${tallyVerdict("OUTSIDE_REPORTER")} outside the reporter, ${tally("HANG")} HANG, ${tally("SKIP")} SKIP` +
		` — ${judgedAgainstBaseline ? `${known.length} known-failing, ${regressions.length} regression(s), ${improved.length} improved, ${fixed.length} fixed` : `no baseline loaded, so ${unjudged.length} failing file(s) are unjudged`}` +
		(tally("FLAKY") ? `, ${tally("FLAKY")} flaky` : "") +
		`\n${Math.round(rows.reduce((sum, row) => sum + row.wall, 0) / 1000)}s of test time\n`,
);
if (bootstrap) {
	const wouldFail = regressions.map((row) => `  ${row.file} — ${row.status} f=${row.fail}`).join("\n");
	process.stderr.write(
		`\nBOOTSTRAP: this lane is measuring, not gating. ${regressions.length} file(s) would fail it:\n` +
			`${wouldFail || "  (none)"}\n` +
			`Fill the baseline from this output on this platform, then drop --bootstrap. Until then a green` +
			` result here means the suite ran, not that it passed.\n`,
	);
}
process.exit(bootstrap || !regressions.length ? 0 : 1);
