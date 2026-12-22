/**
 * The durable wire (packet P1).
 *
 * Opens exactly one durable `Harness` beside a coding-agent session and hands back its root conversation.
 * The durable conversation owns run admission, the inbox, and the adopted presentation state.
 *
 * Kept deliberately small. Every capability here is durable's; this file only selects, adapts and owns lifecycle.
 */

import { BACKGROUND_CONTEXT } from "@vertebral/chord/context";
import { copyJson } from "@vertebral/chord/json";
import type { AgentMessage } from "@vertebral/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	declarationsEqual,
	getCurrentSystemMessage,
	getCurrentTools,
	getSystemMessageText,
	lazyStream,
	type Message,
	type Model,
	type Models,
	type ModelsSimpleStreamOptions,
	type ModelType,
	type ModelTypeMap,
	type SystemMessage,
	type ThinkingLevel,
	type Tool,
	type ToolReference,
	toToolDeclaration,
} from "@vertebral/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@vertebral/pi-ai/utils/estimate";
import { CodemodeSandbox, loadQuickJSWasm } from "@vertebral/pi-codemode";
import {
	type Agent,
	type AgentState,
	CompactionEntry,
	type CompactionPolicy,
	type CompactionSettings,
	type ContextEdit,
	type ContextView,
	type Conversation,
	type ConversationId,
	createRegistry,
	DEFAULT_COMPACTION_POLICY,
	type EntryDraft,
	type EntryId,
	type Extension,
	GenerationTask,
	Harness,
	type HarnessSettings,
	type Harness as HarnessType,
	InboxDoc,
	type InputSubmissionDraft,
	LiveDoc,
	type ModelRef,
	type Registry,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	SystemEntry,
	type ToolNamespace,
	type ToolRegistration,
	type TypedEntryDraft,
	UserEntry,
} from "@vertebral/pi-durable";
import { createCodemodeExtension } from "@vertebral/pi-durable/codemode";
import { NodeExecutionEnv } from "@vertebral/pi-durable/env/node";
import { openNodeJsonlStorage } from "@vertebral/pi-durable/storage/jsonl/node";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { convertToLlm } from "../messages.ts";
import type { ModelRuntime } from "../model-runtime.ts";
import { type Settings, type SettingsManager, validateCompactionSettings } from "../settings-manager.ts";
import { isVirtualModel, type ModelRoute } from "../virtual-models.ts";
import { CUSTOM_ENTRY_KIND } from "./events.ts";
import { ConversationMirror } from "./mirror.ts";
import { lockDurableStorage } from "./storage-lock.ts";
import { adaptToolDefinition, createDurableBuiltinTools } from "./tools.ts";

/** `Harness.open`'s first parameter, without importing durable's whole storage surface. */
type StorageArg = Parameters<typeof Harness.open>[0];

/** Default budget for a codemode sandbox, matching the p2 worker's conservative choice. */
const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

const BASE_TOOLS_EXTENSION = "pi-coding-agent-tools";
const EXTENSION_TOOLS_NAME = "pi-coding-agent-extension-tools";
const NAMESPACED_TOOLS_PREFIX = "pi-coding-agent-tools:";
export const CODEMODE_INTERNAL_PREFIX = "pi.codemode.";

/**
 * Other names each namespace answers to, per registry. Durable's `ToolNamespace` carries only the name, description, and
 * instructions (the shape the registry is read with), so codemode's `describeNamespace()` and `searchTools()` get the
 * aliases of the tools that declare them from here, as the tools are synchronized.
 */
const namespaceAliasesByRegistry = new WeakMap<Registry, ReadonlyMap<string, readonly string[]>>();

export interface DurableHostOptions {
	/**
	 * pi's model/auth runtime. It already implements the `Models` interface durable's `HarnessOptions.models`
	 * requires, so it is passed through as-is rather than wrapped in an adapter.
	 */
	readonly modelRuntime: ModelRuntime;
	/** Supply current pi settings whenever the harness reads its settings. */
	readonly settingsManager?: Pick<SettingsManager, "getSettings">;
	/** Model recorded as the root conversation's initial choice. */
	readonly model?: Model<any>;
	readonly thinkingLevel?: ThinkingLevel;
	/** Working directory the root conversation starts in, and the cwd its execution environment sees. */
	readonly cwd: string;
	/** Tools collected by the SDK; standalone hosts default to pi's built-ins. */
	readonly toolDefinitions?: readonly ToolDefinition[];
	/** Supplies the legacy session fields used by SDK and extension tool definitions. */
	readonly createToolContext?: () => ExtensionContext | undefined;
	/** Called after an adapted tool's execute() resolves so pending session configuration commits before the next turn. */
	readonly onAfterToolExecute?: () => Promise<void> | void;
	/** Decorate provider streamSimple options (timeouts, headers, response/stream-event hooks). */
	readonly prepareStreamOptions?: (options: ModelsSimpleStreamOptions | undefined) => ModelsSimpleStreamOptions;
	/**
	 * Called with every session generation request (durable's `streamSimple`), before it is dispatched.
	 * Durable's only `completeSimple` caller is compaction, so this is the same boundary the legacy
	 * `Agent` stream function used to observe session requests.
	 */
	readonly onSessionRequest?: (
		model: Model<Api>,
		context: Context,
		options: ModelsSimpleStreamOptions | undefined,
	) => void;
	/**
	 * Install durable's codemode extension. Defaults to `true`, which is the product decision for this release:
	 * codemode is a tool exposure plus a durable extension, not a run mode.
	 */
	readonly codemode?: boolean;
	/** Test seam: pass `MemoryStorage` to keep the filesystem untouched. */
	readonly storage?: StorageArg;
	/** Directory for the default JSONL storage when `storage` is not supplied. */
	readonly storageDirectory?: string;
	/** An index link requires its original root; only an unlinked session may seed a root from JSONL. */
	readonly transcript?:
		| { kind: "linked"; conversationId?: ConversationId }
		| { kind: "legacy"; messages: readonly AgentMessage[] };
	readonly codemodeMemoryLimitBytes?: number;
}

