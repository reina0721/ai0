import type { DiscoveredRemoteModel, ModelCapabilities, ModelChatProtocol, ProviderAdapterType, ProviderCapabilityKind } from "./types.js";

export const isKimiK3 = (modelId: string): boolean => /(?:^|\/)kimi-k3(?:[.-]|$)/iu.test(modelId);
export const isFixedTemperatureKimi = (modelId: string): boolean =>
  /(?:^|\/)kimi-k(?:3|2\.[567])(?:[.-]|$)/iu.test(modelId);
export const isGlm53 = (modelId: string): boolean => /^glm-5\.3(?:-|$)/u.test(modelId);
export function resolveChatProtocol(
  adapterType: ProviderAdapterType | undefined,
  modelId: string,
  discoveredModel?: Pick<DiscoveredRemoteModel, "chatProtocol">
): ModelChatProtocol {
  if (adapterType === "anthropic") return "anthropic_messages";
  if (adapterType !== "command_code") return "chat_completions";
  return discoveredModel?.chatProtocol ?? (/^(?:anthropic\/)?claude[-/]/iu.test(modelId)
    ? "anthropic_messages"
    : "chat_completions");
}

export function inferDiscoveredCapability(
  modelId: string,
  fallback: ProviderCapabilityKind = "chat"
): ProviderCapabilityKind {
  const lower = modelId.toLowerCase();
  if (lower.includes("rerank")) return "rerank";
  if (lower.includes("embed") || lower.includes("bge-m3") || lower.includes("bge-large") || lower.includes("nomic-embed")) {
    return "embedding";
  }
  if (lower.includes("tts") || lower.includes("sovits") || lower.includes("cosyvoice") || lower.includes("speech")) {
    return "tts";
  }
  if (lower.includes("whisper") || lower.includes("sensevoice") || lower.includes("asr") || lower.includes("stt")) {
    return "stt";
  }
  if (lower.includes("guard") || lower.includes("moderation")) return "moderation";
  return fallback;
}

export function inferModelCapabilities(
  modelId: string,
  capabilityKind: ProviderCapabilityKind
): ModelCapabilities {
  const lower = modelId.toLowerCase();
  if (capabilityKind !== "chat") {
    return { vision: false, tools: false, reasoning: false, streaming: capabilityKind === "tts" };
  }
  return {
    vision: /(gpt-4|claude-3|claude-4|gemini|vl|vision)/iu.test(lower),
    tools: !/(embed|rerank)/iu.test(lower),
    reasoning: /(reasoner|-r1|\/r1|o1|o3|o4|thinking|claude-3-7|claude-3\.7|gemini-2\.5)/iu.test(lower),
    streaming: true
  };
}
