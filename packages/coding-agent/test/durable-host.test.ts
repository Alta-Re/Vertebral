import { BACKGROUND_CONTEXT } from "@vertebral/chord/context";
import { fauxAssistantMessage } from "@vertebral/pi-ai";
import { getModel } from "@vertebral/pi-ai/compat";
import { AssistantEntry, DEFAULT_COMPACTION_POLICY, UserEntry } from "@vertebral/pi-durable";
import { MemoryStorage } from "@vertebral/pi-durable/storage/memory";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	type DurableHost,
	type DurableHostOptions,
	openDurableHost,
	resolvePendingCompactionPolicy,
	toHarnessSettings,
	willTriggerBlockingCompaction,
} from "../src/core/durable/host.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createDurableAgentSession } from "./utilities/durable-agent-session.ts";
import { createTestResourceLoader } from "./utilities.ts";

const model = getModel("anthropic", "claude-sonnet-4-6")!;

async function createModelRuntime() {
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	return getModelRuntime(await createInMemoryModelRegistry(authStorage));
}

/** Every host in these tests is opened over `MemoryStorage`, so no test touches the filesystem. */
async function openHost(options: Pick<DurableHostOptions, "codemode" | "settingsManager"> = {}): Promise<DurableHost> {
	const host = await openDurableHost({
		modelRuntime: await createModelRuntime(),
		model,
		thinkingLevel: "high",
		cwd: process.cwd(),
		storage: new MemoryStorage(),
		...options,
	});
	if (host === undefined) throw new Error("expected a durable host");
	return host;
}

describe("durable host (P1)", () => {
	it("opens a harness and its root conversation over MemoryStorage", async () => {
		const host = await openHost();

		expect(host.harness).toBeDefined();
		expect(host.conversation).toBeDefined();
		// The root conversation is reserved and addressable, not just constructed in memory.
		expect(host.conversation.id).toBeTruthy();

		await host.close();
		await expect(host.harness.closed).resolves.toBeDefined();
	});

	it("offers codemode by default", async () => {
		const host = await openHost();
		const agent = await host.conversation.agent(BACKGROUND_CONTEXT);

		expect(agent.tools.map((tool) => tool.name)).toContain("codemode");
		await host.close();
	});

	it("withdraws codemode when the setting is false", async () => {
		const host = await openHost({ codemode: false });
		const agent = await host.conversation.agent(BACKGROUND_CONTEXT);

		expect(agent.tools.map((tool) => tool.name)).not.toContain("codemode");
		await host.close();
	});

	it("reads and validates live pi settings on each durable agent resolution", async () => {
		const getSettings = vi.fn<() => Settings>(() => ({ steeringMode: "all" }));
		const host = await openHost({ settingsManager: { getSettings } });
		try {
			getSettings.mockClear();
			await host.conversation.agent(BACKGROUND_CONTEXT);
			expect(getSettings).toHaveBeenCalled();
			getSettings.mockClear();
			await host.conversation.agent(BACKGROUND_CONTEXT);
			expect(getSettings).toHaveBeenCalled();
			getSettings.mockReturnValue({ compaction: { triggerPercent: 101 } });
			await expect(host.conversation.agent(BACKGROUND_CONTEXT)).rejects.toThrow(
				"Invalid compaction.triggerPercent setting: 101. Expected a number between 0 and 100.",
			);
		} finally {
			await host.close();
		}
	});

	it("maps only shared settings, pins background compaction off, and leaves absent fields to durable defaults", () => {
		const modelOverrides = { "faux/faux-1": { triggerPercent: 25.5, keepRecentTokens: 1000 } };
		expect(
			toHarnessSettings({
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				retry: { enabled: false, maxRetries: 0, baseDelayMs: 500, provider: { maxRetries: 2 } },
				compaction: { enabled: false, triggerPercent: 0, reserveTokens: 2048, modelOverrides },
				codemode: { mode: "only" },
			}),
		).toStrictEqual({
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 500 },
			// Deliberate override, not a durable default: Pi checks the blocking threshold, so durable's earlier
			// speculative compaction is switched off rather than inherited.
			compaction: { backgroundTokens: 0, enabled: false, triggerPercent: 0, reserveTokens: 2048, modelOverrides },
		});
		expect(toHarnessSettings({}).compaction).toStrictEqual({ backgroundTokens: 0 });
	});

	it.each([
		["triggerPercent", -0.1, "a number between 0 and 100"],
		["triggerPercent", 100.1, "a number between 0 and 100"],
		["triggerPercent", Number.NaN, "a number between 0 and 100"],
		["triggerPercent", Infinity, "a number between 0 and 100"],
		["reserveTokens", -1, "a non-negative safe integer"],
		["keepRecentTokens", 1.5, "a non-negative safe integer"],
	] as const)("rejects invalid %s (%s) in both settings layers", (field, value, expected) => {
		const invalid = { [field]: value };
		expect(() => toHarnessSettings({ compaction: invalid })).toThrow(
			`Invalid compaction.${field} setting: ${value}. Expected ${expected}.`,
		);
		expect(() => toHarnessSettings({ compaction: { modelOverrides: { "faux/faux-1": invalid } } })).toThrow(
			`Invalid compaction.modelOverrides["faux/faux-1"].${field} setting: ${value}. Expected ${expected}.`,
		);
	});

	it("closes the harness when the session is disposed", async () => {
		const host = await openHost();
		const session = createDurableAgentSession({
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.inMemory(),
			cwd: process.cwd(),
			modelRuntime: await createModelRuntime(),
			resourceLoader: createTestResourceLoader(),
			durable: host,
		});

		session.dispose();

		await expect(host.harness.closed).resolves.toBeDefined();
	});
});

