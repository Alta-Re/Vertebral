import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@vertebral/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@vertebral/pi-ai";
import { MemoryStorage } from "@vertebral/pi-durable/storage/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { openDurableHost } from "../src/core/durable/host.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const sandboxOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("@vertebral/pi-codemode", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@vertebral/pi-codemode")>();
	return {
		...actual,
		CodemodeSandbox: class extends actual.CodemodeSandbox {
			constructor(options: ConstructorParameters<typeof actual.CodemodeSandbox>[0] = {}) {
				super(options);
				sandboxOptions.push(options as Record<string, unknown>);
			}
		},
	};
});

const directories: string[] = [];
const hosts: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function openHost() {
	const cwd = await mkdtemp(join(tmpdir(), "pi-durable-codemode-sandbox-"));
	directories.push(cwd);
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const host = await openDurableHost({ cwd, modelRuntime, model: faux.getModel(), storage: new MemoryStorage() });
	if (!host) throw new Error("expected a durable host");
	hosts.push(host);
	return { host, faux };
}

describe("durable codemode sandbox runtime assets", () => {
	// Regression test for the build-binaries smoke failure (v0.1.0): the durable host built its
	// CodemodeSandbox with no wasm, so the compiled binary fell back to resolving `quickjs-wasi`
	// from a node_modules directory that does not exist beside the executable.
	it("passes the configured QuickJS wasm to the durable sandbox, created on first script", async () => {
		sandboxOptions.length = 0;
		const { host, faux } = await openHost();

		// Listing tools must not construct the sandbox (and compile wasm) for a session that never runs a script.
		await host.conversation.agent(ctx);
		expect(sandboxOptions).toHaveLength(0);

		const call = fauxAssistantMessage(
			fauxToolCall("codemode", { code: 'text("sandbox probe");' }, { id: "call-1" }),
			{
				stopReason: "toolUse",
			},
		);
		faux.setResponses([call, fauxAssistantMessage("done")]);
		const submission = await host.conversation.submit({ type: "input", content: "Run codemode." }, ctx);
		expect((await submission.wait(ctx)).status).toBe("done");

		expect(sandboxOptions).toHaveLength(1);
		const wasm = sandboxOptions[0].wasm;
		expect(wasm).toBeInstanceOf(Promise);
		expect(await wasm).toBeInstanceOf(WebAssembly.Module);
		expect("workerUrl" in sandboxOptions[0]).toBe(true);
	});
});
