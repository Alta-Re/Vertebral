import { BACKGROUND_CONTEXT } from "@vertebral/chord/context";
import { getModel } from "@vertebral/pi-ai/compat";
import { MemoryStorage } from "@vertebral/pi-durable/storage/memory";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	type DurableHost,
	type DurableHostOptions,
	openDurableHost,
	toHarnessSettings,
} from "../src/core/durable/host.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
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

	it("reads pi settings on each durable agent resolution", async () => {
		const getSettings = vi.fn(() => ({ steeringMode: "all" as const }));
		const host = await openHost({ settingsManager: { getSettings } });
		try {
			getSettings.mockClear();
			await host.conversation.agent(BACKGROUND_CONTEXT);
			expect(getSettings).toHaveBeenCalled();
			getSettings.mockClear();
			await host.conversation.agent(BACKGROUND_CONTEXT);
			expect(getSettings).toHaveBeenCalled();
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
