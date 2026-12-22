import { fauxAssistantMessage, type Message } from "@vertebral/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionBeforeCompactEvent } from "../../src/core/extensions/index.ts";
import { createHarness, type Harness } from "./harness.ts";

async function seedDurableHistory(harness: Harness, totalTokens: number): Promise<string> {
	const model = harness.session.model!;
	const messages = ["old", "recent"].flatMap((label): Message[] => {
		const assistant = fauxAssistantMessage(label.padEnd(400, "y"));
		return [
			{ role: "user", content: label.padEnd(400, "x"), timestamp: Date.now() },
			{
				...assistant,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...assistant.usage, input: totalTokens, totalTokens },
			},
		];
	});
	await harness.seedMessages(messages);
	const { entries } = await harness.session.getSessionEntries();
	const recent = entries.findLast((entry) => entry.type === "message" && entry.message.role === "user");
	if (!recent) throw new Error("Missing recent seed user entry");
	return recent.id;
}

// Regression coverage for #8133.
describe("AgentSession compaction model overrides", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it.each(["manual", "pre-prompt", "post-run", "overflow"] as const)(
		"uses model compaction settings for %s compaction and extension preparation",
		async (path) => {
			const preparations: SessionBeforeCompactEvent[] = [];
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 40_000 }],
				tools: [],
				settings: {
					compaction: {
						enabled: path !== "manual",
						triggerPercent: 99,
						reserveTokens: 10,
						keepRecentTokens: 20000,
						modelOverrides: { "faux/faux-1": { triggerPercent: 95, reserveTokens: 2000, keepRecentTokens: 150 } },
					},
				},
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							preparations.push(event);
							return {
								compaction: {
									summary: "compacted history",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			const recentUserId = await seedDurableHistory(harness, path === "pre-prompt" ? 38_500 : 650);

			if (path === "manual") {
				await harness.session.compact();
			} else {
				harness.setResponses(
					path === "overflow"
						? [
								fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
								fauxAssistantMessage("recovered"),
							]
						: [fauxAssistantMessage(path === "post-run" ? "z".repeat(152_000) : "done")],
				);
				await harness.session.prompt("continue");
				await harness.session.waitForIdle();
			}

			expect(preparations).toHaveLength(1);
			expect(preparations[0]?.preparation.settings).toEqual({
				enabled: path !== "manual",
				triggerPercent: 95,
				reserveTokens: 2000,
				keepRecentTokens: 150,
			});
			expect(preparations[0]?.reason).toBe(
				path === "manual" ? "manual" : path === "overflow" ? "overflow" : "threshold",
			);
			if (path === "manual" || path === "pre-prompt") {
				expect(preparations[0]?.preparation.firstKeptEntryId).toBe(recentUserId);
			}
			expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({
				aborted: false,
				willRetry: path === "overflow",
				result: { summary: "compacted history" },
			});
			expect(harness.getPendingResponseCount()).toBe(0);
		},
	);

	it("uses the newly selected model without changing ordinary settings", async () => {
		const harness = await createHarness({
			models: [
				{ id: "small", contextWindow: 40_000 },
				{ id: "big", contextWindow: 100_000 },
			],
			tools: [],
			settings: {
				compaction: {
					triggerPercent: 95,
					reserveTokens: 10,
					modelOverrides: { "faux/big": { triggerPercent: 20, reserveTokens: 80_000, keepRecentTokens: 150 } },
				},
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "big model summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		await seedDurableHistory(harness, 25_000);
		harness.setResponses([fauxAssistantMessage("small response"), fauxAssistantMessage("big response")]);
		await harness.session.prompt("continue on small");
		await harness.session.waitForIdle();
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		// Retain usage from the small model: the next check must use the active big model's policy.
		await seedDurableHistory(harness, 25_000);
		await harness.session.setModel(harness.getModel("big")!);
		await harness.session.prompt("continue on big");
		await harness.session.waitForIdle();
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")[0]?.result?.summary).toBe("big model summary");
		expect(harness.settingsManager.getCompactionReserveTokens()).toBe(10);
		await harness.session.setModel(harness.getModel("small")!);
		expect(harness.settingsManager.getCompactionReserveTokens(harness.session.model)).toBe(10);
	});

	it("captures model identity before awaiting summarization auth", async () => {
		const harness = await createHarness({
			models: [{ id: "first" }, { id: "second" }],
			settings: {
				compaction: {
					modelOverrides: {
						"faux/first": { reserveTokens: 2000, keepRecentTokens: 150 },
						"faux/second": { reserveTokens: 4000, keepRecentTokens: 20000 },
					},
				},
			},
		});
		harnesses.push(harness);
		await seedDurableHistory(harness, 650);
		const getAuth = harness.session.modelRuntime.getAuth.bind(harness.session.modelRuntime);
		const auth = vi.spyOn(harness.session.modelRuntime, "getAuth").mockImplementation(async (model, ...args) => {
			harness.session.agent.state.model = harness.getModel("second")!;
			return getAuth(model, ...args);
		});
		const requests: string[] = [];
		harness.setResponses([
			(_context, _options, _state, model) => {
				requests.push(model.id);
				return fauxAssistantMessage("summary");
			},
		]);
		await harness.session.compact();
		expect(auth).toHaveBeenCalled();
		expect(requests).toEqual(["first"]);
	});
});
