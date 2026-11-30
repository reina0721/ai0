import { PROVIDER_VENDOR_TEMPLATES } from "@kernelbrand/model-providers/metadata";
import type { DiscoveredRemoteModel, ProviderVendorTemplate } from "@kernelbrand/protocol";

export const KERNELBRAND_OPENCODE_USER_AGENT = "kernelbrand-runtime/0.1.0";
export const KERNELBRAND_EMBEDDING_PROBE_TEXT = "kernelbrand health check";
const builtinGuardModelId = "safety-l0-guard-v1";

export const hostProviderTemplates: readonly ProviderVendorTemplate[] = Object.freeze([
  ...PROVIDER_VENDOR_TEMPLATES,
  {
    id: "tpl_tts_fish",
    label: "TTS 语音合成 (FishAudio / GPT-SoVITS)",
    vendor: "FishAudio / GPT-SoVITS",
    capabilityKind: "tts",
    supportedCapabilities: ["tts"],
    adapterType: "custom_http",
    defaultBaseUrl: "http://127.0.0.1:9880",
    defaultModels: ["ai0-tts-warm-v2"],
    requiresApiKey: false,
    description: "低延迟情感语音合成与口型时间戳端点"
  },
  {
    id: "tpl_stt_sensevoice",
    label: "STT 语音识别 (SenseVoice / FunASR)",
    vendor: "FunASR / SenseVoice",
    capabilityKind: "stt",
    supportedCapabilities: ["stt"],
    adapterType: "custom_http",
    defaultBaseUrl: "http://127.0.0.1:8009",
    defaultModels: ["SenseVoiceSmall"],
    requiresApiKey: false,
    description: "本地流式语音转写与情感特征识别服务"
  },
  {
    id: "tpl_local_guard",
    label: "本地安全守卫 / LoRA",
    vendor: "Local Guard",
    capabilityKind: "guard_lora",
    supportedCapabilities: ["guard_lora"],
    adapterType: "builtin_local",
    defaultBaseUrl: "local://safety-l0-guard",
    defaultModels: [builtinGuardModelId],
    requiresApiKey: false,
    description: "内建 L0 危机拦截与安全分类模型"
  }
]);

export const builtinGuardModel: DiscoveredRemoteModel = {
  modelId: builtinGuardModelId,
  inferredCapability: "guard_lora",
  ownedBy: "kernelbrand-builtin",
  capabilities: { vision: false, tools: false, reasoning: false, streaming: false }
};
