import { expect, it } from "vitest";
import type { ProviderContext } from "../catalog/define.ts";
import { zaiCodingPlanModels } from "../catalog/providers/zai.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { TEST_ZAI_CODING_CN_VISION_MODEL } from "./model-fixtures.ts";

it("exposes a vision-capable GLM model on the China Coding Plan catalog", () => {
	// GLM-4.6V was retired from the China Coding Plan catalogue. GLM-5.3-Flash is the
	// current vision-capable entry and pins the same coding-plan baseUrl and `zai`
	// compat flags the old 4.6V fixture covered.
	const model = getBuiltinModel("zai-coding-cn", TEST_ZAI_CODING_CN_VISION_MODEL);

	expect(model).toMatchObject({
		id: TEST_ZAI_CODING_CN_VISION_MODEL,
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const modelId of ["glm-5.3", "glm-5.4"] as const) {
			expect(getBuiltinModel(provider, modelId).cost).toEqual({
				input: 1.4,
				output: 4.4,
				cacheRead: 0.26,
				cacheWrite: 0,
			});
		}
	}
});

it("keeps zero costs for Coding Plan models without a matching API price", () => {
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	// Neither `zai` nor `zai-coding-cn` currently lists any `-highspeed` variant in the live
	// catalog, so exercise the fallback rule directly through `zaiCodingPlanModels`.
	const ctx: ProviderContext = {
		providerId: "zai",
		sources: {
			modelsDev: {
				zai: { models: {} },
				"zai-coding-plan": {
					models: {
						"glm-unpriced-highspeed": {
							id: "glm-unpriced-highspeed",
							type: "chat",
							name: "GLM Unpriced Highspeed",
							modalities: { input: ["text"], output: ["text"] },
							capabilities: {
								tools: { supported: true },
								reasoning: { supported: true },
							},
							limit: { context: 131072, output: 16384 },
							api: {
								"openai-completions": { base_url: "https://api.z.ai/api/coding/paas/v4" },
							},
						},
					},
				},
			},
		} as unknown as ProviderContext["sources"],
		strict: false,
		providerModels: () => [],
		modelsDevSource: () => undefined,
		recordModelsDevSource: () => {},
	};

	const models = zaiCodingPlanModels(ctx, "zai-coding-plan", "https://api.z.ai/api/coding/paas/v4");
	expect(models).toHaveLength(1);
	expect(models[0]?.cost).toEqual(zeroCost);
});
