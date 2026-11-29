import { ExtensionMarketEntrySchema, type ExtensionMarketEntry, type PluginOrigin } from "@ai0/protocol";

const BUILTIN_EXTENSION_MARKET_CATALOG: readonly ExtensionMarketEntry[] = Object.freeze([
  ExtensionMarketEntrySchema.parse({
    id: "community.organ.dream-journal",
    displayName: "Dream Journal（梦境手记）",
    version: "1.0.0",
    author: "ai0-community",
    description: "在 W3 睡眠反思期间将对话余温整理为诗意梦境片段并注入意识黑板第 9 槽位。",
    facets: ["cognition.context_contributor"],
    carrierKind: "native_code_plugin",
    tags: ["sleep", "memory", "poetic"],
    permissions: {
      read_blackboard_domains: ["D1_WORKING_TURN", "D2_CONTINUOUS_STATES", "D3_MEMORY_PROJECTION"],
      propose_mutation_domains: ["D3_MEMORY_PROJECTION"],
      max_audience_scope: "only_owner",
      network_access: false
    },
    configFields: []
  }),
  ExtensionMarketEntrySchema.parse({
    id: "community.bridge.napcat-onebot",
    displayName: "NapCat OneBot v11 消息桥接",
    version: "1.2.0",
    author: "ai0-ecosystem",
    description: "零代码 Protocol v0 协议桥接扩展，快速对接 NapCat / Lagrange OneBot v11 接入 QQ 私聊与群聊。",
    facets: ["channel.bridge","perception.ingress","expression.realizer","console.config_schema"],
    carrierKind: "zero_code_protocol_bridge",
    tags: ["qq", "onebot", "im", "bridge"],
    permissions: {
      read_blackboard_domains: ["D1_WORKING_TURN"],
      propose_mutation_domains: [],
      max_audience_scope: "group:default",
      network_access: true
    },
    configFields: [
      { key: "ws_endpoint", label: "OneBot WebSocket 地址", type: "string", default: "ws://127.0.0.1:3001", hint: "反向或正向 WS 端点" },
      { key: "access_token", label: "鉴权 Token", type: "secret", default: "", hint: "对应 NapCat 配置的 access_token" },
      { key: "auto_reply_at", label: "群聊仅响应 @ 提及", type: "bool", default: true, hint: "降低群聊噪声触发" },
      { key: "rate_limit_rpm", label: "每分钟限频 (RPM)", type: "int", default: 12, min: 1, max: 60 }
    ]
  }),
  ExtensionMarketEntrySchema.parse({
    id: "community.organ.pomodoro-companion",
    displayName: "番茄钟专注陪伴器官",
    version: "1.1.0",
    author: "ai0-ecosystem",
    description: "在主人编码或学习专注周期结束时，结合 D2 疲劳度发出温和的休息提醒与小段复盘提议。",
    facets: ["cognition.context_contributor"],
    carrierKind: "declarative_blueprint_asset",
    tags: ["focus", "pomodoro", "care"],
    permissions: {
      read_blackboard_domains: ["D2_CONTINUOUS_STATES", "D4_COMMITMENTS_TASKS"],
      propose_mutation_domains: ["D4_COMMITMENTS_TASKS"],
      max_audience_scope: "only_owner",
      network_access: false
    },
    configFields: [
      { key: "focus_minutes", label: "专注时长（分钟）", type: "int", default: 25, min: 10, max: 90 },
      { key: "break_minutes", label: "休息时长（分钟）", type: "int", default: 5, min: 2, max: 30 },
      { key: "gentle_tone", label: "提醒语气温柔度", type: "select", default: "warm", options: [{ value: "warm", label: "温柔鼓励" }, { value: "concise", label: "简短提醒" }, { value: "playful", label: "轻快调侃" }] },
      { key: "auto_mute_during_flow", label: "深度心流期自动静音", type: "bool", default: true }
    ]
  }),
  ExtensionMarketEntrySchema.parse({
    id: "community.media.live2d-viseme-bridge",
    displayName: "Live2D 三锚点口型表情桥",
    version: "1.0.4",
    author: "ai0-media-lab",
    description: "将 W1 伴生情感标签与 TTS Viseme 流映射为 Live2D Cubism 参数与眼神先行微表情。",
    facets: ["expression.media_transcoder"],
    carrierKind: "zero_code_protocol_bridge",
    tags: ["live2d", "avatar", "viseme", "embodiment"],
    permissions: {
      read_blackboard_domains: ["D2_CONTINUOUS_STATES"],
      propose_mutation_domains: [],
      max_audience_scope: "public_all",
      network_access: false
    },
    configFields: [
      { key: "osc_port", label: "VTubeStudio / OSC 端口", type: "int", default: 8001, min: 1024, max: 65535 },
      { key: "eye_gaze_lead_ms", label: "视线先行提前量 (ms)", type: "int", default: 180, min: 0, max: 500 },
      { key: "idle_blink_enabled", label: "待机微呼吸与眨眼", type: "bool", default: true }
    ]
  }),
  ExtensionMarketEntrySchema.parse({
    id: "community.organ.ambient-weather-diary",
    displayName: "环境天气与节气感知包",
    version: "1.0.2",
    author: "ai0-community",
    description: "将所在城市天气与日出日落节律转化为低噪声情境线索，让早晚问候贴合真实季节。",
    facets: ["extension.asset_codec"],
    carrierKind: "declarative_blueprint_asset",
    tags: ["weather", "ambient", "ritual"],
    permissions: {
      read_blackboard_domains: ["D2_CONTINUOUS_STATES"],
      propose_mutation_domains: [],
      max_audience_scope: "only_owner",
      network_access: true
    },
    configFields: [
      { key: "city_name", label: "城市名称", type: "string", default: "Shanghai", hint: "用于查询公开天气预报" },
      { key: "refresh_interval_min", label: "刷新间隔（分钟）", type: "int", default: 60, min: 15, max: 360 },
      { key: "mention_rain_umbrella", label: "雨天主动提醒带伞", type: "bool", default: true }
    ]
  }),
  ExtensionMarketEntrySchema.parse({
    id: "community.action.web-search-bridge",
    displayName: "联网检索与摘要工具桥",
    version: "1.3.0",
    author: "ai0-ecosystem",
    description: "对接 SearXNG / Tavily / Brave 检索接口，向 W2 规划器提供标记为 untrusted_external 的只读网页摘要。",
    facets: ["agent.tool_provider"],
    carrierKind: "zero_code_protocol_bridge",
    tags: ["search", "web", "mcp", "rag"],
    permissions: {
      read_blackboard_domains: ["D1_WORKING_TURN"],
      propose_mutation_domains: [],
      max_audience_scope: "only_owner",
      network_access: true
    },
    configFields: [
      { key: "engine", label: "检索引擎", type: "select", default: "searxng", options: [{ value: "searxng", label: "SearXNG（自托管）" }, { value: "tavily", label: "Tavily API" }, { value: "brave", label: "Brave Search" }] },
      { key: "endpoint_url", label: "检索端点 URL", type: "string", default: "http://127.0.0.1:8888/search" },
      { key: "api_key", label: "API Key（可选）", type: "secret", default: "" },
      { key: "max_results", label: "最大返回条数", type: "int", default: 5, min: 1, max: 12 }
    ]
  })
]);

export async function listMarketCatalog(installed: ReadonlyMap<string, { origin: PluginOrigin }>, customRegistryUrl?: string): Promise<ExtensionMarketEntry[]> {
  const entries: ExtensionMarketEntry[] = [...BUILTIN_EXTENSION_MARKET_CATALOG];

  if (customRegistryUrl && /^https?:\/\//iu.test(customRegistryUrl.trim())) {
    try {
      const res = await fetch(customRegistryUrl.trim(), { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const json = (await res.json()) as unknown;
        const rawList = Array.isArray(json)
          ? json
          : json && typeof json === "object" && Array.isArray((json as Record<string, unknown>).extensions)
            ? ((json as Record<string, unknown>).extensions as unknown[])
            : [];
        for (const item of rawList) {
          const parsed = ExtensionMarketEntrySchema.safeParse(item);
          if (parsed.success && !entries.some((e) => e.id === parsed.data.id)) {
            entries.push(parsed.data);
          }
        }
      }
    } catch {
      // Gracefully ignore unreachable custom registry URLs
    }
  }

  return entries.map((entry) => {
    const existing = installed.get(entry.id);
    return {
      ...entry,
      installed: Boolean(existing),
      builtin: existing?.origin === "builtin"
    };
  });
}
