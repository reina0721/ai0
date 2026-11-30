import type { DiscoveredRemoteModel, ModelInstance, ProviderSource } from "@kernelbrand/protocol";
import { isGlm53, isOpenRouterBaseUrl } from "@kernelbrand/model-providers/metadata";

export function modelCatalogNeedsRefresh(
  source: ProviderSource,
  model: Pick<ModelInstance, "modelId" | "catalogContextWindow" | "catalogMaxOutputTokens" | "supportedReasoningEfforts">,
  entry?: DiscoveredRemoteModel
): boolean {
  const missingContext = (entry?.contextWindow ?? model.catalogContextWindow) === undefined;
  const missingOutput = (entry?.maxOutputTokens ?? model.catalogMaxOutputTokens) === undefined;
  if (source.adapterType === "opencode_go" || source.adapterType === "openrouter" || isOpenRouterBaseUrl(source.baseUrl)) {
    return missingContext || missingOutput || (entry?.supportedReasoningEfforts ?? model.supportedReasoningEfforts) === undefined;
  }
  const isOfficialGemini = source.adapterType === "gemini" &&
    /^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?\/openai\/?$/iu.test(source.baseUrl.trim());
  if (source.adapterType === "anthropic" || isOfficialGemini ||
      (source.adapterType === "zhipu" && isGlm53(model.modelId))) {
    return missingContext || missingOutput;
  }
  return source.adapterType === "moonshot" && missingContext;
}
