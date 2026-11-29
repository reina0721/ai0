import type { DiscoveredRemoteModel, ProviderAdapterType, ReasoningEffort } from "./metadata/types.js";
import { isFixedTemperatureKimi, isGlm53, isKimiK3 } from "./metadata/model-classification.js";
import { isAdaptiveClaudeModel, isOpenRouterBaseUrl } from "./metadata/model-reasoning.js";
import { isIntegratedProvider } from "./metadata/templates.js";

function openCodeGoRoot(baseUrl: string): string | undefined {
  const withoutModels = baseUrl.replace(/\/models$/u, "");
  return /\/inference\/go(?:\/(?:openai\/)?v1)?$/u.test(withoutModels)
    ? withoutModels.replace(/\/(?:openai\/)?v1$/u, "")
    : undefined;
}

export function resolveInferenceBaseUrl(adapterType: ProviderAdapterType | undefined, baseUrl: string): string {
  const openCode = adapterType === "opencode_go" ? openCodeGoRoot(baseUrl) : undefined;
  return openCode ? `${openCode}/openai/v1` : baseUrl;
}

export function resolveModelCatalogUrl(adapterType: ProviderAdapterType, baseUrl: string): string {
  const openCode = adapterType === "opencode_go" ? openCodeGoRoot(baseUrl) : undefined;
  if (openCode) return `${openCode}/v1/models`;
  return baseUrl.endsWith("/models") ? baseUrl : `${baseUrl}/models`;
}

export function withOpenCodeHeaders(
  adapterType: ProviderAdapterType | undefined,
  headers?: Readonly<Record<string, string>>,
  sessionId?: string,
  userAgent?: string
): Record<string, string> | undefined {
  if (adapterType !== "opencode_go") return headers;
  const result = Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => {
    const lower = name.toLowerCase();
    return (!userAgent || lower !== "user-agent") && (!sessionId || lower !== "x-opencode-session");
  }));
  return {
    ...result,
    ...(userAgent ? { "user-agent": userAgent } : {}),
    ...(sessionId ? { "x-opencode-session": sessionId } : {})
  };
}

export const makeOpenCodeSession = (): string => `ses_${crypto.randomUUID()}`;

export function adaptChatCompletionsRequest(
  adapterType: ProviderAdapterType | undefined,
  modelId: string,
  discoveredModel: Pick<DiscoveredRemoteModel, "supportsTemperature"> | undefined,
  body: Record<string, unknown>,
  reasoningEffort?: ReasoningEffort,
  baseUrl?: string
): Record<string, unknown> {
  const { max_tokens, temperature, ...rest } = body;
  const openRouter = adapterType === "openrouter" || isOpenRouterBaseUrl(baseUrl);
  const openAiModel = /(?:^|\/)(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/iu.test(modelId);
  const useCompletionTokens = adapterType === "moonshot" ||
    (!!reasoningEffort && openAiModel && !openRouter && adapterType !== "ollama");
  const defaultEffort = (adapterType === "moonshot" && isKimiK3(modelId)) || (adapterType === "zhipu" && isGlm53(modelId.toLowerCase()))
    ? "low" : undefined;
  const effort = reasoningEffort ?? defaultEffort;
  const supportsTemperature = adapterType === "moonshot" || adapterType === "zhipu"
    ? discoveredModel?.supportsTemperature !== false && !isFixedTemperatureKimi(modelId)
    : !isIntegratedProvider(adapterType) || discoveredModel?.supportsTemperature === true;
  const sendTemperature = supportsTemperature &&
    !(effort && effort !== "none" && (openAiModel || adapterType === "deepseek"));
  return {
    ...rest,
    ...(useCompletionTokens ? { max_completion_tokens: max_tokens } : { max_tokens }),
    ...(sendTemperature && typeof temperature === "number" && Number.isFinite(temperature)
      ? { temperature: adapterType === "zhipu" ? Math.round(Math.max(0, Math.min(temperature, 1)) * 100) / 100 : temperature }
      : {}),
    ...(effort && !(adapterType === "deepseek" && effort === "none")
      ? (openRouter ? { reasoning: { effort } } : { reasoning_effort: effort }) : {}),
    ...(reasoningEffort && adapterType === "deepseek"
      ? { thinking: { type: reasoningEffort === "none" ? "disabled" : "enabled" } } : {})
  };
}

export function anthropicReasoningOptions(modelId: string, effort?: ReasoningEffort): {
  effort?: Exclude<ReasoningEffort, "none" | "minimal">;
  thinking?: { type: "disabled" | "adaptive" };
} | undefined {
  if (effort === "none") return { thinking: { type: "disabled" as const } };
  if (!effort || effort === "minimal") return undefined;
  return {
    effort,
    ...(isAdaptiveClaudeModel(modelId.split("/").at(-1) ?? modelId) ? { thinking: { type: "adaptive" as const } } : {})
  };
}
