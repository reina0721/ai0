import type { ProviderAdapterType } from "./metadata/types.js";
import { parseOfficialZhipuModelCatalog } from "./metadata/catalog-models.js";
import { integratedProviderBaseUrl, isOpenRouterBaseUrl } from "./metadata/index.js";
import { resolveModelCatalogUrl, withOpenCodeHeaders } from "./upstream-provider-adapters.js";
import { buildAuthHeaders, isOfficialDeepSeek } from "./upstream-provider-connection.js";

type CatalogPayload = Record<string, unknown> | null;

export interface CatalogEntry {
  modelId: string;
  ownedBy?: string;
  metadata: Record<string, unknown>;
}

interface CatalogEndpoint {
  url: string;
  headers?(customHeaders: Readonly<Record<string, string>> | undefined, apiKey?: string): HeadersInit;
  decode(payload: CatalogPayload, headers: HeadersInit, signal: AbortSignal, fetchImpl: typeof fetch): CatalogEntry[] | Promise<CatalogEntry[]>;
  redirect?: RequestRedirect;
  tryFallbackAfterRetryableStatus?: boolean;
  emptyDetail?: string;
}

interface CatalogSource {
  endpoints: readonly CatalogEndpoint[];
  metadataAdapter: ProviderAdapterType;
  headers?: Readonly<Record<string, string>>;
  officialFallback?: {
    load(signal: AbortSignal, fetchImpl: typeof fetch): Promise<CatalogEntry[]>;
    detail(count: number): string;
    errorLabel: string;
  };
}

type CatalogSourceAdapter = (base: string, endpoint: CatalogEndpoint) => Partial<CatalogSource>;
export type ProviderCatalogSourceAdapters = Readonly<Partial<Record<ProviderAdapterType, CatalogSourceAdapter>>>;

const GEMINI_OFFICIAL_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
const GEMINI_NATIVE_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

function decodeCompatibleCatalog(payload: CatalogPayload): CatalogEntry[] {
  if (payload?.error || (!Array.isArray(payload?.data) && !Array.isArray(payload?.models))) {
    throw new Error("上游响应未包含有效的模型目录");
  }
  const entries: CatalogEntry[] = [];
  if (Array.isArray(payload.data)) {
    for (const entry of payload.data) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
      entries.push({ modelId: entry.id, ownedBy: typeof entry.owned_by === "string" ? entry.owned_by : undefined, metadata: entry });
    }
  } else if (Array.isArray(payload.models)) {
    for (const entry of payload.models) {
      if (typeof entry === "string") {
        entries.push({ modelId: entry, metadata: {} });
      } else if (entry && typeof entry === "object") {
        const id = typeof entry.name === "string" ? entry.name : typeof entry.id === "string" ? entry.id : "";
        if (id) entries.push({ modelId: id, ownedBy: typeof entry.owned_by === "string" ? entry.owned_by : "ollama", metadata: entry });
      }
    }
  }
  return entries;
}

async function decodeGeminiCatalog(
  firstPage: CatalogPayload, headers: HeadersInit, signal: AbortSignal, fetchImpl: typeof fetch
): Promise<CatalogEntry[]> {
  const entries: CatalogEntry[] = [];
  const visitedPages = new Set<string>();
  let page = firstPage;
  for (;;) {
    if (page?.error || !Array.isArray(page?.models)) throw new Error("Gemini 上游响应未包含有效的模型目录");
    for (const entry of page.models) {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string" ||
          !entry.name.startsWith("models/") || !Array.isArray(entry.supportedGenerationMethods)) continue;
      entries.push({ modelId: entry.name.slice("models/".length), ownedBy: "Google", metadata: entry });
    }
    const nextPageToken = page.nextPageToken;
    if (typeof nextPageToken !== "string" || !nextPageToken) return entries;
    if (visitedPages.has(nextPageToken)) throw new Error("Gemini 模型目录重复返回分页标记");
    visitedPages.add(nextPageToken);
    const url = new URL(GEMINI_NATIVE_MODELS_URL);
    url.searchParams.set("pageToken", nextPageToken);
    signal.throwIfAborted();
    const response = await fetchImpl(url.href, { method: "GET", headers, signal, redirect: "error" });
    if (!response.ok) throw new Error(`Gemini 模型目录分页失败 (HTTP ${response.status})`);
    page = await response.json() as CatalogPayload;
  }
}

const defaultSourceAdapters: ProviderCatalogSourceAdapters = {
  openai_compatible(base) {
    if (isOpenRouterBaseUrl(base)) return { metadataAdapter: "openrouter" };
    if (isOfficialDeepSeek(base)) return { metadataAdapter: "deepseek" };
    return {};
  },
  gemini(base, endpoint) {
    if (base !== GEMINI_OFFICIAL_OPENAI_BASE) return {};
    return {
      endpoints: [{
        url: GEMINI_NATIVE_MODELS_URL,
        headers(customHeaders, apiKey) {
          const headers = new Headers(buildAuthHeaders("gemini", undefined, customHeaders));
          if (apiKey) headers.set("x-goog-api-key", apiKey);
          return headers;
        },
        decode: decodeGeminiCatalog,
        redirect: "error",
        tryFallbackAfterRetryableStatus: true,
        emptyDetail: "Gemini 原生目录中没有可用的对话或嵌入模型"
      }, endpoint]
    };
  },
  ollama(base, endpoint) {
    try {
      return { endpoints: [{ ...endpoint, url: `${new URL(base).origin}/api/tags` }, endpoint] };
    } catch {
      return {};
    }
  },
  zhipu(base) {
    if (base !== integratedProviderBaseUrl("zhipu")) return {};
    return {
      officialFallback: {
        async load(signal, fetchImpl) {
          const response = await fetchImpl("https://docs.bigmodel.cn/openapi/openapi.json", {
            method: "GET",
            headers: { accept: "application/json" },
            signal
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const catalog = parseOfficialZhipuModelCatalog(await response.json());
          return Array.from(catalog, ([modelId, vision]) => ({ modelId, ownedBy: "智谱 AI", metadata: { vision } }));
        },
        detail: (count) => `从智谱官方文档读取 ${count} 个模型。请通过连接测试确认当前密钥可用的模型。`,
        errorLabel: "智谱官方文档目录读取失败"
      }
    };
  }
};

export function createProviderCatalogSource(
  adapterType: ProviderAdapterType,
  base: string,
  customHeaders: Readonly<Record<string, string>> | undefined,
  injectedAdapters: ProviderCatalogSourceAdapters | undefined,
  userAgent: string | undefined
): CatalogSource {
  const endpoint: CatalogEndpoint = { url: resolveModelCatalogUrl(adapterType, base), decode: decodeCompatibleCatalog };
  const adapt = injectedAdapters?.[adapterType] ?? defaultSourceAdapters[adapterType];
  return {
    endpoints: [endpoint],
    metadataAdapter: adapterType,
    headers: withOpenCodeHeaders(adapterType, customHeaders, undefined, userAgent),
    ...adapt?.(base, endpoint)
  };
}