/** Resolves a virtual model to a physical model and thinking level for one durable generation request. */
export type DurableVirtualModelRouter = (
	model: Model<Api>,
	messages: readonly Message[],
	options: ModelsSimpleStreamOptions | undefined,
) => Promise<ModelRoute>;

export interface DurableHost {
	readonly harness: HarnessType;
	readonly conversation: Conversation;
	readonly mirror: ConversationMirror;
	readonly registry: Registry;
	selectConversation(conversation: Conversation): Promise<void>;
	/** Record the caller-supplied model object corresponding to durable's configured ModelRef. */
	setSelectedModel(model: Model<Api> | undefined): void;
	/** Install the session's virtual-model router for generation and standalone completions. */
	setVirtualModelRouter(router: DurableVirtualModelRouter | undefined, directRouter?: DurableVirtualModelRouter): void;
	/** Install the standalone completion adapter used by coding-agent compaction. */
	setCompactionCompletion(complete: Models["completeSimple"]): void;
	/** Observe raw provider stream events for active generations so live deltas surface before durable's partial interval. */
	setStreamEventObserver(observer: ((event: AssistantMessageEvent) => void) | undefined): void;
	/** Resolve durable's ModelRef to the selected model object or the model catalog. */
	resolveModel(ref: ModelRef): Model<Api> | undefined;
	/** Resolve and render the current system sections without advancing the conversation. */
	getSystemPrompt(): Promise<string>;
	/**
	 * Atomically commit any pending `pi.system` baseline or delta together with a starting user input and run start
	 * in a single durable transaction. Returns the placed submission ID when committed, or `undefined` when the caller
	 * should fall back to `conversation.submit()` (nothing pending, blocking compaction pending, non-starting mode,
	 * busy run, non-empty inbox, or concurrent append).
	 */
	submitStartingInput(draft: InputSubmissionDraft): Promise<SubmissionId | undefined>;
	/**
	 * Atomically commit any pending `pi.system` baseline or delta together with starting write entries and run start
	 * in a single durable transaction. Returns `false` when the caller should fall back to separate writes + `continue`.
	 */
	startWithWrites(entries: readonly EntryDraft[]): Promise<boolean>;
	/** Closes the sandbox then the harness. Idempotent; a second call resolves without doing anything. */
	close(): Promise<void>;
}

/**
 * Open a durable host; a conversation without a model can be configured later.
 *
 * Failures propagate: a harness that cannot open is a real defect and must be visible, not swallowed into a
 * silently-absent wire.
 */
export async function openDurableHost(options: DurableHostOptions): Promise<DurableHost> {
	if (options.storage !== undefined) return openHost(options, options.storage);
	const directory = options.storageDirectory;
	if (directory === undefined) {
		throw new Error("openDurableHost: either `storage` or `storageDirectory` must be provided");
	}
	const release = await lockDurableStorage(directory);
	try {
		const storage = await openNodeJsonlStorage(directory, BACKGROUND_CONTEXT, { fsync: true });
		try {
			const host = await openHost(options, storage);
			let closing: Promise<void> | undefined;
			return {
				...host,
				get conversation() {
					return host.conversation;
				},
				get mirror() {
					return host.mirror;
				},
				close() {
					closing ??= host.close().finally(release);
					return closing;
				},
			};
		} catch (error) {
			await storage.close(BACKGROUND_CONTEXT);
			throw error;
		}
	} catch (error) {
		await release();
		throw error;
	}
}