describe("willTriggerBlockingCompaction", () => {
	it("blocks at the model's exact percentage threshold, not one token earlier", async () => {
		const host = await openHost({ codemode: false });
		try {
			const ctx = BACKGROUND_CONTEXT;
			const conversation = host.conversation;
			const answer = fauxAssistantMessage("Answer");
			await conversation.commit(async (tx) => {
				await tx.appendEntry(UserEntry, conversation.id, {
					model: [{ role: "user", content: "Question", timestamp: answer.timestamp }],
				});
				await tx.appendEntry(AssistantEntry, conversation.id, {
					model: [{ ...answer, usage: { ...answer.usage, totalTokens: 100_000 } }],
				});
			}, ctx);
			const view = await conversation.context(ctx);
			const agent = await conversation.agent(ctx);
			const settings = {
				compaction: {
					triggerPercent: 75,
					reserveTokens: 150_000,
					keepRecentTokens: 1,
					modelOverrides: { [`${model.provider}/${model.id}`]: { triggerPercent: 50 } },
				},
			};
			const blocks = (contextWindow: number) =>
				willTriggerBlockingCompaction(view, [], agent, { ...model, contextWindow }, settings);
			expect(blocks(200_002)).toBe(false);
			expect(blocks(200_000)).toBe(true);
			expect(blocks(0)).toBe(false);
		} finally {
			await host.close();
		}
	});
});

describe("resolvePendingCompactionPolicy", () => {
	it("resolves exact model overrides field by field before general policy", () => {
		const model = { provider: "faux", modelId: "family/model" };
		const key = "faux/family/model";
		const harness = {
			triggerPercent: 90,
			reserveTokens: 1000,
			modelOverrides: { [key]: { enabled: true, triggerPercent: 25, keepRecentTokens: 100 } },
		};
		const conversation = {
			enabled: false,
			triggerPercent: 75,
			keepRecentTokens: 200,
			modelOverrides: { [key]: { triggerPercent: 12.5 } },
		};
		expect(resolvePendingCompactionPolicy(harness, model, conversation)).toEqual({
			...DEFAULT_COMPACTION_POLICY,
			enabled: false,
			triggerPercent: 12.5,
			keepRecentTokens: 100,
			reserveTokens: 1000,
		});
		expect(resolvePendingCompactionPolicy(harness, model, { triggerPercent: 75 }).triggerPercent).toBe(25);
		expect(resolvePendingCompactionPolicy(harness, { ...model, modelId: "family/Model" }, conversation)).toEqual({
			...DEFAULT_COMPACTION_POLICY,
			enabled: false,
			triggerPercent: 75,
			keepRecentTokens: 200,
			reserveTokens: 1000,
		});
	});
});
