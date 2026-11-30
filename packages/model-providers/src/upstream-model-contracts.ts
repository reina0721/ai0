import type {
  DiscoveredRemoteModel, KeyRotationStrategy, ProviderAdapterType, ReasoningEffort
} from "./metadata/types.js";
import type { ModelTraceLease } from "./model-request-trace.js";

export interface LlmProviderConfig {
  traceLease?: ModelTraceLease;
  fetch?: typeof fetch;
  userAgent?: string;
  provider?:
    | "openai-compatible"
    | "anthropic"
    | "ollama";
  adapterType?: ProviderAdapterType;
  sourceId?: string;
  sessionId?: string;
  discoveredModel?: DiscoveredRemoteModel;
  baseUrl?: string;
  apiKey?: string;
  /** Keys are tried in round-robin or configured failover order. */
  apiKeys?: readonly string[];
  keyRotationStrategy?: KeyRotationStrategy;
  customHeaders?: Readonly<Record<string, string>>;
  strictToolNames?: boolean;
  model?: string;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  contextWindow?: number;
  contextWindowOverride?: number;
  useCatalogContextWindow?: boolean;
  useCatalogMaxOutputTokens?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
}

export type ModelContentPart =
  | { type: "text"; text: string }
  | { type: "image" | "file"; data: string | Uint8Array; mediaType: string };

export type ModelMessageContent = string | readonly ModelContentPart[];

export interface ModelToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
}

export type UpstreamStreamMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: ModelMessageContent }
  | { role: "assistant"; content: string; calls?: readonly ModelToolCall[]; authoredReference?: true }
  | { role: "tool"; callId: string; name: string; result: string; media?: { mimeType: string; data: string } };

export type ModelStreamEvent =
  | { kind: "delta" | "reasoning_delta"; text: string }
  | ({ kind: "tool" } & ModelToolCall)
  | { kind: "finish" };

export interface ModelUsage {
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export interface UpstreamStreamObserver {
  onReasoning?(delta: string | null): void;
  onFinish?(provider: string, model: string, usage: ModelUsage): void;
}

export interface UpstreamStreamRequest {
  model: string;
  messages: readonly UpstreamStreamMessage[];
  traceStepId?: string;
  tools?: readonly ModelToolSpec[];
  outputSchema?: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  providerConfig?: LlmProviderConfig;
  observer?: UpstreamStreamObserver;
  /** Wrap the resolved transport to observe the serialized upstream request. */
  wrapFetch?: (provider: string, model: string, send: typeof fetch) => typeof fetch;
}

export interface PromptFragmentSource {
  id: string;
  version: string;
  authority: string;
  source?: string;
  field: "system" | "observation";
  text?: string;
  disposition?: string;
  budget?: number;
}

export interface StructuredRequestTrace {
  stepId?: string;
  fragments?: readonly PromptFragmentSource[];
  outputContract?: string;
}

export interface StructuredModelRequest<T, ProviderConfig = LlmProviderConfig> {
  trace?: StructuredRequestTrace;
  outputSchema?: Readonly<Record<string, unknown>>;
  model: string;
  system: string;
  observation: string;
  /** Ordered text messages when the caller has already assembled a conversation. */
  messages?: readonly { role: "system" | "assistant" | "user"; content: string; authoredReference?: true }[];
  dynamicLlmConfig?: ProviderConfig;
  wrapFetch?: (provider: string, send: typeof fetch) => typeof fetch;
  validate(value: Record<string, unknown>): T | undefined;
}

export interface StructuredModelResponse<T> {
  value: T;
  provider_used: string;
  model_used: string;
  usage: ModelUsage;
}

export interface StructuredModelTransport<ProviderConfig = LlmProviderConfig> {
  generateStructured<T>(
    request: StructuredModelRequest<T, ProviderConfig>,
    signal?: AbortSignal,
    onReasoning?: (delta: string | null) => void
  ): Promise<StructuredModelResponse<T>>;
}

export const extractStructuredJson = (text: string): Record<string, unknown> | undefined => {
  const trimmed = text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/giu, "")
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

export class ProviderNotConfiguredError extends Error {
  readonly code = "PROVIDER_NOT_READY";
  constructor() { super("No inference provider is configured"); this.name = "ProviderNotConfiguredError"; }
}
export class UpstreamInferenceError extends Error {
  readonly code = "UPSTREAM_INFERENCE_FAILED";
  constructor(cause?: unknown) { super("Upstream inference failed", { cause }); this.name = "UpstreamInferenceError"; }
}

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const character of text) tokens += character.codePointAt(0)! > 127 ? 1 : 0.25;
  return Math.ceil(tokens);
}
