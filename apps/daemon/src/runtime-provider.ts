import type { LlmProviderConfig } from "@kernelbrand/model-providers";
import type { HostInfrastructureConfig, ModelSlotBinding } from "@kernelbrand/protocol";
import { getModelCatalogEntry, resolveChatConnection, resolveHostChatConnection } from "@kernelbrand/storage";
import { KERNELBRAND_OPENCODE_USER_AGENT } from "./host-provider-presets.js";

export function resolveHostChatProvider(
  infrastructure: HostInfrastructureConfig,
  hostDir: string
): { binding: ModelSlotBinding; config: LlmProviderConfig } | undefined {
  const resolved = resolveHostChatConnection(infrastructure, hostDir);
  if (resolved) return { binding: resolved.binding, config: providerConfig(resolved.connection) };
}

export function resolveProviderConfig(
  infrastructure: HostInfrastructureConfig,
  binding: ModelSlotBinding | undefined,
  hostDir: string,
  sessionId?: string
): LlmProviderConfig | undefined {
  const connection = resolveChatConnection(infrastructure, binding, hostDir);
  return connection && providerConfig(connection, sessionId);
}

function providerConfig(
  { source, model, apiKeys, adapterType }: NonNullable<ReturnType<typeof resolveChatConnection>>,
  sessionId?: string
): LlmProviderConfig {
  const discoveredModel = getModelCatalogEntry(source, model.modelId, model);
  return {
    provider: adapterType === "anthropic" || adapterType === "ollama" ? adapterType : "openai-compatible",
    adapterType,
    sourceId: source.id,
    userAgent: KERNELBRAND_OPENCODE_USER_AGENT,
    baseUrl: source.baseUrl,
    apiKey: apiKeys[0],
    apiKeys,
    keyRotationStrategy: source.keyRotationStrategy,
    customHeaders: source.customHeaders,
    timeoutMs: source.timeoutMs,
    temperature: model.defaultTemperature,
    maxTokens: model.defaultMaxTokens,
    contextWindow: discoveredModel?.contextWindow ?? model.contextWindow,
    contextWindowOverride: model.contextWindowOverride,
    useCatalogContextWindow: model.useCatalogContextWindow,
    useCatalogMaxOutputTokens: model.useCatalogMaxOutputTokens,
    reasoningEffort: model.reasoningEffort,
    model: model.modelId,
    discoveredModel: discoveredModel && {
      ...discoveredModel,
      inferredCapability: discoveredModel.inferredCapability === "guard_lora" ? "moderation" : discoveredModel.inferredCapability
    },
    sessionId: adapterType === "opencode_go" ? sessionId : undefined
  };
}
