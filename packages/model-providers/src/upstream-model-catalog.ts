import type { DiscoveredRemoteModel, ProviderAdapterType, ProviderCapabilityKind, ProviderCatalogSource } from "./metadata/types.js";
import { inferDiscoveredCapability, inferModelCapabilities, parseCatalogModelMetadata } from "./metadata/index.js";
import { buildAuthHeaders, compact, isRetryableStatus, requestTimeout } from "./upstream-provider-connection.js";
import { createProviderCatalogSource, type CatalogEntry, type ProviderCatalogSourceAdapters } from "./upstream-model-catalog-sources.js";

export type { ProviderCatalogSourceAdapters } from "./upstream-model-catalog-sources.js";

export interface FetchProviderModelsInput {
  adapterType: ProviderAdapterType;
  baseUrl: string;
  apiKeys?: readonly string[];
  customHeaders?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  fallbackCapability?: ProviderCapabilityKind;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  userAgent?: string;
}

export interface FetchProviderModelsResult {
  ok: boolean;
  models: DiscoveredRemoteModel[];
  catalogSource?: ProviderCatalogSource;
  latencyMs: number;
  httpStatus?: number;
  detail: string;
}

/**
 * Fetches live available models from an upstream provider source:
 * - OpenAI / DeepSeek / Custom HTTP: GET ${baseUrl}/models
 * - Gemini official: GET /v1beta/models (fallback to the OpenAI-compatible directory)
 * - OpenCode Go: catalog uses /inference/go/v1/models
 * - Ollama: GET ${origin}/api/tags (fallback to GET ${baseUrl}/models)
 */