async function openHost(options: DurableHostOptions, storage: StorageArg): Promise<DurableHost> {
	// Created on first use: loading the QuickJS wasm compiles it, which a session that never runs a script
	// does not need. The wasm path and worker entry come from config so a compiled binary (Bun or bundled
	// Node) loads the embedded copies instead of resolving `quickjs-wasi` from a node_modules directory
	// that does not exist there (build-binaries smoke: `Failed to load QuickJS: Cannot find module
	// 'quickjs-wasi/quickjs.wasm'`).
	let sandbox: CodemodeSandbox | undefined;
	const getSandbox = (): CodemodeSandbox => {
		if (sandbox === undefined) {
			sandbox = new CodemodeSandbox({
				memoryLimitBytes: options.codemodeMemoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
				wasm: loadQuickJSWasm(getQuickJSWasmPath()),
				workerUrl: getCodemodeWorkerSpecifier(),
			});
		}
		return sandbox;
	};

	const registry = createRegistry();
	registry.install({
		name: BASE_TOOLS_EXTENSION,
		// Durable owns the `codemode` name, even when the SDK loads pi's legacy codemode extension.
		tools: (options.toolDefinitions ?? createDurableBuiltinTools(options.cwd))
			.filter((definition) => definition.name !== "codemode")
			.map((definition) => adaptToolDefinition(definition, options.createToolContext, options.onAfterToolExecute)),
	});
	// "codemode on by default": installed unless explicitly switched off. Absent the extension the model is never
	// offered the `codemode` tool, which is the only mechanism this release needs.
	if (options.codemode !== false) {
		registry.install(
			createCodemodeExtension({
				get sandbox() {
					return getSandbox();
				},
				aliasesOf: (namespace) => namespaceAliasesByRegistry.get(registry)?.get(namespace),
				parentScopedDetails: true,
				aggregateModelUsage: true,
			}),
		);
	}

	let selectedModel: Model<Api> | undefined = options.model;
	let virtualModelRouter: DurableVirtualModelRouter | undefined;
	let directVirtualModelRouter: DurableVirtualModelRouter | undefined;
	let streamEventObserver: ((event: AssistantMessageEvent) => void) | undefined;
	let completeCompaction: Models["completeSimple"] = (model, context, streamOptions) =>
		options.modelRuntime.completeSimple(model, context, streamOptions);
	const resolveModel = (providerId: string, modelId: string): Model<Api> | undefined =>
		selectedModel && selectedModel.provider === providerId && selectedModel.id === modelId
			? selectedModel
			: options.modelRuntime.getModel(providerId, modelId);
	const resolveForHarness = (providerId: string, modelId: string): Model<Api> | undefined => {
		const model = resolveModel(providerId, modelId);
		// A virtual model's declared contextWindow is display metadata only; real compaction limits belong
		// to the routed physical model, so hide it from durable's pre-routing threshold check.
		return model && isVirtualModel(model) ? { ...model, contextWindow: 0 } : model;
	};
	// Delegate dynamically to `options.modelRuntime` so provider overrides and spies take effect immediately,
	// while preserving caller-supplied model objects that are not in the catalog or were mutated in place.
	const models: Models = {
		getProviders: () => options.modelRuntime.getProviders(),
		getProvider: (id) => options.modelRuntime.getProvider(id),
		getModels: (provider) => options.modelRuntime.getModels(provider),
		getModel: (provider, id) => resolveForHarness(provider, id),
		getModelsOfType: (type, provider) => options.modelRuntime.getModelsOfType(type, provider),
		getModelOfType: <TType extends ModelType>(
			type: TType,
			provider: string,
			id: string,
		): ModelTypeMap[TType] | undefined =>
			type === "chat"
				? (resolveForHarness(provider, id) as ModelTypeMap[TType] | undefined)
				: options.modelRuntime.getModelOfType(type, provider, id),
		getAllModels: (provider) => options.modelRuntime.getAllModels(provider),
		refresh: (refreshOptions) => options.modelRuntime.refresh(refreshOptions),
		checkAuth: (providerId, authOptions) => options.modelRuntime.checkAuth(providerId, authOptions),
		getAvailable: (providerId, authOptions) => options.modelRuntime.getAvailable(providerId, authOptions),
		getAvailableOfType: (type, providerId, authOptions) =>
			options.modelRuntime.getAvailableOfType(type, providerId, authOptions),
		getAllAvailable: (providerId, authOptions) => options.modelRuntime.getAllAvailable(providerId, authOptions),
		getAuth: options.modelRuntime.getAuth.bind(options.modelRuntime),
		login: (providerId, type, interaction, loginOptions) =>
			options.modelRuntime.login(providerId, type, interaction, loginOptions),
		logout: (providerId, authOptions) => options.modelRuntime.logout(providerId, authOptions),
		stream: (model, context, streamOptions) => options.modelRuntime.stream(model, context, streamOptions),
		complete: (model, context, streamOptions) => options.modelRuntime.complete(model, context, streamOptions),
		streamSimple: (model, context, streamOptions) => {
			options.onSessionRequest?.(model, context, streamOptions);
			const decorate = (requestOptions: ModelsSimpleStreamOptions | undefined) =>
				options.prepareStreamOptions ? options.prepareStreamOptions(requestOptions) : requestOptions;
			const observer = streamEventObserver ? { onEvent: streamEventObserver } : undefined;
			if (isVirtualModel(model) && virtualModelRouter) {
				const realVirtual = resolveModel(model.provider, model.id) ?? model;
				const router = virtualModelRouter;
				return lazyStream(
					realVirtual,
					async () => {
						const route = await router(realVirtual, context.messages, streamOptions);
						const reasoning = route.thinkingLevel === "off" ? undefined : route.thinkingLevel;
						// Caller credentials belong to the virtual model's provider; another provider resolves its own.
						const { apiKey, headers, env, ...rest } = streamOptions ?? {};
						const auth = route.model.provider === realVirtual.provider ? { apiKey, headers, env } : {};
						return options.modelRuntime.streamSimple(
							route.model,
							context,
							decorate({ ...rest, ...auth, reasoning }),
						);
					},
					observer,
					streamOptions?.signal,
				);
			}
			const preparedOptions = decorate(streamOptions);
			if (observer) {
				return lazyStream(
					model,
					async () => options.modelRuntime.streamSimple(model, context, preparedOptions),
					observer,
					streamOptions?.signal,
				);
			}
			return options.modelRuntime.streamSimple(model, context, preparedOptions);
		},
		completeSimple: async (model, context, streamOptions) => {
			if (!isVirtualModel(model) || !directVirtualModelRouter) {
				return completeCompaction(model, context, streamOptions);
			}
			const realVirtual = resolveModel(model.provider, model.id) ?? model;
			const route = await directVirtualModelRouter(realVirtual, context.messages, streamOptions);
			const { apiKey, headers, env, ...rest } = streamOptions ?? {};
			const auth = route.model.provider === realVirtual.provider ? { apiKey, headers, env } : {};
			const maxTokens = rest.maxTokens;
			return completeCompaction(route.model, context, {
				...rest,
				...auth,
				...(maxTokens !== undefined && route.model.maxTokens > 0
					? { maxTokens: Math.min(maxTokens, route.model.maxTokens) }
					: {}),
				reasoning: route.thinkingLevel === "off" ? undefined : route.thinkingLevel,
			});
		},
		streamDeferred: (model, handle, deferredOptions) =>
			options.modelRuntime.streamDeferred(model, handle, deferredOptions),
		fetchDeferred: (model, handle, deferredOptions) =>
			options.modelRuntime.fetchDeferred(model, handle, deferredOptions),
		cancelDeferred: (model, handle, deferredOptions) =>
			options.modelRuntime.cancelDeferred(model, handle, deferredOptions),
		generateImages: (model, context, imageOptions) =>
			options.modelRuntime.generateImages(model, context, imageOptions),
		classify: (model, context, classifyOptions) => options.modelRuntime.classify(model, context, classifyOptions),
	};

	const env = () => new NodeExecutionEnv({ cwd: options.cwd });
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			env,
			settings: () => {
				const s = options.settingsManager?.getSettings();
				return s ? toHarnessSettings(s) : undefined;
			},
		},
		BACKGROUND_CONTEXT,
	);

	let { conversation, mirror } = await (async () => {
		try {
			const conversation = await openRoot(harness, options);
			const mirror = await ConversationMirror.attach(harness, conversation.id, BACKGROUND_CONTEXT);
			return { conversation, mirror };
		} catch (error) {
			await harness.close(BACKGROUND_CONTEXT);
			throw error;
		}
	})();
	const planPendingStart = async (
		target: Conversation,
	): Promise<{ planned: TypedEntryDraft<never>[]; expectedLatest: EntryId | undefined } | undefined> => {
		const ctx = BACKGROUND_CONTEXT;
		const agent = await target.agent(ctx);
		const view = await target.context(ctx);
		const shown = replaySystemSections(view.messages);
		const input = {
			conversationId: target.id,
			agent,
			env: env(),
			shown: Object.fromEntries(shown),
			read: harness,
		};
		const desired = new Map<string, string>();
		for (const section of agent.sections) {
			let text: string | undefined;
			try {
				const rendered = await section.render(input, ctx);
				text =
					rendered === undefined || section.tag === false
						? rendered
						: `<${section.key}>\n${rendered}\n</${section.key}>`;
			} catch (error) {
				if (ctx.abortSignal?.aborted) throw error;
				console.error(`Could not render system prompt section ${section.key}`, error);
				text = shown.get(section.key);
			}
			if (text !== undefined) desired.set(section.key, text);
		}
		const planned = planPendingSystemEntries(view, desired, agent.tools, Date.now());
		if (planned.length === 0) return undefined;
		// When existing history already crosses the blocking compaction threshold, let `GenerationTask.phases.prepare`
		// compact the unperturbed transcript first instead of appending a tail `pi.system` entry that shifts `selectCut`.
		if (
			willTriggerBlockingCompaction(
				view,
				planned,
				agent,
				agent.model ? resolveForHarness(agent.model.provider, agent.model.modelId) : undefined,
				options.settingsManager?.getSettings(),
			)
		) {
			return undefined;
		}
		const expectedLatest = view.entries.reduce<EntryId | undefined>(
			(latest, entry) => (latest === undefined || entry.id > latest ? entry.id : latest),
			undefined,
		);
		return { planned, expectedLatest };
	};
	let closing: Promise<void> | undefined;
	return {
		harness,
		get conversation() {
			return conversation;
		},
		get mirror() {
			return mirror;
		},
		registry,
		async selectConversation(next) {
			const nextMirror = await ConversationMirror.attach(harness, next.id, BACKGROUND_CONTEXT);
			mirror.detach();
			conversation = next;
			mirror = nextMirror;
		},
		setSelectedModel(model) {
			selectedModel = model;
		},
		setVirtualModelRouter(router, directRouter) {
			virtualModelRouter = router;
			directVirtualModelRouter = directRouter;
		},
		setCompactionCompletion(complete) {
			completeCompaction = complete;
		},
		setStreamEventObserver(observer) {
			streamEventObserver = observer;
		},
		resolveModel(ref) {
			return resolveModel(ref.provider, ref.modelId);
		},
		async getSystemPrompt(): Promise<string> {
			const ctx = BACKGROUND_CONTEXT;
			const agent = await conversation.agent(ctx);
			const view = await conversation.context(ctx);
			const replayed = getCurrentSystemMessage(view.messages);
			// Replaying a transcript has already consumed all section deletions.
			const shown = Object.fromEntries(
				Object.entries(replayed?.sections ?? {}).flatMap(([key, text]) => (text === null ? [] : [[key, text]])),
			);
			const input = { conversationId: conversation.id, agent, env: env(), shown, read: harness };
			const sections: [string, string][] = [];
			for (const section of agent.sections) {
				let text: string | undefined;
				try {
					const rendered = await section.render(input, ctx);
					text =
						rendered === undefined || section.tag === false
							? rendered
							: `<${section.key}>\n${rendered}\n</${section.key}>`;
				} catch (error) {
					console.error(`Could not render system prompt section ${section.key}`, error);
					text = shown[section.key];
				}
				if (text !== undefined) sections.push([section.key, text]);
			}
			return getSystemMessageText({
				role: "system",
				content: replayed?.content ?? "",
				timestamp: replayed?.timestamp ?? 0,
				sections: Object.fromEntries(sections),
			});
		},
		async submitStartingInput(draft: InputSubmissionDraft): Promise<SubmissionId | undefined> {
			if (draft.whenIdle === "queue" || draft.whenIdle === "reject") return undefined;
			const ctx = BACKGROUND_CONTEXT;
			const target = conversation;
			const pending = await planPendingStart(target);
			if (!pending) return undefined;
			harness.resume();
			return target.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, target.id);
				if (live.run !== undefined) return undefined;
				const inbox = await tx.doc(InboxDoc, target.id);
				if (inbox.items.length > 0) return undefined;
				if ((await tx.latestEntryId(target.id)) !== pending.expectedLatest) return undefined;
				let first: EntryId | undefined;
				for (const sysDraft of pending.planned) {
					const sysEntry = await tx.appendEntry(SystemEntry, target.id, sysDraft);
					first ??= sysEntry.id;
				}
				const userEntry = await tx.appendEntry(UserEntry, target.id, {
					model: [{ role: "user", content: draft.content, timestamp: Date.now() }],
				});
				first ??= userEntry.id;
				const submission = await tx.createSubmission({
					conversationId: target.id,
					type: "input",
					status: "placed",
					entry: userEntry.id,
				});
				const taskId = await tx.createTask(
					GenerationTask,
					{},
					{ ownership: { kind: "conversation" }, conversationId: target.id },
				);
				live.run = { taskId, inputs: [submission.id], turns: 0, first };
				delete live.runFailure;
				return submission.id;
			}, ctx);
		},
		async startWithWrites(entries: readonly EntryDraft[]): Promise<boolean> {
			const ctx = BACKGROUND_CONTEXT;
			const target = conversation;
			const pending = await planPendingStart(target);
			if (!pending) return false;
			harness.resume();
			return target.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, target.id);
				if (live.run !== undefined) return false;
				const inbox = await tx.doc(InboxDoc, target.id);
				if (inbox.items.length > 0) return false;
				if ((await tx.latestEntryId(target.id)) !== pending.expectedLatest) return false;
				let first: EntryId | undefined;
				for (const sysDraft of pending.planned) {
					const sysEntry = await tx.appendEntry(SystemEntry, target.id, sysDraft);
					first ??= sysEntry.id;
				}
				for (const draft of entries) {
					const written = await tx.appendEntry(target.id, draft);
					first ??= written.id;
					await tx.createSubmission({
						conversationId: target.id,
						type: "write",
						status: "done",
						entry: written.id,
					});
				}
				const cont = await tx.createSubmission({
					conversationId: target.id,
					type: "continue",
					status: "placed",
				});
				const taskId = await tx.createTask(
					GenerationTask,
					{},
					{ ownership: { kind: "conversation" }, conversationId: target.id },
				);
				live.run = { taskId, inputs: [cont.id], turns: 0, first: live.runFailure?.first ?? first };
				delete live.runFailure;
				return true;
			}, ctx);
		},
		close(): Promise<void> {
			streamEventObserver = undefined;
			closing ??= (async () => {
				await sandbox?.close().catch(() => {});
				await harness.close(BACKGROUND_CONTEXT);
			})();
			return closing;
		},
	};
}

