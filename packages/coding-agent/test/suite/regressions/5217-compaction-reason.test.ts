import { fauxAssistantMessage } from "@vertebral/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

interface RecordedCompactionEvent {
	type: "session_before_compact" | "session_compact";
	reason: "manual" | "threshold" | "overflow";
	willRetry: boolean;
}

function recordingExtension(recorded: RecordedCompactionEvent[]): ExtensionFactory {
	return (pi) => {
		pi.on("session_before_compact", async (event) => {
			recorded.push({ type: event.type, reason: event.reason, willRetry: event.willRetry });
			return {
				compaction: {
					summary: "summary from extension",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			};
		});
		pi.on("session_compact", async (event) => {
			recorded.push({ type: event.type, reason: event.reason, willRetry: event.willRetry });
		});
	};
}

async function createCompactionHarness(recorded: RecordedCompactionEvent[]): Promise<Harness> {
	const harness = await createHarness({
		models: [{ id: "faux-1", contextWindow: 100_000 }],
		settings: { compaction: { keepRecentTokens: 1, reserveTokens: 1 } },
		extensionFactories: [recordingExtension(recorded)],
	});
	harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	await harness.session.prompt("first");
	await harness.session.waitForIdle();
	await harness.session.prompt("second");
	await harness.session.waitForIdle();
	return harness;
}

// Regression coverage for #5217.
describe("issue #5217 compaction reason on extension events", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("reports manual reason for compact()", async () => {
		const recorded: RecordedCompactionEvent[] = [];
		const harness = await createCompactionHarness(recorded);
		harnesses.push(harness);

		await harness.session.compact();

		expect(recorded).toEqual([
			{ type: "session_before_compact", reason: "manual", willRetry: false },
			{ type: "session_compact", reason: "manual", willRetry: false },
		]);
		harness.setResponses([
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("summary from extension");
				return fauxAssistantMessage("answered after manual compaction");
			},
		]);
		await harness.session.prompt("third");
		await harness.session.waitForIdle();
		expect(await harness.session.getLastAssistantText()).toBe("answered after manual compaction");
	});

	it("reports threshold reason for auto-compaction", async () => {
		const recorded: RecordedCompactionEvent[] = [];
		const harness = await createCompactionHarness(recorded);
		harnesses.push(harness);
		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1, triggerPercent: 0 } });
		harness.setResponses([
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("summary from extension");
				return fauxAssistantMessage("answered after threshold compaction");
			},
		]);
		await harness.session.prompt("third");
		await harness.session.waitForIdle();
		expect(await harness.session.getLastAssistantText()).toBe("answered after threshold compaction");

		expect(recorded).toEqual([
			{ type: "session_before_compact", reason: "threshold", willRetry: false },
			{ type: "session_compact", reason: "threshold", willRetry: false },
		]);
	});

	it("reports overflow reason and willRetry for overflow recovery", async () => {
		const recorded: RecordedCompactionEvent[] = [];
		const harness = await createCompactionHarness(recorded);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("summary from extension");
				return fauxAssistantMessage("answered after overflow");
			},
		]);
		await harness.session.prompt("third");
		await harness.session.waitForIdle();
		expect(await harness.session.getLastAssistantText()).toBe("answered after overflow");

		expect(recorded).toEqual([
			{ type: "session_before_compact", reason: "overflow", willRetry: true },
			{ type: "session_compact", reason: "overflow", willRetry: true },
		]);
	});
});