export async function fetchUpstreamProviderModels(
  input: FetchProviderModelsInput,
  injectedAdapters?: ProviderCatalogSourceAdapters
): Promise<FetchProviderModelsResult> {
  const { fetch: fetchImpl = fetch, signal: callerSignal } = input;
  callerSignal?.throwIfAborted();
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));

  const base = input.baseUrl.trim().replace(/\/+$/u, "");
  const catalog = createProviderCatalogSource(input.adapterType, base, input.customHeaders, injectedAdapters, input.userAgent);

  if (!base || !/^https?:\/\//iu.test(base)) {
    return {
      ok: false,
      models: [],
      latencyMs: elapsed(),
      detail: "请先配置有效的 HTTP(S) API Base URL 后再拉取模型目录"
    };
  }

  const keys = (input.apiKeys ?? []).filter((k) => k.trim().length > 0);
  const attempts: Array<string | undefined> = keys.length > 0 ? keys : [undefined];
  const timeoutMs = Math.max(2000, Math.min(input.timeoutMs ?? 15000, 60000));

  let lastStatus: number | undefined;
  let lastError = "无法连接到上游模型目录接口";

  for (const key of attempts) {
    let shouldTryNextKey = false;
    for (const endpoint of catalog.endpoints) {
      try {
        const requestHeaders = endpoint.headers?.(catalog.headers, key) ?? buildAuthHeaders(input.adapterType, key, catalog.headers);
        const signal = requestTimeout(timeoutMs, callerSignal);
        const res = await fetchImpl(endpoint.url, {
          method: "GET", headers: requestHeaders, signal,
          ...(endpoint.redirect ? { redirect: endpoint.redirect } : {})
        });
        signal.throwIfAborted();
        lastStatus = res.status;
        if (!res.ok) {
          const text = compact(await res.text().catch(() => ""), 160);
          signal.throwIfAborted();
          lastError = `HTTP ${res.status}${text ? `: ${text}` : ""}`;
          if (res.status === 404 || res.status === 405) {
            lastError += "。此端点未提供模型目录，请检查服务来源的 API Base URL。";
            if (catalog.officialFallback) {
              const fallback = catalog.officialFallback;
              try {
                const fallbackSignal = requestTimeout(timeoutMs, callerSignal);
                const entries = await fallback.load(fallbackSignal, fetchImpl);
                fallbackSignal.throwIfAborted();
                const models: DiscoveredRemoteModel[] = entries.map(({ modelId, ownedBy, metadata: entry }) => {
                  const metadata = parseCatalogModelMetadata(catalog.metadataAdapter, modelId, {});
                  return {
                    modelId,
                    ownedBy,
                    inferredCapability: "chat",
                    chatProtocol: "chat_completions",
                    ...(metadata?.contextWindow !== undefined ? { contextWindow: metadata.contextWindow } : {}),
                    ...(metadata?.maxOutputTokens !== undefined ? { maxOutputTokens: metadata.maxOutputTokens } : {}),
                    capabilities: { ...inferModelCapabilities(modelId, "chat"), ...metadata?.capabilities, vision: entry.vision === true }
                  };
                });
                models.sort((a, b) => a.modelId.localeCompare(b.modelId));
                return {
                  ok: true,
                  models,
                  catalogSource: "official_docs",
                  latencyMs: elapsed(),
                  detail: fallback.detail(models.length)
                };
              } catch (err) {
                callerSignal?.throwIfAborted();
                lastError += ` ${fallback.errorLabel}：${err instanceof Error ? err.message : String(err)}`;
              }
            }
          }
          if (isRetryableStatus(res.status)) {
            shouldTryNextKey = true;
            if (!endpoint.tryFallbackAfterRetryableStatus) break;
          }
          continue;
        }

        const payload = (await res.json()) as Record<string, unknown> | null;
        signal.throwIfAborted();
        const entries = await endpoint.decode(payload, requestHeaders, signal, fetchImpl);
        signal.throwIfAborted();
        const discovered: DiscoveredRemoteModel[] = [];
        const seen = new Set<string>();

        const pushModel = ({ modelId, ownedBy, metadata: entry }: CatalogEntry) => {
          const id = modelId.trim();
          if (!id || seen.has(id)) return;
          const metadata = parseCatalogModelMetadata(catalog.metadataAdapter, id, entry, base);
          if (!metadata) return;
          seen.add(id);
          const inferredCapability = metadata.inferredCapability ?? inferDiscoveredCapability(id, input.fallbackCapability ?? "chat");
          const defaults = inferModelCapabilities(id, inferredCapability);
          discovered.push({
            modelId: id,
            inferredCapability,
            ...(ownedBy ? { ownedBy } : {}),
            ...(metadata.chatProtocol ? { chatProtocol: metadata.chatProtocol } : {}),
            ...(metadata.supportsTemperature !== undefined ? { supportsTemperature: metadata.supportsTemperature } : {}),
            ...(metadata.contextWindow !== undefined ? { contextWindow: metadata.contextWindow } : {}),
            ...(metadata.contextWindowIsInputLimit !== undefined ? { contextWindowIsInputLimit: metadata.contextWindowIsInputLimit } : {}),
            ...(metadata.maxOutputTokens !== undefined ? { maxOutputTokens: metadata.maxOutputTokens } : {}),
            ...(metadata.supportedReasoningEfforts ? { supportedReasoningEfforts: metadata.supportedReasoningEfforts } : {}),
            capabilities: {
              vision: metadata.capabilities?.vision ?? defaults.vision,
              ...(metadata.capabilities?.pdf === true ? { pdf: true } : {}),
              tools: metadata.capabilities?.tools ?? defaults.tools,
              reasoning: metadata.capabilities?.reasoning ?? defaults.reasoning,
              streaming: metadata.capabilities?.streaming ?? defaults.streaming
            }
          });
        };

        for (const entry of entries) pushModel(entry);
        if (!discovered.length && endpoint.emptyDetail) {
          lastError = endpoint.emptyDetail;
          continue;
        }

        discovered.sort((a, b) => a.modelId.localeCompare(b.modelId));
        return {
          ok: true,
          models: discovered,
          catalogSource: "upstream",
          latencyMs: elapsed(),
          httpStatus: res.status,
          detail: `成功拉取 ${discovered.length} 个可用模型 (${elapsed()}ms)`
        };
      } catch (err) {
        callerSignal?.throwIfAborted();
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!shouldTryNextKey) break;
  }

  return {
    ok: false,
    models: [],
    latencyMs: elapsed(),
    ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
    detail: `拉取模型目录失败：${lastError}`
  };
}