type PendingToolChanges = { readonly toolsRemoved: ToolReference[]; readonly toolsAdded: Tool[] };

function replaySystemSections(messages: readonly Message[]): Map<string, string> {
	const shown = new Map<string, string>();
	for (const message of messages) {
		if (message.role !== "system" || message.sections === undefined) continue;
		for (const [key, value] of Object.entries(message.sections)) {
			if (value === null) shown.delete(key);
			else shown.set(key, value);
		}
	}
	return shown;
}

/** Match durable's `planSystemEntries` so `GenerationTask.phases.prepare` sees no diff after a pre-input commit. */
function planPendingSystemEntries(
	view: ContextView,
	desired: ReadonlyMap<string, string>,
	tools: readonly Tool[],
	timestamp: number,
): TypedEntryDraft<never>[] {
	const head = view.head;
	if (
		head !== undefined &&
		!(CompactionEntry.is(head) && view.contributions[0]?.[0]?.role === "system") &&
		!view.entries.some((entry) => SystemEntry.is(entry) && entry.id > head.id)
	) {
		const edits: ContextEdit[] = view.entries
			.filter((entry) => SystemEntry.is(entry))
			.map((entry) => ({ target: entry.id, action: "omit" }));
		const baseline = createSystemEntryDraft(
			Object.fromEntries(desired),
			{ toolsRemoved: [], toolsAdded: tools.map(toToolDeclaration) },
			timestamp,
		);
		return [edits.length === 0 ? baseline : { ...baseline, edits }];
	}
	const sections = planSectionPatches(replaySystemSections(view.messages), desired);
	const changes = planToolChanges(getCurrentTools(view.messages), tools);
	if (changes.toolsRemoved.length === 0 && changes.toolsAdded.length === 0) {
		return sections.map((patch) => createSystemEntryDraft(patch, undefined, timestamp));
	}
	if (sections.length === 0) return [createSystemEntryDraft(undefined, changes, timestamp)];
	return sections.map((patch, index) =>
		createSystemEntryDraft(patch, index === sections.length - 1 ? changes : undefined, timestamp),
	);
}

