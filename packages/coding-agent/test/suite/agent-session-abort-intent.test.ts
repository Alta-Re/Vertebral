import { fauxAssistantMessage } from "@vertebral/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getUserTexts, type Harness } from "./harness.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

type Deferred = ReturnType<typeof deferred>;

describe("AgentSession abort intent", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("derives aborted settlement from an abort after the answer", async () => {
		const ended = deferred();
		const release = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", async () => {
						ended.resolve();
						await release.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer already committed")]);

		const prompt = harness.session.prompt("start");
		await ended.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);

		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});

	it("derives aborted settlement from an abort during post-run compaction", async () => {
		const compactionStarted = deferred();
		const release = deferred();
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 40_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 150 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await release.promise;
						return {
							compaction: {
								summary: "post-run compaction",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		// The answer crosses the 50% threshold but fits in the window with the system prompt.
		harness.setResponses([fauxAssistantMessage("z".repeat(100_000))]);

		const prompt = harness.session.prompt("start");
		await compactionStarted.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("compaction_start").at(-1)?.reason).toBe("threshold");
		expect(harness.eventsOfType("compaction_end").at(-1)?.aborted).toBe(true);
		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});

	it("keeps steered input through an abort during post-run compaction and delivers it on the next turn", async () => {
		const harness = await createPostRunCompactionHarness(harnesses);

		const prompt = harness.session.prompt("start");
		await harness.compactionStarted.promise;
		const steer = harness.session.prompt("kept-input", { streamingBehavior: "steer" });
		await harness.intakeStarted.promise;
		// The user stops the run while its answer is committed and its post-run compaction is running. The engine records
		// no failure on that stopping path (the answered run just ends), so `aborted` cannot be read off the run's
		// outcome; the intake of the steer is still in flight and outlives the run.
		const abort = harness.session.abort();
		harness.release.resolve();
		await harness.runEnded.promise;
		expect(harness.session.runFailure).toBeUndefined();
		harness.intakeGate.resolve();
		await Promise.all([prompt, steer, abort]);
		await expectKeptInputIdle(harness);
	});

	it("keeps steered input through an abort that lands while the settlement waits for its intake", async () => {
		const harness = await createPostRunCompactionHarness(harnesses);

		const prompt = harness.session.prompt("start");
		await harness.compactionStarted.promise;
		const steer = harness.session.prompt("kept-input", { streamingBehavior: "steer" });
		await harness.intakeStarted.promise;
		harness.release.resolve();
		// The run answers and its post-run compaction finishes; the engine records no failure. Its settlement then waits
		// for the steer's intake, which is still in flight when the user stops the session.
		await harness.runEnded.promise;
		expect(harness.session.runFailure).toBeUndefined();
		// Let the settlement enter and block on that intake; the gate holds it there until the abort below.
		await new Promise((resolve) => setTimeout(resolve, 20));
		const abort = harness.session.abort();
		harness.intakeGate.resolve();
		await Promise.all([prompt, steer, abort]);
		await expectKeptInputIdle(harness);
	});

	async function expectKeptInputIdle(harness: PostRunCompactionHarness): Promise<void> {
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("agent_settled")[0]).toEqual({ type: "agent_settled", aborted: true });
		// Input kept through an abort must not launch a run of its own: one response consumed, the second still pending.
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);

		// And "kept" must not mean "dropped": it arrives on the next user turn, together with that turn's prompt.
		await harness.session.prompt("next-turn");
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["kept-input", "next-turn"]);
	}
});

interface PostRunCompactionHarness extends Harness {
	compactionStarted: Deferred;
	release: Deferred;
	intakeStarted: Deferred;
	intakeGate: Deferred;
	runEnded: Deferred;
}

/**
 * A session whose first answer overflows the context window, so the run is held by its post-run compaction; the
 * compaction and the intake of the `kept-input` steer can each be held and released by the test.
 */
async function createPostRunCompactionHarness(harnesses: Harness[]): Promise<PostRunCompactionHarness> {
	const compactionStarted = deferred();
	const release = deferred();
	const intakeStarted = deferred();
	const intakeGate = deferred();
	const runEnded = deferred();
	const harness = await createHarness({
		models: [{ id: "faux-1", contextWindow: 40_000, maxTokens: 100 }],
		settings: { compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 150 } },
		extensionFactories: [
			(pi) => {
				pi.on("input", async (event) => {
					// An input handler is asynchronous, so the steer can still be in intake when the run it was meant for ends.
					if (event.text === "kept-input") {
						intakeStarted.resolve();
						await intakeGate.promise;
					}
					return { action: "continue" as const };
				});
				pi.on("session_before_compact", async (event) => {
					compactionStarted.resolve();
					await release.promise;
					return {
						compaction: {
							summary: "post-run compaction",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					};
				});
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("z".repeat(152_000)), fauxAssistantMessage("second answer")]);
	harness.session.subscribe((event) => {
		if (event.type === "agent_end") runEnded.resolve();
	});
	return Object.assign(harness, { compactionStarted, release, intakeStarted, intakeGate, runEnded });
}
