import type { DiscoveredRemoteModel, ProviderAdapterType, ProviderCapabilityKind, ReasoningEffort } from "./metadata/types.js";
import { isIntegratedProvider, resolveChatProtocol } from "./metadata/index.js";
import { adaptChatCompletionsRequest, anthropicReasoningOptions, makeOpenCodeSession, resolveInferenceBaseUrl, withOpenCodeHeaders } from "./upstream-provider-adapters.js";
import { buildAuthHeaders, compact, isOfficialDeepSeek, isRetryableStatus, requestTimeout, resolveRequestedEffort } from "./upstream-provider-connection.js";
import { decodeEmbeddingResponse, postRetrievalRequest } from "./retrieval-model-client.js";
import { hasMediaProbeOutput, mediaProbeProtocol, requestMediaProbe } from "./upstream-media-probe.js";

export interface ProbeModelInstanceInput {
  adapterType: ProviderAdapterType;
  baseUrl: string;
  modelId: string;
  capabilityKind: ProviderCapabilityKind;
  discoveredModel?: Pick<DiscoveredRemoteModel, "chatProtocol" | "supportsTemperature" | "supportedReasoningEfforts" | "maxOutputTokens">;
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  apiKeys?: readonly string[];
  customHeaders?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  userAgent?: string;
  embeddingProbeText?: string;
  mediaProtocol?: "openai_compatible";
}

export interface ProbeModelInstanceResult {
  ok: boolean;
  status: "ready" | "configured" | "error";
  latencyMs: number;
  httpStatus?: number;
  detail: string;
  lastResponseSnippet?: string;
}

/**
 * Executes a lightweight capability request with multi-key failover.
 */