function planToolChanges(offered: readonly Tool[], desired: readonly Tool[]): PendingToolChanges {
	const wanted = new Map(desired.map((tool) => [tool.name, tool]));
	const kept = offered.filter((tool) => {
		const next = wanted.get(tool.name);
		return next !== undefined && declarationsEqual(tool, next);
	});
	const keptNames = new Set(kept.map((tool) => tool.name));
	const added = desired.filter((tool) => !keptNames.has(tool.name));
	const replayed = [...kept, ...added];
	if (replayed.some((tool, index) => tool.name !== desired[index]!.name)) {
		return {
			toolsRemoved: offered.map((tool) => ({ name: tool.name })),
			toolsAdded: desired.map(toToolDeclaration),
		};
	}
	return {
		toolsRemoved: offered.filter((tool) => !keptNames.has(tool.name)).map((tool) => ({ name: tool.name })),
		toolsAdded: added.map(toToolDeclaration),
	};
}

function planSectionPatches(
	shown: ReadonlyMap<string, string>,
	desired: ReadonlyMap<string, string>,
): Record<string, string | null>[] {
	const patchedOrder = [
		...[...shown.keys()].filter((key) => desired.has(key)),
		...[...desired.keys()].filter((key) => !shown.has(key)),
	];
	const desiredOrder = [...desired.keys()];
	if (patchedOrder.some((key, index) => key !== desiredOrder[index])) {
		return [Object.fromEntries([...shown.keys()].map((key) => [key, null])), Object.fromEntries(desired)];
	}
	const patch: Record<string, string | null> = {};
	for (const [key, value] of shown) {
		const next = desired.get(key);
		if (next !== value) patch[key] = next ?? null;
	}
	for (const [key, value] of desired) if (!shown.has(key)) patch[key] = value;
	return Object.keys(patch).length === 0 ? [] : [patch];
}

