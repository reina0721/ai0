import { sanitizeIdFragment } from "./resource-id.js";
import {
  type DiscoveredRemoteModel,
  type ModelInstance,
  type ProviderSource
} from "@kernelbrand/protocol";

export function makeDefaultModelInstanceId(sourceId: string, modelId: string): string {
  return `mdl_${sanitizeIdFragment(sourceId)}_${sanitizeIdFragment(modelId)}`;
}

export function sameProviderCatalogConnection(left: ProviderSource, right: ProviderSource): boolean {
  const normalizeUrl = (url: string) => url.trim().replace(/\/+$/u, "");
  const headers = Object.entries(left.customHeaders);
  return left.adapterType === right.adapterType && left.vendor === right.vendor &&
    normalizeUrl(left.baseUrl) === normalizeUrl(right.baseUrl) &&
    normalizeUrl(left.proxyUrl) === normalizeUrl(right.proxyUrl) &&
    left.supportedCapabilities[0] === right.supportedCapabilities[0] &&
    headers.length === Object.keys(right.customHeaders).length &&
    headers.every(([name, value]) => Object.hasOwn(right.customHeaders, name) && right.customHeaders[name] === value);
}

export function getModelCatalogEntry(
  source: ProviderSource,
  modelId: string | undefined,
  instance?: ModelInstance
): DiscoveredRemoteModel | undefined {
  const latest = source.discoveredModels.find((entry) => entry.modelId === modelId);
  if (!instance || instance.sourceId !== source.id || instance.modelId !== modelId) return latest;
  return {
    modelId: instance.modelId,
    inferredCapability: instance.capabilityKind,
    capabilities: instance.capabilities,
    chatProtocol: instance.chatProtocol,
    supportsTemperature: instance.supportsTemperature,
    contextWindow: instance.catalogContextWindow,
    maxOutputTokens: instance.catalogMaxOutputTokens,
    supportedReasoningEfforts: instance.supportedReasoningEfforts,
    ...latest,
    contextWindowIsInputLimit: latest?.contextWindow !== undefined
      ? latest.contextWindowIsInputLimit : instance.catalogContextWindowIsInputLimit
  };
}