export async function probeUpstreamModelInstance(
  input: ProbeModelInstanceInput
): Promise<ProbeModelInstanceResult> {
  const { fetch: fetchImpl = fetch, signal: callerSignal, capabilityKind } = input;
  callerSignal?.throwIfAborted();
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));

  const base = input.baseUrl.trim().replace(/\/+$/u, "");
  if (!base || !/^https?:\/\//iu.test(base)) {
    return {
      ok: false,
      status: "error",
      latencyMs: elapsed(),
      detail: "缺少有效的 HTTP(S) Base URL"
    };
  }

  const media = capabilityKind !== "chat" && capabilityKind !== "embedding" && capabilityKind !== "rerank";
  if (media && !mediaProbeProtocol(input.adapterType, base, capabilityKind, input.mediaProtocol === "openai_compatible")) {
    return {
      ok: false,
      status: "configured",
      latencyMs: elapsed(),
      detail: "该服务尚未声明可用的媒体探测协议"
    };
  }

  const keys = (input.apiKeys ?? []).filter((k) => k.trim().length > 0);
  if (
    keys.length === 0 &&
    input.adapterType !== "ollama" &&
    input.adapterType !== "custom_http"
  ) {
    return {
      ok: false,
      status: "configured",
      latencyMs: elapsed(),
      detail: "尚未配置有效 API Key（或 $ENV 环境变量未注入），无法发起上游实测"
    };
  }

  const attempts: Array<string | undefined> = keys.length > 0 ? keys : [undefined];
  const timeoutMs = Math.max(2000, Math.min(input.timeoutMs ?? 20000, 60000));
  const integratedProvider = isIntegratedProvider(input.adapterType) ? input.adapterType : undefined;
  const inferenceBase = resolveInferenceBaseUrl(input.adapterType, base);
  const reasoningAdapter = isOfficialDeepSeek(inferenceBase) ? "deepseek" : input.adapterType;
  const reasoningEffort = resolveRequestedEffort(reasoningAdapter, inferenceBase, input.modelId, input.discoveredModel, input.reasoningEffort);
  const usesMessages = capabilityKind === "chat" &&
    resolveChatProtocol(input.adapterType, input.modelId, input.discoveredModel) === "anthropic_messages";
  const customHeaders = withOpenCodeHeaders(input.adapterType, input.customHeaders,
    input.adapterType === "opencode_go" && capabilityKind === "chat" ? makeOpenCodeSession() : undefined, input.userAgent);
  let lastStatus: number | undefined;
  let lastDetail = "连接测试失败";

  for (const key of attempts) {
    const signal = requestTimeout(timeoutMs, callerSignal);
    const headers: Record<string, string> = {
      ...buildAuthHeaders(input.adapterType, key, customHeaders, usesMessages || input.adapterType === "anthropic"),
      "content-type": "application/json"
    };
    try {
      if (capabilityKind === "chat") {
        const url = `${inferenceBase}${usesMessages ? "/messages" : "/chat/completions"}`;
        const anthropicOptions = usesMessages ? anthropicReasoningOptions(input.modelId, reasoningEffort) : undefined;
        const maxTokens = Math.min(reasoningEffort ? input.maxTokens ?? 1024 : integratedProvider ? 1024 : 16,
          input.discoveredModel?.maxOutputTokens ?? Number.POSITIVE_INFINITY);
        const body = {
          model: input.modelId,
          max_tokens: maxTokens,
          messages: [{ role: "user", content: integratedProvider ? "Reply with only OK." : "Reply OK" }],
          ...(!usesMessages && !integratedProvider && input.discoveredModel?.supportsTemperature !== false ? { temperature: 0 } : {}),
          ...(anthropicOptions?.thinking ? { thinking: anthropicOptions.thinking } : {}),
          ...(anthropicOptions?.effort ? { output_config: { effort: anthropicOptions.effort } } : {})
        };
        const res = await fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify((integratedProvider || reasoningEffort) && !usesMessages
            ? adaptChatCompletionsRequest(reasoningAdapter, input.modelId, input.discoveredModel, body, reasoningEffort, inferenceBase)
            : body),
          signal
        });
        lastStatus = res.status;
        const rawText = await res.text();
        signal.throwIfAborted();
        if (!res.ok) {
          lastDetail = `HTTP ${res.status}: ${compact(rawText, 160)}`;
          if (isRetryableStatus(res.status)) continue;
          return { ok: false, status: "error", latencyMs: elapsed(), httpStatus: res.status, detail: lastDetail };
        }
        let snippet = "";
        try {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          if (!parsed.error && usesMessages && Array.isArray(parsed.content)) {
            const firstText = parsed.content.find((part: { text?: unknown } | null) => typeof part?.text === "string");
            if (typeof firstText?.text === "string") snippet = compact(firstText.text, 60);
          } else if (!parsed.error && !usesMessages && Array.isArray(parsed.choices)) {
            const choice = parsed.choices[0] as Record<string, unknown> | undefined;
            const msg = choice?.message as Record<string, unknown> | undefined;
            if (typeof msg?.content === "string") snippet = compact(msg.content, 60);
          }
        } catch {
          // An HTTP success is insufficient without a chat response.
        }
        if (!snippet) {
          lastDetail = "上游模型未返回有效的对话正文";
          continue;
        }
        const ms = elapsed();
        return {
          ok: true,
          status: "ready",
          latencyMs: ms,
          httpStatus: res.status,
          detail: `实测通过 · ${ms}ms · 回复: "${snippet}"`,
          lastResponseSnippet: snippet
        };
      }

      if (capabilityKind === "embedding") {
        const url = `${inferenceBase}/embeddings`;
        const res = await postRetrievalRequest(
          url,
          { model: input.modelId, input: input.embeddingProbeText ?? "health check" },
          headers,
          signal,
          fetchImpl
        );
        lastStatus = res.status;
        const rawText = await res.text();
        signal.throwIfAborted();
        if (!res.ok) {
          lastDetail = `HTTP ${res.status}: ${compact(rawText, 160)}`;
          if (isRetryableStatus(res.status)) continue;
          return { ok: false, status: "error", latencyMs: elapsed(), httpStatus: res.status, detail: lastDetail };
        }
        let dims = 0;
        try {
          const vector = decodeEmbeddingResponse(JSON.parse(rawText)).data?.[0]?.embedding;
          dims = vector?.every(Number.isFinite) ? vector.length : 0;
        } catch {
          dims = 0;
        }
        if (!dims) {
          lastDetail = "上游模型未返回有效的向量";
          continue;
        }
        const ms = elapsed();
        return {
          ok: true,
          status: "ready",
          latencyMs: ms,
          httpStatus: res.status,
          detail: dims > 0 ? `Embedding 就绪 · ${dims} 维 · ${ms}ms` : `Embedding 就绪 · ${ms}ms`,
          lastResponseSnippet: dims > 0 ? `${dims} dims` : "ok"
        };
      }

      if (capabilityKind === "rerank") {
        const url = `${base}/rerank`;
        const res = await postRetrievalRequest(
          url,
          { model: input.modelId, query: "ping", documents: ["ping"] },
          headers,
          signal,
          fetchImpl
        );
        lastStatus = res.status;
        const rawText = await res.text();
        signal.throwIfAborted();
        if (!res.ok) {
          lastDetail = `HTTP ${res.status}: ${compact(rawText, 160)}`;
          if (isRetryableStatus(res.status)) continue;
          return { ok: false, status: "error", latencyMs: elapsed(), httpStatus: res.status, detail: lastDetail };
        }
        try {
          const body = JSON.parse(rawText) as { results?: Array<{ index?: number; relevance_score?: number }> } | null;
          if (!Array.isArray(body?.results) || !body.results.some(row => row?.index === 0 && Number.isFinite(row.relevance_score))) {
            throw new Error();
          }
        } catch {
          lastDetail = "上游模型未返回有效的精排结果";
          continue;
        }
        const ms = elapsed();
        return {
          ok: true,
          status: "ready",
          latencyMs: ms,
          httpStatus: res.status,
          detail: `Rerank 实测通过 · ${ms}ms`,
          lastResponseSnippet: "rerank ok"
        };
      }

      const res = await requestMediaProbe(capabilityKind, base, input.modelId, headers, signal, fetchImpl);
      lastStatus = res.status;
      signal.throwIfAborted();
      if (!res.ok) {
        lastDetail = `HTTP ${res.status}: ${compact(await res.text(), 160)}`;
        signal.throwIfAborted();
        if (isRetryableStatus(res.status)) continue;
        return { ok: false, status: "error", latencyMs: elapsed(), httpStatus: res.status, detail: lastDetail };
      }
      const verified = await hasMediaProbeOutput(capabilityKind, res);
      signal.throwIfAborted();
      if (!verified) {
        lastDetail = "上游模型未返回有效的媒体探测结果";
        continue;
      }
      const latencyMs = elapsed();
      return { ok: true, status: "ready", latencyMs, httpStatus: res.status, detail: `实测通过 · ${latencyMs}ms` };
    } catch (err) {
      callerSignal?.throwIfAborted();
      lastDetail = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: false,
    status: "error",
    latencyMs: elapsed(),
    ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
    detail: lastDetail
  };
}
