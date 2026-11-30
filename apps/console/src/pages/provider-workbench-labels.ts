import { ProviderCapabilityKindSchema, type ProviderCapabilityKind, type ReasoningEffort } from "@kernelbrand/protocol";

export const CAPABILITY_LABELS: Record<ProviderCapabilityKind, string> = {
  chat: "LLM 对话",
  embedding: "Embedding",
  rerank: "Rerank",
  tts: "TTS 语音",
  stt: "STT 识别",
  guard_lora: "本地守卫"
};

export const CAPABILITY_TABS: ReadonlyArray<{ id: "all" | ProviderCapabilityKind; label: string }> = [
  { id: "all", label: "全部" },
  ...ProviderCapabilityKindSchema.options.map(id => ({ id, label: CAPABILITY_LABELS[id] }))
];

export const REASONING_EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = {
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高"
};
