import { createHash } from "node:crypto";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Output, jsonSchema, streamText, tool, type ModelMessage, type LanguageModelUsage } from "ai";
import { integratedProviderBaseUrl, isIntegratedProvider, resolveChatProtocol, type IntegratedProvider } from "./metadata/index.js";
import { traceStreamRequest, traceStructuredRequest } from "./model-request-trace.js";
import {
  adaptChatCompletionsRequest,
  anthropicReasoningOptions,
  makeOpenCodeSession,
  resolveInferenceBaseUrl,
  withOpenCodeHeaders
} from "./upstream-provider-adapters.js";
import { isOfficialDeepSeek, resolveRequestedEffort } from "./upstream-provider-connection.js";
import {
  createEmbeddingAdapter,
  createImageGenerationAdapter,
  createSpeechAdapter,
  createTranscriptionAdapter,
  type EmbeddingAdapter,
  type ImageGenerationAdapter,
  type SpeechAdapter,
  type TranscriptionAdapter,
  type ResolveMultimodalConnection
} from "./multimodal-adapters.js";
import { getEffectiveModelContextWindow, getOutputTokenLimit, getWindowLimits, MINIMUM_OUTPUT_TOKENS, ModelContextLimitError } from "./model-context-window.js";
import {
  estimateTokens,
  extractStructuredJson,
  ProviderNotConfiguredError,
  UpstreamInferenceError,
  type LlmProviderConfig,
  type ModelStreamEvent,
  type ModelUsage,
  type StructuredModelRequest,
  type StructuredModelResponse,
  type StructuredModelTransport,
  type UpstreamStreamMessage,
  type UpstreamStreamRequest
} from "./upstream-model-contracts.js";

type RemoteProvider = NonNullable<LlmProviderConfig["provider"]> | "deepseek" | IntegratedProvider;
const DEFAULT_TIMEOUT_MS = 15_000;
const defaultBaseUrl = (provider: RemoteProvider): string => {
  if (provider === "anthropic") return "https://api.anthropic.com/v1";
  if (provider === "ollama") return "http://127.0.0.1:11434/v1";
  return "https://api.openai.com/v1";
};

function reportedCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function detail(value: unknown, field: string): number | undefined {
  return value && typeof value === "object" ? reportedCount(Reflect.get(value, field)) : undefined;
}

/** Some adapters fill missing usage with zero. Use the upstream counters to retain absence. */
function reportedUsage(usage: LanguageModelUsage, messages: boolean): ModelUsage {
  const raw = usage.raw ?? {};
  if (messages) return {
    inputTokens: reportedCount(raw.input_tokens) === undefined ? undefined : usage.inputTokens,
    outputTokens: reportedCount(raw.output_tokens),
    cachedInputTokens: reportedCount(raw.cache_read_input_tokens),
    reasoningTokens: detail(raw.output_tokens_details, "thinking_tokens")
  };
  return {
    inputTokens: reportedCount(raw.prompt_tokens),
    outputTokens: reportedCount(raw.completion_tokens),
    cachedInputTokens: reportedCount(raw.prompt_cache_hit_tokens) ?? detail(raw.prompt_tokens_details, "cached_tokens"),
    reasoningTokens: detail(raw.completion_tokens_details, "reasoning_tokens")
  };
}

function toModelMessage(message: UpstreamStreamMessage, toolName: (name: string) => string): ModelMessage {
  switch (message.role) {
    case "system":
      return message;
    case "user":
      return { role: "user", content: typeof message.content === "string" ? message.content : message.content.map(part => {
        if (part.type === "text") return part;
        return { type: "file", data: part.data, mediaType: part.mediaType };
      }) };
    case "tool":
      return { role: "tool", content: [{ type: "tool-result", toolName: toolName(message.name), toolCallId: message.callId,
        output: message.media ? { type: "content", value: [
          { type: "text", text: message.result },
          { type: "file", mediaType: message.media.mimeType, data: { type: "data", data: message.media.data } }
        ] } : { type: "text", value: message.result } }] };
    case "assistant":
      return { role: "assistant", content: [
        ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
        ...(message.calls ?? []).map(call => ({ type: "tool-call" as const, toolCallId: call.id, toolName: toolName(call.name), input: call.input }))
      ] };
  }
}