/** Whether the pending model context would cause a blocking compaction before generation. */
export function willTriggerBlockingCompaction(
	view: ContextView,
	planned: readonly TypedEntryDraft<never>[],
	agent: Agent,
	model: Model<Api> | undefined,
	settings: Settings | undefined,
): boolean {
	if (!agent.model || !model || model.contextWindow <= 0) return false;
	const policy = resolvePendingCompactionPolicy(
		settings ? toHarnessSettings(settings).compaction : undefined,
		agent.model,
		agent.compaction,
	);
	if (!policy.enabled) return false;
	const extra = planned.flatMap((entry) => entry.model ?? []);
	const threshold = (model.contextWindow * policy.triggerPercent) / 100;
	return estimatePendingContext(view, extra) >= threshold && hasCompactableHistory(view, policy.keepRecentTokens);
}

/** Resolve the effective policy for the pending generation model. */
export function resolvePendingCompactionPolicy(
	harnessCompaction: CompactionSettings | undefined,
	model: ModelRef,
	conversation: CompactionSettings | undefined,
): CompactionPolicy {
	const key = `${model.provider}/${model.modelId}`;
	const harness = { ...DEFAULT_COMPACTION_POLICY, ...harnessCompaction };
	const conversationModel = conversation?.modelOverrides?.[key];
	const layers: readonly (Partial<CompactionPolicy> | undefined)[] = [
		conversationModel,
		harness.modelOverrides?.[key],
		conversation,
	];
	const field = <K extends keyof CompactionPolicy>(name: K): CompactionPolicy[K] =>
		layers.find((layer) => layer?.[name] !== undefined)?.[name] ?? harness[name];
	return {
		enabled: conversationModel?.enabled ?? (conversation?.enabled === false ? false : field("enabled")),
		triggerPercent: field("triggerPercent"),
		reserveTokens: field("reserveTokens"),
		keepRecentTokens: field("keepRecentTokens"),
		backgroundTokens: field("backgroundTokens"),
	};
}

function estimatePendingContext(view: ContextView, extra: readonly Message[]): number {
	let measured: AssistantMessage | undefined;
	const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
	for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
		if (view.entries[index]!.id <= after) continue;
		measured = view.contributions[index]!.findLast(
			(message): message is AssistantMessage =>
				message.role === "assistant" && calculateContextTokens(message.usage) > 0,
		);
	}
	const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
	let tokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
	for (const message of view.messages.slice(from)) tokens += estimateMessageTokens(message);
	for (const message of extra) tokens += estimateMessageTokens(message);
	return tokens;
}

