import {
  HostInfrastructureConfigSchema,
  McpServerConfigSchema,
  ModelInstanceSchema,
  ProviderSourceSchema,
  type HostInfrastructureConfig,
  type ModelInstance,
  type ProviderSource
} from "@kernelbrand/protocol";

export function createDefaultHostInfrastructureConfig(): HostInfrastructureConfig {
  const providerSources: ProviderSource[] = [
    ProviderSourceSchema.parse({
      id: "prov_deepseek_v3",
      label: "DeepSeek",
      vendor: "DeepSeek",
      adapterType: "deepseek",
      supportedCapabilities: ["chat"],
      baseUrl: "https://api.deepseek.com",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_claude_sonnet",
      label: "Anthropic Claude",
      vendor: "Anthropic",
      adapterType: "anthropic",
      supportedCapabilities: ["chat"],
      baseUrl: "https://api.anthropic.com/v1",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_ollama_local",
      label: "Ollama (本地)",
      vendor: "Ollama",
      adapterType: "ollama",
      supportedCapabilities: ["chat", "embedding"],
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_bge_embed",
      label: "Ollama BGE Embedding",
      vendor: "Ollama / SiliconFlow",
      adapterType: "ollama",
      supportedCapabilities: ["embedding"],
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_bge_rerank",
      label: "SiliconFlow Reranker",
      vendor: "SiliconFlow",
      adapterType: "custom_http",
      supportedCapabilities: ["rerank"],
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_fish_tts",
      label: "FishAudio / GPT-SoVITS",
      vendor: "FishAudio / GPT-SoVITS",
      adapterType: "custom_http",
      supportedCapabilities: ["tts"],
      baseUrl: "http://127.0.0.1:9880",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_sensevoice_stt",
      label: "SenseVoice",
      vendor: "FunASR / SenseVoice",
      adapterType: "custom_http",
      supportedCapabilities: ["stt"],
      baseUrl: "http://127.0.0.1:8009",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    }),
    ProviderSourceSchema.parse({
      id: "prov_local_guard_lora",
      label: "本地安全守卫",
      vendor: "Local Guard",
      adapterType: "builtin_local",
      supportedCapabilities: ["guard_lora"],
      baseUrl: "local://safety-l0-guard",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      enabled: true
    })
  ];

  const modelInstances: ModelInstance[] = [
    ModelInstanceSchema.parse({
      id: "mdl_deepseek_flash",
      sourceId: "prov_deepseek_v3",
      displayName: "DeepSeek Flash",
      modelId: "deepseek-flash",
      capabilityKind: "chat",
      enabled: true,
      capabilities: { vision: false, tools: true, reasoning: false, streaming: true },
      contextWindow: 128000,
      defaultTemperature: 0.78,
      defaultMaxTokens: 4096
    }),
    ModelInstanceSchema.parse({
      id: "mdl_deepseek_chat",
      sourceId: "prov_deepseek_v3",
      displayName: "DeepSeek Chat",
      modelId: "deepseek-chat",
      capabilityKind: "chat",
      enabled: true,
      capabilities: { vision: false, tools: true, reasoning: false, streaming: true },
      contextWindow: 128000,
      defaultTemperature: 0.75,
      defaultMaxTokens: 4096
    }),
    ModelInstanceSchema.parse({
      id: "mdl_deepseek_reasoner",
      sourceId: "prov_deepseek_v3",
      displayName: "DeepSeek Reasoner (R1)",
      modelId: "deepseek-reasoner",
      capabilityKind: "chat",
      enabled: true,
      capabilities: { vision: false, tools: true, reasoning: true, streaming: true },
      contextWindow: 128000,
      defaultTemperature: 0.6,
      defaultMaxTokens: 8192
    }),
    ModelInstanceSchema.parse({
      id: "mdl_claude_37_sonnet",
      sourceId: "prov_claude_sonnet",
      displayName: "Claude 3.7 Sonnet",
      modelId: "claude-3-7-sonnet-latest",
      capabilityKind: "chat",
      enabled: true,
      capabilities: { vision: true, tools: true, reasoning: true, streaming: true },
      contextWindow: 200000,
      defaultTemperature: 0.45,
      defaultMaxTokens: 8192
    }),
    ModelInstanceSchema.parse({
      id: "mdl_ollama_qwen25",
      sourceId: "prov_ollama_local",
      displayName: "Qwen 2.5 7B Instruct",
      modelId: "qwen2.5:7b-instruct",
      capabilityKind: "chat",
      enabled: true,
      capabilities: { vision: false, tools: true, reasoning: false, streaming: true },
      contextWindow: 32768,
      defaultTemperature: 0.65,
      defaultMaxTokens: 2048
    }),
    ModelInstanceSchema.parse({
      id: "mdl_bge_m3_embed",
      sourceId: "prov_bge_embed",
      displayName: "BGE-M3 Embedding",
      modelId: "bge-m3",
      capabilityKind: "embedding",
      enabled: true,
      capabilities: { vision: false, tools: false, reasoning: false, streaming: false },
      defaultTemperature: 0,
      defaultMaxTokens: 512
    }),
    ModelInstanceSchema.parse({
      id: "mdl_bge_reranker_v2",
      sourceId: "prov_bge_rerank",
      displayName: "BGE Reranker v2 M3",
      modelId: "BAAI/bge-reranker-v2-m3",
      capabilityKind: "rerank",
      enabled: true,
      capabilities: { vision: false, tools: false, reasoning: false, streaming: false },
      defaultTemperature: 0,
      defaultMaxTokens: 512
    }),
    ModelInstanceSchema.parse({
      id: "mdl_fish_tts_warm",
      sourceId: "prov_fish_tts",
      displayName: "Warm Voice v2",
      modelId: "ai0-tts-warm-v2",
      capabilityKind: "tts",
      enabled: true,
      capabilities: { vision: false, tools: false, reasoning: false, streaming: true },
      defaultTemperature: 0.7,
      defaultMaxTokens: 1024
    }),
    ModelInstanceSchema.parse({
      id: "mdl_sensevoice_small",
      sourceId: "prov_sensevoice_stt",
      displayName: "SenseVoice Small",
      modelId: "SenseVoiceSmall",
      capabilityKind: "stt",
      enabled: true,
      capabilities: { vision: false, tools: false, reasoning: false, streaming: false },
      defaultTemperature: 0,
      defaultMaxTokens: 1024
    }),
    ModelInstanceSchema.parse({
      id: "mdl_local_guard_v1",
      sourceId: "prov_local_guard_lora",
      displayName: "L0 Safety Guard v1",
      modelId: "safety-l0-guard-v1",
      capabilityKind: "guard_lora",
      enabled: true,
      capabilities: { vision: false, tools: false, reasoning: false, streaming: false },
      defaultTemperature: 0,
      defaultMaxTokens: 256,
      health: { status: "ready", latencyMs: 0, detail: "本地内建守卫就绪" }
    })
  ];

  return HostInfrastructureConfigSchema.parse({
    schemaVersion: 2,
    providerSources,
    modelInstances,
    platforms: [
      {
        id: "builtin.webchat",
        label: "WebChat (内置官方通道)",
        adapterKind: "builtin_webchat",
        endpoint: "/protocol/v0/channel",
        authMode: "local_builtin",
        defaultAudienceCeiling: "only_owner",
        enabled: true,
        builtinPluginId: "builtin.webchat",
        notes: "随仓官方网页交互通道，通过标准 Protocol v0 接入网关"
      },
      {
        id: "builtin.terminal",
        label: "Terminal CLI (内置终端通道)",
        adapterKind: "builtin_terminal",
        endpoint: "/protocol/v0/channel",
        authMode: "local_builtin",
        defaultAudienceCeiling: "only_owner",
        enabled: true,
        builtinPluginId: "builtin.terminal",
        notes: "命令行终端交互通道"
      }
    ],
    mcpServers: [
      McpServerConfigSchema.parse({
        id: "mcp_filesystem_local",
        name: "Local Workspace FS (示例)",
        description: "标准 stdio MCP 文件工具示例；启用前请确认目录作用域。",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
        enabled: false,
        status: "untested",
        discoveredTools: [
          { name: "read_file", description: "读取授权工作区文本文件", risk: "read_only_safe" },
          { name: "list_directory", description: "列出授权目录文件清单", risk: "read_only_safe" }
        ]
      })
    ],
    systemSettings: {
      auth2faEnabled: false,
      proxyUrl: "",
      codeSandboxEnabled: true,
      breakReminderMinutes: 180,
      safetyContactInfo: "",
      appearance: "light",
      accentTheme: "astral-blue"
    }
  });
}