/** Messages API has a top-level system prefix. Keep later host guidance at its conversation position. */
function orderedModelMessages(messages: readonly UpstreamStreamMessage[], messagesApi: boolean, toolName: (name: string) => string) {
  let inConversation = false;
  return messages.map((message, index) => {
    if (messagesApi && inConversation && message.role === "system") {
      return { role: "user" as const, content: [{ type: "text" as const, text: JSON.stringify({ host_guidance: message.content }) }] };
    }
    // A character-authored example can precede the first user or close the prompt.
    // At those boundaries a native assistant frame represents history or response prefill.
    if (messagesApi && message.role === "assistant" && message.authoredReference &&
        !message.calls?.length && (!inConversation || index === messages.length - 1)) {
      inConversation = true;
      return { role: "user" as const, content: [{ type: "text" as const, text: JSON.stringify({ assistant_reference: message.content }) }] };
    }
    if (message.role !== "system") inConversation = true;
    return toModelMessage(message, toolName);
  });
}

function toolWireNames(request: UpstreamStreamRequest, strict: boolean) {
  const names = new Set(request.tools?.map(spec => spec.name));
  if (strict) {
    for (const message of request.messages) {
      if (message.role === "tool") names.add(message.name);
      if (message.role === "assistant") message.calls?.forEach(call => names.add(call.name));
    }
  }
  const valid = /^[A-Za-z0-9_-]{1,64}$/u;
  const reserved = new Set([...names].filter(name => valid.test(name)));
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();
  if (strict) {
    for (const name of [...names].sort()) {
      if (valid.test(name)) continue;
      const prefix = name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 43);
      let serial = 0;
      let alias: string;
      do {
        const digest = createHash("sha256").update(name + "\0" + serial++).digest("hex").slice(0, 20);
        alias = prefix + "_" + digest;
      } while (reserved.has(alias));
      reserved.add(alias);
      toWire.set(name, alias);
      fromWire.set(alias, name);
    }
  }
  return { encode: (name: string) => toWire.get(name) ?? name, decode: (name: string) => fromWire.get(name) ?? name };
}

function measureStreamTokens(request: Pick<UpstreamStreamRequest, "messages" | "tools" | "outputSchema">) {
  let mediaTokens = 0;
  const messages = request.messages.map(message => {
    if (message.role === "tool" && message.media) {
      mediaTokens += message.media.mimeType.startsWith("image/") ? 512 : 1024;
      return { ...message, media: { mimeType: message.media.mimeType } };
    }
    if (message.role !== "user" || typeof message.content === "string") return message;
    return { ...message, content: message.content.map(part => {
      if (part.type === "text") return part;
      mediaTokens += part.type === "image" ? 512 : 1024;
      return { type: part.type, mediaType: part.mediaType };
    }) };
  });
  const schema = request.outputSchema;
  return estimateTokens(JSON.stringify({ messages, tools: request.tools ?? [], schema })) + mediaTokens + 32;
}

