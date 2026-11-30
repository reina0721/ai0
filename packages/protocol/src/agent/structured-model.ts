import type { ChannelTokenUsage } from "../channel-run.js";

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

export interface StructuredModelRequest<T, ProviderConfig = never> {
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
  usage: ChannelTokenUsage;
}

export interface StructuredModelTransport<ProviderConfig = never> {
  generateStructured<T>(
    input: StructuredModelRequest<T, ProviderConfig>,
    signal?: AbortSignal,
    onReasoning?: (delta: string | null) => void
  ): Promise<StructuredModelResponse<T>>;
}
