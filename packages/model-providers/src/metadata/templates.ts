import type { ProviderAdapterType, ProviderVendorTemplate } from "./types.js";

export const HOSTED_CHAT_PROVIDER_TEMPLATES: readonly ProviderVendorTemplate[] = Object.freeze([
  {
    id: "tpl_opencode_go",
    label: "OpenCode Go",
    vendor: "OpenCode Go",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "opencode_go",
    defaultBaseUrl: "https://opencode.ai/inference/go/openai/v1",
    defaultModels: ["glm-5.3-flash"],
    requiresApiKey: true,
    description: "OpenCode Go 订阅的编码模型"
  },
  {
    id: "tpl_command_code",
    label: "Command Code",
    vendor: "Command Code",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "command_code",
    defaultBaseUrl: "https://api.commandcode.ai/provider/v1",
    defaultModels: ["deepseek/deepseek-v4-flash"],
    requiresApiKey: true,
    description: "一个 API Key 接入 Claude、GPT 和开放模型"
  },
  {
    id: "tpl_openrouter",
    label: "OpenRouter 聚合路由",
    vendor: "OpenRouter",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "openrouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModels: ["openai/gpt-4.1-mini"],
    requiresApiKey: true,
    description: "从统一目录选用不同厂商的对话模型"
  },
  {
    id: "tpl_moonshot",
    label: "Kimi 开放平台",
    vendor: "Moonshot AI",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "moonshot",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    defaultModels: ["kimi-k3.1-pro"],
    requiresApiKey: true,
    description: "月之暗面 Kimi 国内标准 API"
  },
  {
    id: "tpl_zhipu",
    label: "智谱 GLM",
    vendor: "智谱 AI",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "zhipu",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModels: ["glm-5.3", "glm-5.3-flash"],
    requiresApiKey: true,
    description: "智谱开放平台国内标准 API"
  }
]);

const INTEGRATED_PROVIDER_BASE_URLS = new Map(
  HOSTED_CHAT_PROVIDER_TEMPLATES.map((template) => [template.adapterType, template.defaultBaseUrl])
);

export type IntegratedProvider = Extract<ProviderAdapterType, "opencode_go" | "command_code" | "openrouter" | "moonshot" | "zhipu">;

export function isIntegratedProvider(adapterType: ProviderAdapterType | undefined): adapterType is IntegratedProvider {
  return adapterType !== undefined && INTEGRATED_PROVIDER_BASE_URLS.has(adapterType);
}

export function integratedProviderBaseUrl(adapterType: IntegratedProvider): string | undefined {
  return INTEGRATED_PROVIDER_BASE_URLS.get(adapterType);
}

export const PROVIDER_VENDOR_TEMPLATES: readonly ProviderVendorTemplate[] = Object.freeze([
  {
    id: "tpl_deepseek",
    label: "DeepSeek 官方",
    vendor: "DeepSeek",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "deepseek",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModels: ["deepseek-chat", "deepseek-reasoner"],
    requiresApiKey: true,
    description: "DeepSeek 官方 API，支持高性价比对话与 R1 深度推理"
  },
  {
    id: "tpl_openai",
    label: "OpenAI / 兼容中转",
    vendor: "OpenAI Compatible",
    capabilityKind: "chat",
    supportedCapabilities: ["chat", "embedding", "tts", "stt"],
    adapterType: "openai_compatible",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModels: ["gpt-4.1", "gpt-4.1-mini"],
    requiresApiKey: true,
    description: "OpenAI 官方或任意 OneAPI / NewAPI / OpenRouter 兼容聚合站"
  },
  {
    id: "tpl_anthropic",
    label: "Anthropic Claude",
    vendor: "Anthropic",
    capabilityKind: "chat",
    supportedCapabilities: ["chat"],
    adapterType: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModels: ["claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"],
    requiresApiKey: true,
    description: "Anthropic 原生接口，支持长上下文推理、视觉与工具调用"
  },
  {
    id: "tpl_gemini",
    label: "Google Gemini",
    vendor: "Google",
    capabilityKind: "chat",
    supportedCapabilities: ["chat", "embedding"],
    adapterType: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    requiresApiKey: true,
    description: "Google Gemini OpenAI 兼容端点，支持多模态视觉与百万上下文"
  },
  {
    id: "tpl_siliconflow",
    label: "SiliconFlow 硅基流动",
    vendor: "SiliconFlow",
    capabilityKind: "chat",
    supportedCapabilities: ["chat", "embedding", "rerank"],
    adapterType: "openai_compatible",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModels: ["Qwen/Qwen2.5-72B-Instruct", "BAAI/bge-m3", "BAAI/bge-reranker-v2-m3"],
    requiresApiKey: true,
    description: "一站式接入对话、Embedding 嵌入与 Rerank 重排模型（单 Key 复用）"
  },
  ...HOSTED_CHAT_PROVIDER_TEMPLATES,
  {
    id: "tpl_ollama_chat",
    label: "Ollama 本地引擎",
    vendor: "Ollama",
    capabilityKind: "chat",
    supportedCapabilities: ["chat", "embedding"],
    adapterType: "ollama",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    defaultModels: ["qwen2.5:7b-instruct", "bge-m3"],
    requiresApiKey: false,
    description: "本机 Ollama 服务，自动通过 /api/tags 拉取已下载模型"
  },
  {
    id: "tpl_embed_ollama",
    label: "Embedding 向量嵌入服务",
    vendor: "Ollama / SiliconFlow",
    capabilityKind: "embedding",
    supportedCapabilities: ["embedding"],
    adapterType: "ollama",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    defaultModels: ["bge-m3"],
    requiresApiKey: false,
    description: "专用于知识库与长期记忆向量检索的嵌入服务"
  },
  {
    id: "tpl_rerank_sf",
    label: "Reranker 精排服务",
    vendor: "SiliconFlow",
    capabilityKind: "rerank",
    supportedCapabilities: ["rerank"],
    adapterType: "custom_http",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModels: ["BAAI/bge-reranker-v2-m3"],
    requiresApiKey: true,
    description: "用于 RAG 混合检索候选二次精排"
  }
]);