function hasCompactableHistory(view: ContextView, keepRecentTokens: number): boolean {
	const { contributions } = view;
	const start = view.head === undefined ? 0 : 1;
	const candidates: number[] = [];
	for (let index = start; index < contributions.length; index++) {
		const first = contributions[index]![0];
		if (first?.role === "user" || first?.role === "assistant") candidates.push(index);
	}
	let kept = 0;
	let cut: number | undefined;
	for (let index = contributions.length - 1; index >= start; index--) {
		for (const message of contributions[index]!) kept += estimateMessageTokens(message);
		if (kept < keepRecentTokens) continue;
		cut = candidates.find((candidate) => candidate >= index) ?? candidates.at(-1);
		break;
	}
	if (cut === undefined) return false;
	for (let index = start; index < cut; index++) {
		if (contributions[index]!.some((message) => message.role !== "system")) return true;
	}
	return false;
}

function createSystemEntryDraft(
	sections: Record<string, string | null> | undefined,
	tools: PendingToolChanges | undefined,
	timestamp: number,
): TypedEntryDraft<never> {
	const message: SystemMessage = {
		role: "system",
		content: "",
		...(sections === undefined ? {} : { sections }),
		...(tools === undefined || tools.toolsRemoved.length === 0 ? {} : { toolsRemoved: tools.toolsRemoved }),
		...(tools === undefined || tools.toolsAdded.length === 0 ? {} : { toolsAdded: tools.toolsAdded }),
		timestamp,
	};
	return { model: [message] };
}

async function openRoot(harness: HarnessType, options: DurableHostOptions): Promise<Conversation> {
	const ctx = BACKGROUND_CONTEXT;
	if (options.transcript?.kind === "linked") {
		const { conversationId } = options.transcript;
		const conversation = await harness.conversation(conversationId ?? ROOT_CONVERSATION_ID, ctx);
		if (
			!conversation ||
			(conversationId === undefined && (await conversation.entries({}, 1, undefined, ctx)).items.length === 0)
		) {
			throw new Error(`Missing linked durable transcript at ${options.storageDirectory}`);
		}
		return conversation;
	}

	const conversation = await harness.root(ctx, {
		agent: {
			model: options.model && { provider: options.model.provider, modelId: options.model.id },
			thinkingLevel: options.thinkingLevel,
			cwd: options.cwd,
		},
	});
	const legacy = options.transcript?.messages;
	if (!legacy?.length) return conversation;
	const id = conversation.id;
	try {
		// Test emptiness and append the entire active history in the same durable transaction.
		// Nonempty roots are authoritative, including roots written before the index link existed.
		await conversation.commit(async (tx) => {
			if ((await tx.latestEntryId(id)) !== undefined) return;
			if ((await tx.doc(LiveDoc, id)).run || (await tx.doc(InboxDoc, id)).items.length > 0) {
				throw new Error("Cannot seed an active conversation");
			}
			let canLeadWithSystem = true;
			for (const message of legacy) {
				// In-memory history can still carry runtime schema metadata that legacy JSONL would omit.
				const model = convertToLlm([
					message.role === "system"
						? {
								...message,
								toolsAdded: message.toolsAdded?.map(toToolDeclaration),
								toolsRemoved: message.toolsRemoved?.map(({ name }) => ({ name })),
							}
						: message,
				]);
				switch (message.role) {
					case "custom":
					case "bashExecution":
					case "branchSummary":
					case "compactionSummary":
						await tx.appendEntry(id, {
							kind: CUSTOM_ENTRY_KIND,
							data: copyJson(message, { omitUndefinedProperties: true }),
							model,
						});
						break;
					default:
						await tx.appendEntry(id, {
							kind:
								canLeadWithSystem && message.role === "system"
									? SystemEntry.kind
									: "coding-agent.legacy-message",
							model,
						});
				}
				canLeadWithSystem &&= model.every(({ role }) => role === "user");
			}
		}, ctx);
	} catch (error) {
		throw new Error(`Could not import legacy history into durable root ${id}`, { cause: error });
	}
	return conversation;
}

/** Map only settings shared by pi and durable; absent values retain durable's defaults. */
export function toHarnessSettings(settings: Settings): HarnessSettings {
	const { steeringMode, followUpMode, retry, compaction } = settings;
	validateCompactionSettings(compaction);
	// Durable merges policy fields over its defaults, so omit undefined fields rather than overwriting defaults.
	return {
		...(steeringMode === undefined ? {} : { steeringMode }),
		...(followUpMode === undefined ? {} : { followUpMode }),
		...(retry === undefined
			? {}
			: {
					retry: {
						...(retry.enabled === undefined ? {} : { enabled: retry.enabled }),
						...(retry.maxRetries === undefined ? {} : { maxRetries: retry.maxRetries }),
						...(retry.baseDelayMs === undefined ? {} : { baseDelayMs: retry.baseDelayMs }),
						...(retry.maxAgentDelayMs === undefined ? {} : { maxAgentDelayMs: retry.maxAgentDelayMs }),
					},
				}),
		compaction: {
			// Pi checks the blocking threshold; durable's earlier speculative compaction was never part of Pi's policy.
			backgroundTokens: 0,
			...(compaction?.enabled === undefined ? {} : { enabled: compaction.enabled }),
			...(compaction?.triggerPercent === undefined ? {} : { triggerPercent: compaction.triggerPercent }),
			...(compaction?.reserveTokens === undefined ? {} : { reserveTokens: compaction.reserveTokens }),
			...(compaction?.keepRecentTokens === undefined ? {} : { keepRecentTokens: compaction.keepRecentTokens }),
			...(compaction?.modelOverrides === undefined ? {} : { modelOverrides: compaction.modelOverrides }),
		},
	};
}