function providerContextLimit(error: unknown): boolean {
  const matches = (input: unknown, depth: number): boolean => {
    if (depth > 4 || input === null || input === undefined) return false;
    if (typeof input === "string") {
      if (/^\s*\{/.test(input)) {
        try { return matches(JSON.parse(input), depth + 1); } catch { return false; }
      }
      return /^(context_length_exceeded|context_limit_exceeded|input_too_long)$/i.test(input) ||
        /(?:maximum context length|exceed(?:s|ed)? (?:the )?(?:model['’]s )?context window|prompt is too long)/i.test(input);
    }
    if (typeof input !== "object") return false;
    const value = input as Record<string, unknown>;
    return ["code", "message", "type", "error", "data", "responseBody", "cause"].some(key => matches(value[key], depth + 1));
  };
  return matches(error, 0);
}

export class UpstreamModelClient implements StructuredModelTransport<LlmProviderConfig> {
  private readonly config: Readonly<LlmProviderConfig>;
  private readonly keyCursors = new Map<string, number>();

  constructor(config: LlmProviderConfig = {}) {
    this.config = Object.freeze({ ...config });
  }

  measureStreamInput(request: Pick<UpstreamStreamRequest, "model" | "messages" | "tools" | "outputSchema" | "providerConfig">) {
    const config = { ...this.config, ...request.providerConfig };
    if (config.discoveredModel?.modelId !== request.model &&
      !(config.discoveredModel?.modelId === "deepseek-flash" && /^(deepseek-chat|deepseek-reasoner|deepseek-v4-flash)$/.test(request.model))) {
      config.discoveredModel = undefined;
    }
    const { inputLimit, totalLimit } = getWindowLimits(config);
    if (inputLimit === undefined && totalLimit === undefined) return undefined;
    const tokens = measureStreamTokens(request);
    const availableOutput = getOutputTokenLimit(config, config.reasoningEffort !== undefined);
    const reservedOutput = Math.min(availableOutput, totalLimit === undefined
      ? Infinity : Math.max(MINIMUM_OUTPUT_TOKENS, Math.floor(totalLimit / 4)));
    const maxInputTokens = Math.min(inputLimit ?? Infinity, (totalLimit ?? Infinity) - reservedOutput);
    return { tokens, maxInputTokens };
  }

  inputMediaCapabilities(override?: LlmProviderConfig, model?: string) {
    const config = { ...this.config, ...override };
    const selected = model ?? config.model ?? config.discoveredModel?.modelId ?? "";
    const catalog = config.discoveredModel?.modelId === selected ? config.discoveredModel : undefined;
    const capabilities = catalog?.capabilities;
    const route = isIntegratedProvider(config.adapterType) ? config.adapterType :
      config.provider === "anthropic" || config.adapterType === "anthropic" ? "anthropic" : undefined;
    return { image: capabilities?.vision === true, pdf: capabilities?.pdf === true,
      nativeToolMedia: resolveChatProtocol(route, selected, catalog) === "anthropic_messages" };
  }

  private resolveOrderedApiKeys(effectiveConfig: LlmProviderConfig): string[] {
    const rawList = [
      ...(effectiveConfig.apiKeys ?? []),
      ...(effectiveConfig.apiKey ? [effectiveConfig.apiKey] : [])
    ]
      .map((k) => k.trim())
      .filter(Boolean);
    const deduped = Array.from(new Set(rawList));
    if (deduped.length <= 1) return deduped;

    const strategy = effectiveConfig.keyRotationStrategy ?? "round_robin";
    if (strategy === "failover") return deduped;

    const bucketKey = effectiveConfig.sourceId || effectiveConfig.baseUrl || "default";
    const startIdx = (this.keyCursors.get(bucketKey) ?? 0) % deduped.length;
    this.keyCursors.set(bucketKey, (startIdx + 1) % deduped.length);
    return [...deduped.slice(startIdx), ...deduped.slice(0, startIdx)];
  }

  private prepareProvider(requestedModel: string, overrides?: LlmProviderConfig) {
    const effectiveConfig: LlmProviderConfig = {
      ...this.config,
      ...(overrides ?? {}),
      model: requestedModel
    };
    const candidateKeys = this.resolveOrderedApiKeys(effectiveConfig);
    const configuredProvider = effectiveConfig.provider ??
      (effectiveConfig.adapterType === "ollama" ? "ollama" : effectiveConfig.adapterType === "anthropic" ? "anthropic" :
        "openai-compatible");
    const keylessEndpoint = configuredProvider === "ollama" ||
      (effectiveConfig.adapterType === "custom_http" && Boolean(effectiveConfig.baseUrl?.trim()));
    if (candidateKeys.length === 0 && !keylessEndpoint) throw new ProviderNotConfiguredError();
    const integratedProvider = isIntegratedProvider(effectiveConfig.adapterType) ? effectiveConfig.adapterType : undefined;
    const defaultUrl = (integratedProvider && integratedProviderBaseUrl(integratedProvider)) ?? defaultBaseUrl(configuredProvider);
    const baseOverride = integratedProvider ? effectiveConfig.baseUrl?.trim() || undefined : effectiveConfig.baseUrl;
    const baseURL = resolveInferenceBaseUrl(integratedProvider, (baseOverride ?? defaultUrl).replace(/\/+$/u, ""));
    const provider: RemoteProvider = integratedProvider ??
      (configuredProvider === "openai-compatible" && isOfficialDeepSeek(baseURL) ? "deepseek" : configuredProvider);
    const origin = URL.parse(baseURL)?.origin;
    const strictToolNames = effectiveConfig.strictToolNames ??
      (origin === "https://api.openai.com" || origin === "https://api.anthropic.com");
    const model = requestedModel;
    const modelId = provider === "deepseek" && /^(deepseek-chat|deepseek-reasoner|deepseek-v4-flash)$/u.test(model)
      ? "deepseek-flash"
      : model;
    const catalogModel = effectiveConfig.discoveredModel;
    const discoveredModel = catalogModel && (catalogModel.modelId === model || catalogModel.modelId === modelId) ? catalogModel : undefined;
    effectiveConfig.discoveredModel = discoveredModel;
    const usesMessages = resolveChatProtocol(
      integratedProvider ?? (configuredProvider === "anthropic" ? "anthropic" : undefined),
      modelId,
      discoveredModel
    ) === "anthropic_messages";
    const reasoningAdapter = provider === "deepseek" ? "deepseek" : effectiveConfig.adapterType ??
      (usesMessages ? "anthropic" : provider === "ollama" ? "ollama" : "openai_compatible");
    const reasoningEffort = resolveRequestedEffort(reasoningAdapter, baseURL, modelId, discoveredModel, effectiveConfig.reasoningEffort);
    const anthropicOptions = usesMessages ? anthropicReasoningOptions(modelId, reasoningEffort) : undefined;
    const deepseekOptions = provider === "deepseek"
      ? reasoningEffort === "none"
        ? { thinking: { type: "disabled" } }
        : reasoningEffort
          ? { thinking: { type: "enabled" }, reasoningEffort }
          : /^(deepseek-chat|deepseek-flash|deepseek-v4-flash)$/u.test(model) ? { thinking: { type: "disabled" } } : undefined
      : undefined;
    const headers = withOpenCodeHeaders(integratedProvider, effectiveConfig.customHeaders,
      integratedProvider === "opencode_go" ? effectiveConfig.sessionId || makeOpenCodeSession() : undefined,
      effectiveConfig.userAgent);
    const timeoutMs =
      Number.isFinite(effectiveConfig.timeoutMs) && (effectiveConfig.timeoutMs ?? 0) > 0
        ? Math.floor(effectiveConfig.timeoutMs as number)
        : DEFAULT_TIMEOUT_MS;
    const keyAttempts: Array<string | undefined> = candidateKeys.length > 0 ? candidateKeys : [undefined];

    const makeModel = (apiKey: string | undefined, transport?: typeof fetch) => {
      const adapter = usesMessages
        ? createAnthropic({ fetch: transport, baseURL, headers, ...(integratedProvider ? { authToken: apiKey } : { apiKey }) })
        : provider === "deepseek"
          ? createDeepSeek({ fetch: transport, baseURL, apiKey, headers })
          : createOpenAICompatible({
              includeUsage: true, fetch: transport,
              name: provider,
              baseURL,
              apiKey,
              headers,
              ...(integratedProvider || reasoningEffort
                ? { transformRequestBody: (body) => adaptChatCompletionsRequest(reasoningAdapter, modelId, discoveredModel, body, reasoningEffort, baseURL) }
                : {})
            });
      return adapter(modelId);
    };
    const providerOptions: NonNullable<Parameters<typeof streamText>[0]["providerOptions"]> = {};
    if (anthropicOptions) providerOptions.anthropic = anthropicOptions;
    if (deepseekOptions) providerOptions.deepseek = deepseekOptions;
    const settings = {
      ...(typeof effectiveConfig.temperature === "number" && discoveredModel?.supportsTemperature !== false &&
        (!usesMessages || !anthropicOptions || anthropicOptions.thinking?.type !== "adaptive") &&
        (!usesMessages || !integratedProvider || discoveredModel?.supportsTemperature === true)
        ? { temperature: effectiveConfig.temperature }
        : {}),
      maxRetries: 0,
      onError: () => undefined,
      providerOptions,
    };
    return { keyAttempts, effectiveConfig, model, modelId, discoveredModel, provider, usesMessages,
      integratedProvider, reasoningEffort, timeoutMs, settings, makeModel, strictToolNames };
  }

  private readonly resolveMultimodalConnection: ResolveMultimodalConnection = (modelId) => {
    const { keyAttempts, effectiveConfig } = this.prepareProvider(modelId);
    return {
      baseUrl: effectiveConfig.baseUrl || defaultBaseUrl(effectiveConfig.provider ?? "openai-compatible"),
      keyAttempts,
      customHeaders: effectiveConfig.customHeaders
    };
  };

  asEmbeddingAdapter(modelOverride?: string, fetchImpl: typeof fetch = this.config.fetch ?? globalThis.fetch): EmbeddingAdapter {
    const modelId = modelOverride ?? this.config.model ?? "text-embedding-3-small";
    return createEmbeddingAdapter(modelId, this.resolveMultimodalConnection, fetchImpl);
  }

  asTranscriptionAdapter(modelOverride?: string, fetchImpl: typeof fetch = this.config.fetch ?? globalThis.fetch): TranscriptionAdapter {
    const modelId = modelOverride ?? this.config.model ?? "whisper-1";
    return createTranscriptionAdapter(modelId, this.resolveMultimodalConnection, fetchImpl);
  }

  asSpeechAdapter(modelOverride?: string, fetchImpl: typeof fetch = this.config.fetch ?? globalThis.fetch): SpeechAdapter {
    const modelId = modelOverride ?? this.config.model ?? "tts-1";
    return createSpeechAdapter(modelId, this.resolveMultimodalConnection, fetchImpl);
  }

  asImageGenerationAdapter(modelOverride?: string, fetchImpl: typeof fetch = this.config.fetch ?? globalThis.fetch): ImageGenerationAdapter {
    const modelId = modelOverride ?? this.config.model ?? "gpt-image-1";
    return createImageGenerationAdapter(modelId, this.resolveMultimodalConnection, fetchImpl);
  }

  async *stream(request: UpstreamStreamRequest): AsyncGenerator<ModelStreamEvent> {
    const { signal, outputSchema, tools: toolSpecs = [], observer } = request;
    signal?.throwIfAborted();
    const { keyAttempts, modelId, provider, usesMessages, integratedProvider, makeModel, timeoutMs, effectiveConfig, settings, strictToolNames } =
      this.prepareProvider(request.model, request.providerConfig);
    const wireNames = toolWireNames(request, strictToolNames);
    const baseMessages = orderedModelMessages(request.messages, usesMessages, wireNames.encode);
    const schemaInstruction = outputSchema
      ? `Return valid JSON matching this schema when producing the final response: ${JSON.stringify(outputSchema)}`
      : undefined;
    const messages: ModelMessage[] = schemaInstruction && (toolSpecs.length > 0 || usesMessages || Boolean(integratedProvider) || provider === "deepseek")
      ? [{ role: "system", content: schemaInstruction }, ...baseMessages]
      : baseMessages;
    const bufferedStructured = toolSpecs.length === 0 && Boolean(outputSchema);
    const wireStructuredOutput = bufferedStructured && !usesMessages && (!integratedProvider || integratedProvider === "moonshot")
      ? { output: Output.json() }
      : {};
    const requiredKeys = Array.isArray(outputSchema?.required)
      ? outputSchema.required.filter((item): item is string => typeof item === "string")
      : [];
    const tools = Object.fromEntries(toolSpecs.map(spec => {
      const name = wireNames.encode(spec.name);
      return [name, tool({
        description: name === spec.name ? spec.description : spec.name + " — " + spec.description,
        inputSchema: jsonSchema(spec.inputSchema)
      })];
    }));
    const { inputLimit, totalLimit } = getWindowLimits(effectiveConfig);
    const outputLimit = getOutputTokenLimit(effectiveConfig, effectiveConfig.reasoningEffort !== undefined);
    const tokens = measureStreamTokens(request);
    const maxOutputTokens = Math.min(outputLimit, (totalLimit ?? Infinity) - tokens);
    if (tokens > (inputLimit ?? Infinity) || maxOutputTokens < Math.min(MINIMUM_OUTPUT_TOKENS, outputLimit)) throw new ModelContextLimitError();
    const send = effectiveConfig.fetch ?? globalThis.fetch;
    const lease = request.providerConfig?.traceLease ?? this.config.traceLease;
    const transport = request.wrapFetch?.(provider, modelId, send) ??
      (lease ? traceStreamRequest(lease, request, provider, modelId, send) : send);
    let failure: unknown;
    for (const key of keyAttempts) {
      let emitted = false;
      let emittedReasoning = false;
      let bufferedText = "";
      let pendingFinishInfo: { provider: string; model: string; usage: ModelUsage } | undefined;
      const timeout = AbortSignal.timeout(timeoutMs);
      const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const stream = streamText({ ...settings, model: makeModel(key, transport), messages, allowSystemInMessages: true,
          ...(toolSpecs.length ? { tools } : {}),
          ...wireStructuredOutput,
          maxOutputTokens, abortSignal });
        for await (const part of stream.fullStream) {
          abortSignal.throwIfAborted();
          if (part.type === "error") throw part.error;
          if (part.type === "reasoning-delta") {
            if (part.text) {
              emittedReasoning = true;
              yield { kind: "reasoning_delta", text: part.text };
            }
            observer?.onReasoning?.(part.text);
          }
          if (part.type === "finish-step") {
            const actualModel = part.response.modelId || modelId;
            const info = {
              provider,
              model: actualModel,
              usage: {
                ...reportedUsage(part.usage, usesMessages),
                contextWindow: actualModel === modelId || actualModel === request.model
                  ? getEffectiveModelContextWindow(effectiveConfig) ?? effectiveConfig.discoveredModel?.contextWindow ?? effectiveConfig.contextWindow
                  : undefined
              }
            };
            if (bufferedStructured) pendingFinishInfo = info;
            else observer?.onFinish?.(info.provider, info.model, info.usage);
          }
          if (part.type === "abort") throw new Error("Provider stopped streaming");
          if (part.type === "tool-call") {
            emitted = true;
            yield { kind: "tool", id: part.toolCallId, name: wireNames.decode(part.toolName), input: part.input };
          }
          if (part.type === "text-delta") {
            if (bufferedStructured) {
              bufferedText += part.text;
            } else {
              emitted = true;
              yield { kind: "delta", text: part.text };
            }
          }
          if (part.type === "finish") {
            if (part.finishReason === "error" || part.finishReason === "length" || part.finishReason === "content-filter")
              throw new Error("Incomplete model response: " + part.finishReason);
            if (bufferedStructured) {
              const parsed = extractStructuredJson(bufferedText);
              if (!parsed || requiredKeys.some(reqKey => !(reqKey in parsed))) {
                throw new Error("Invalid structured model response");
              }
              if (pendingFinishInfo) observer?.onFinish?.(pendingFinishInfo.provider, pendingFinishInfo.model, pendingFinishInfo.usage);
              if (bufferedText) yield { kind: "delta", text: bufferedText };
            }
            yield { kind: "finish" };
            return;
          }
        }
        throw new Error("Model stream ended without a finish event");
      } catch (error) {
        signal?.throwIfAborted();
        if (providerContextLimit(error)) throw new ModelContextLimitError();
        failure = error;
        if (emittedReasoning) observer?.onReasoning?.(null);
        if (emitted || emittedReasoning) break;
      }
    }
    throw new UpstreamInferenceError(failure);
  }

  async generateStructured<T>(
    input: StructuredModelRequest<T, LlmProviderConfig>,
    signal?: AbortSignal,
    onReasoning?: (delta: string | null) => void,
  ): Promise<StructuredModelResponse<T>> {
    signal?.throwIfAborted();
    const { keyAttempts, effectiveConfig, model, modelId, discoveredModel, provider, usesMessages,
      integratedProvider, reasoningEffort, timeoutMs, settings, makeModel } = this.prepareProvider(input.model, input.dynamicLlmConfig);
    const send = effectiveConfig.fetch ?? globalThis.fetch;
    const transport = input.wrapFetch?.(provider, send) ??
      traceStructuredRequest(input.dynamicLlmConfig?.traceLease ?? this.config.traceLease, provider, modelId, input, send) ?? send;
    const messages = input.messages
      ? { messages: orderedModelMessages(input.messages, usesMessages, name => name), allowSystemInMessages: true }
      : { system: input.system, prompt: input.observation };
    const { inputLimit, totalLimit } = getWindowLimits(effectiveConfig);
    const outputLimit = getOutputTokenLimit(effectiveConfig, reasoningEffort !== undefined);
    const inputTokens = inputLimit !== undefined || totalLimit !== undefined ? (input.messages ? measureStreamTokens({ messages: input.messages, outputSchema: input.outputSchema }) :
      estimateTokens(input.system) + estimateTokens(input.observation) + 32) : 0;
    const maxOutputTokens = Math.min(outputLimit, (totalLimit ?? Number.POSITIVE_INFINITY) - inputTokens);
    if (inputTokens > (inputLimit ?? Number.POSITIVE_INFINITY) || maxOutputTokens < Math.min(MINIMUM_OUTPUT_TOKENS, outputLimit)) {
      throw new ModelContextLimitError();
    }

    let failure: unknown;
    for (const apiKey of keyAttempts) {
      signal?.throwIfAborted();
      let emittedReasoning = false;
      const timeout = AbortSignal.timeout(timeoutMs);
      const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const response = streamText({
          ...settings, model: makeModel(apiKey, transport), ...messages, maxOutputTokens, abortSignal,
          ...(!usesMessages && (!integratedProvider || integratedProvider === "moonshot") ? { output: Output.json() } : {})
        });
        let content = "";
        let actualModel = modelId;
        let usage: ModelUsage = {};
        for await (const part of response.fullStream) {
          signal?.throwIfAborted();
          if (part.type === "text-delta") { content += part.text; }
          if (part.type === "reasoning-delta" && part.text && onReasoning) {
            emittedReasoning = true;
            onReasoning(part.text);
          }
          if (part.type === "error") throw part.error;
          if (part.type === "finish-step") {
            actualModel = part.response.modelId || modelId;
            usage = reportedUsage(part.usage, usesMessages);
          }
        }
        signal?.throwIfAborted();
        const parsed = extractStructuredJson(content);
        const validated = parsed ? input.validate(parsed) : undefined;
        if (validated !== undefined) return { value: validated, provider_used: provider, model_used: actualModel, usage: {
          ...usage, contextWindow: actualModel === modelId || actualModel === model
            ? getEffectiveModelContextWindow(effectiveConfig) ?? discoveredModel?.contextWindow ?? effectiveConfig.contextWindow : undefined
        } };
        failure = new Error("Invalid structured model response");
      } catch (error) {
        signal?.throwIfAborted();
        if (!emittedReasoning && providerContextLimit(error)) throw new ModelContextLimitError();
        failure = error;
      }
      if (emittedReasoning) onReasoning?.(null);
    }
    throw new UpstreamInferenceError(failure);
  }
}
