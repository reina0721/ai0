import type { LlmProviderConfig } from "./upstream-model-contracts.js";

export const MINIMUM_OUTPUT_TOKENS = 64;

export class ModelContextLimitError extends Error {
  readonly code = "MODEL_CONTEXT_LIMIT";

  constructor() {
    super("本轮消息超出模型对话窗口，请缩短输入或增大对话窗口。");
    this.name = "ModelContextLimitError";
  }
}

export function getEffectiveModelContextWindow(config?: LlmProviderConfig): number | undefined {
  const catalog = config?.discoveredModel;
  if (config?.useCatalogContextWindow) return catalog?.contextWindow;
  if (config?.contextWindowOverride === undefined) return undefined;
  const totalLimit = catalog?.contextWindowIsInputLimit ? undefined : catalog?.contextWindow;
  return Math.min(config.contextWindowOverride, totalLimit ?? Number.POSITIVE_INFINITY);
}

export function getWindowLimits(config: LlmProviderConfig) {
  const catalog = config.discoveredModel;
  const chosenWindow = getEffectiveModelContextWindow(config);
  if (catalog?.contextWindowIsInputLimit) {
    return { inputLimit: catalog.contextWindow, totalLimit: config.useCatalogContextWindow ? undefined : chosenWindow };
  }
  return { inputLimit: undefined, totalLimit: chosenWindow ?? catalog?.contextWindow };
}

export function getOutputTokenLimit(config: LlmProviderConfig, hasExplicitEffort = false): number {
  const catalogLimit = config.discoveredModel?.maxOutputTokens;
  if (config.useCatalogMaxOutputTokens && catalogLimit !== undefined) return catalogLimit;
  const explicitLimit = config.useCatalogMaxOutputTokens === false || getEffectiveModelContextWindow(config) !== undefined || hasExplicitEffort;
  return Math.min(config.maxTokens ?? 900, catalogLimit ?? Number.POSITIVE_INFINITY, explicitLimit ? Number.POSITIVE_INFINITY : 4096);
}

export function planContextWindow(config: LlmProviderConfig | undefined, mandatoryTokens: number, profileBudget: number, reservedTokens = 0) {
  if (!config) return undefined;
  const { inputLimit, totalLimit } = getWindowLimits(config);
  if (inputLimit === undefined && totalLimit === undefined) return undefined;
  const outputLimit = getOutputTokenLimit(config, config.reasoningEffort !== undefined);
  const total = totalLimit ?? Number.POSITIVE_INFINITY;
  const available = total - mandatoryTokens;
  const minimumOutput = Math.min(MINIMUM_OUTPUT_TOKENS, outputLimit);
  // Some catalogs advertise an output ceiling as large as the total window. Keep room for
  // ordinary history when both limits come from the catalog, then cap output to the actual request.
  const historyReserve = config.useCatalogContextWindow && config.useCatalogMaxOutputTokens && totalLimit !== undefined
    ? Math.min(profileBudget + reservedTokens, Math.floor(available / 2)) : 0;
  const maxOutputTokens = Math.min(outputLimit, available, Math.max(minimumOutput, available - historyReserve));
  const maxInputTokens = Math.min(inputLimit ?? Number.POSITIVE_INFINITY, total - maxOutputTokens);
  if (mandatoryTokens > maxInputTokens || maxOutputTokens < minimumOutput) {
    throw new ModelContextLimitError();
  }
  const useModelWindow = getEffectiveModelContextWindow(config) !== undefined;
  if (!useModelWindow && maxInputTokens - mandatoryTokens >= profileBudget + reservedTokens) return undefined;
  return { maxInputTokens, useModelWindow };
}