/** A local writer's uncommitted replacement for the enabled and model tool filters. */
export interface PendingToolLoadout {
	readonly activeNames: string[];
	readonly enabledNames: ReadonlySet<string>;
}

/** Read the named tool selections against the registrations installed by this host. */
export function readToolLoadout(
	registry: Registry,
	state: Readonly<AgentState> | undefined,
	pending?: PendingToolLoadout,
) {
	const snapshot = registry.snapshot();
	const selection = state?.extensions;
	const extensionNames = Array.isArray(selection)
		? selection
		: [...snapshot.installed().map(({ name }) => name), ...(selection?.add ?? [])].filter(
				(name) => !selection?.remove?.includes(name),
			);
	const selectedExtensions = [...new Set(extensionNames)].flatMap((name) => {
		const ext = snapshot.extension(name);
		return ext ? [ext] : [];
	});
	const tools = new Map<string, ToolRegistration>();
	for (const ext of selectedExtensions) {
		for (const tool of ext.tools ?? []) tools.set(tool.name, tool);
	}
	for (const ext of selectedExtensions) {
		for (const wrap of ext.wraps ?? []) {
			if (wrap.kind !== "tool") continue;
			const target = tools.get(wrap.tool);
			if (!target) continue;
			const wrapped = wrap.wrap(target);
			if (wrapped.name === wrap.tool) tools.set(wrap.tool, wrapped);
		}
	}
	const select = (candidates: readonly ToolRegistration[], names: readonly string[]) =>
		[...new Set(names)].flatMap((name) => candidates.find((tool) => tool.name === name) ?? []);
	const enabled = state?.tools;
	const registered = [...tools.values()];
	const candidates = pending
		? registered.filter((tool) => pending.enabledNames.has(tool.name))
		: Array.isArray(enabled)
			? select(registered, enabled)
			: registered.filter((tool) => !enabled?.remove.includes(tool.name));
	const callable = candidates.filter(
		(tool) => !tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) && (tool.callers?.includes("tools") ?? true),
	);
	const model = candidates.filter((tool) => tool.callers?.includes("model") ?? true);
	if (pending) return { offered: select(model, pending.activeNames), callable };
	const filter = state?.modelTools;
	if (Array.isArray(filter)) return { offered: select(model, filter), callable };
	const available = model.filter((tool) => !filter?.remove?.includes(tool.name));
	return {
		offered: [
			...available.filter((tool) => !tool.deferred),
			...select(
				available.filter((tool) => tool.deferred),
				filter?.add ?? [],
			),
		],
		callable,
	};
}

/**
 * Synchronize extension-registered tools (including MCP tools) into durable's registry.
 *
 * Non-namespaced tools live in one durable extension and each tool namespace gets its own extension so
 * durable's codemode sees namespace metadata and disconnecting or withdrawing a server uninstalls it
 * cleanly without leaving stale definitions behind.
 */
export function syncDurableExtensionTools(
	registry: Registry,
	definitions: readonly ToolDefinition[],
	createToolContext?: () => ExtensionContext | undefined,
	onAfterExecute?: () => Promise<void> | void,
): void {
	const snapshot = registry.snapshot();
	const baseNames = new Set(snapshot.extension(BASE_TOOLS_EXTENSION)?.tools?.map((tool) => tool.name) ?? []);
	const ungrouped: ToolRegistration[] = [];
	const byNamespace = new Map<string, { namespace: ToolNamespace; tools: ToolRegistration[] }>();
	const aliasesByNamespace = new Map<string, readonly string[]>();

	for (const definition of definitions) {
		if (definition.name === "codemode") continue;
		// Withdrawn/disconnected tools are re-registered as `hidden`; omit them unless they hide a base tool.
		if (definition.exposure === "hidden" && !baseNames.has(definition.name)) continue;
		const adapted = adaptToolDefinition(definition, createToolContext, onAfterExecute);
		if (definition.namespace && definition.exposure !== "hidden") {
			const { name, description, instructions, aliases } = definition.namespace;
			if (aliases !== undefined) aliasesByNamespace.set(name, aliases);
			let group = byNamespace.get(name);
			if (!group) {
				group = {
					namespace: {
						name,
						description: description ?? "",
						...(instructions ? { instructions } : {}),
					},
					tools: [],
				};
				byNamespace.set(name, group);
			}
			group.tools.push(adapted);
		} else {
			ungrouped.push(adapted);
		}
	}

	const desired = new Map<string, Extension>();
	if (ungrouped.length > 0) {
		desired.set(EXTENSION_TOOLS_NAME, { name: EXTENSION_TOOLS_NAME, tools: ungrouped });
	}
	for (const [namespaceName, group] of byNamespace) {
		const extensionName = `${NAMESPACED_TOOLS_PREFIX}${namespaceName}`;
		desired.set(extensionName, { name: extensionName, namespace: group.namespace, tools: group.tools });
	}
	// Durable's registry keeps the namespace shape tools are read with; codemode resolves alias lookups from here.
	namespaceAliasesByRegistry.set(registry, aliasesByNamespace);

	for (const installed of snapshot.installed()) {
		if (
			(installed.name === EXTENSION_TOOLS_NAME || installed.name.startsWith(NAMESPACED_TOOLS_PREFIX)) &&
			!desired.has(installed.name)
		) {
			registry.uninstall(installed);
		}
	}
	for (const extension of desired.values()) {
		registry.install(extension);
	}
}
