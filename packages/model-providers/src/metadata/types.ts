export type ProviderAdapterType =
  | "openai_compatible"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "opencode_go"
  | "command_code"
  | "openrouter"
  | "moonshot"
  | "zhipu"
  | "ollama"
  | "custom_http";

export type ProviderCapabilityKind = "chat" | "embedding" | "rerank" | "tts" | "stt" | "image" | "moderation";
export type ProviderCatalogSource = "upstream" | "official_docs";
export type ModelChatProtocol = "chat_completions" | "anthropic_messages";
export type KeyRotationStrategy = "round_robin" | "failover";

export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ModelCapabilities {
  readonly vision: boolean;
  readonly pdf?: boolean;
  readonly tools: boolean;
  readonly reasoning: boolean;
  readonly streaming: boolean;
}

export interface DiscoveredRemoteModel {
  readonly modelId: string;
  readonly inferredCapability: ProviderCapabilityKind;
  readonly ownedBy?: string;
  readonly capabilities?: ModelCapabilities;
  readonly chatProtocol?: ModelChatProtocol;
  readonly supportsTemperature?: boolean;
  readonly contextWindow?: number;
  readonly contextWindowIsInputLimit?: boolean;
  readonly maxOutputTokens?: number;
  readonly supportedReasoningEfforts?: readonly ReasoningEffort[];
}

export interface ProviderVendorTemplate {
  readonly id: string;
  readonly label: string;
  readonly vendor: string;
  readonly capabilityKind: Exclude<ProviderCapabilityKind, "image" | "moderation">;
  readonly supportedCapabilities: readonly Exclude<ProviderCapabilityKind, "image" | "moderation">[];
  readonly adapterType: ProviderAdapterType;
  readonly defaultBaseUrl: string;
  readonly defaultModels: readonly string[];
  readonly requiresApiKey: boolean;
  readonly description: string;
}
