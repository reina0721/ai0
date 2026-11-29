import type { DiscoveredRemoteModel, ProviderAdapterType, ReasoningEffort } from "./metadata/types.js";
import { getSupportedReasoningEfforts } from "./metadata/index.js";

export function isOfficialDeepSeek(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return url.origin === "https://api.deepseek.com" && !url.username && !url.password
      && (url.pathname === "/" || url.pathname === "/v1");
  } catch {
    return false;
  }
}

export const compact = (value: string, maxLength = 180): string => {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return [...normalized].slice(0, maxLength).join("");
};

export function buildAuthHeaders(
  adapterType: ProviderAdapterType,
  apiKey?: string,
  customHeaders?: Readonly<Record<string, string>>,
  usesMessages = adapterType === "anthropic"
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(customHeaders ?? {})
  };
  if (apiKey) {
    if (adapterType === "anthropic") {
      headers["x-api-key"] = apiKey;
    } else {
      headers.authorization = `Bearer ${apiKey}`;
    }
  }
  if (usesMessages) {
    headers["anthropic-version"] = headers["anthropic-version"] ?? "2023-06-01";
  }
  return headers;
}

export function isRetryableStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status === 502 || status === 503;
}

export function resolveRequestedEffort(
  adapterType: ProviderAdapterType,
  baseUrl: string,
  modelId: string,
  discoveredModel: Pick<DiscoveredRemoteModel, "chatProtocol" | "supportedReasoningEfforts"> | undefined,
  requestedEffort: ReasoningEffort | undefined
): ReasoningEffort | undefined {
  return requestedEffort && getSupportedReasoningEfforts(adapterType, modelId, discoveredModel, baseUrl).includes(requestedEffort)
    ? requestedEffort : undefined;
}

export function requestTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
