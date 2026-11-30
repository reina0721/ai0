import { describe, expect, it } from "vitest";

import {
  AgentConfigProfileSchema,
  AgentSkillRecordSchema,
  HostInfrastructureConfigSchema,
  InstanceProfileAndCapabilitiesConfigSchema,
  McpServerConfigSchema,
  ModelInstanceSchema,
  ProviderSourceSchema,
  exportProtocolSchemaCatalog
} from "./index.js";
import { PluginConfigFieldSchema } from "../plugin-manifests/index.js";

describe("orthogonal control-plane config schemas", () => {
  it("validates two-tier provider sources, model instances, MCP servers, skills, and plugin config fields", () => {
    const source = ProviderSourceSchema.parse({
      id: "src_deepseek",
      label: "DeepSeek 官方",
      vendor: "DeepSeek",
      adapterType: "deepseek",
      supportedCapabilities: ["chat"],
      baseUrl: "https://api.deepseek.com",
      apiKeys: [
        { id: "key_1", label: "主密钥", kind: "vault_secret", maskedPreview: "sk-12••••••90ab", enabled: true },
        { id: "key_2", label: "环境变量", kind: "env_var", envVarName: "DEEPSEEK_API_KEY", maskedPreview: "$DEEPSEEK_API_KEY", enabled: true }
      ],
      keyRotationStrategy: "round_robin"
    });
    expect(source.apiKeys).toHaveLength(2);
    expect(source.timeoutMs).toBe(60000);

    const model = ModelInstanceSchema.parse({
      id: "mdl_deepseek_r1",
      sourceId: "src_deepseek",
      displayName: "DeepSeek Reasoner",
      modelId: "deepseek-reasoner",
      capabilityKind: "chat",
      capabilities: { vision: false, tools: true, reasoning: true, streaming: true }
    });
    expect(model.capabilities.reasoning).toBe(true);
    expect(model.enabled).toBe(true);

    const mcp = McpServerConfigSchema.parse({
      id: "mcp_fs",
      name: "本地文件工具",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
    });
    expect(mcp.transport).toBe("stdio");
    expect(mcp.status).toBe("untested");

    const skill = AgentSkillRecordSchema.parse({
      id: "skill_review",
      slug: "daily-review",
      displayName: "每日复盘",
      source: "instance_user",
      filePath: "/tmp/SKILL.md",
      bodyMarkdown: "# Daily Review"
    });
    expect(skill.readonly).toBe(false);

    const field = PluginConfigFieldSchema.parse({
      key: "poetic_style",
      label: "诗意风格",
      type: "select",
      default: "gentle",
      options: [{ value: "gentle", label: "温柔" }]
    });
    expect(field.type).toBe("select");
  });

  it("rejects a retired host config instead of silently stripping its connection data", () => {
    expect(HostInfrastructureConfigSchema.safeParse({ schemaVersion: 1, providers: [] }).success).toBe(false);
    expect(HostInfrastructureConfigSchema.safeParse({ schemaVersion: 2, providers: [] }).success).toBe(false);
  });

  it("validates host infrastructure and soul profile/capability separation", () => {
    const infra = HostInfrastructureConfigSchema.parse({
      schemaVersion: 2,
      providerSources: [
        {
          id: "prov_deepseek",
          label: "DeepSeek",
          vendor: "DeepSeek",
          adapterType: "deepseek",
          baseUrl: "https://api.deepseek.com",
          supportedCapabilities: ["chat"]
        }
      ],
      platforms: [
        {
          id: "builtin.webchat",
          label: "WebChat",
          adapterKind: "builtin_webchat",
          authMode: "local_builtin",
          builtinPluginId: "builtin.webchat"
        }
      ]
    });
    expect(infra.providerSources).toHaveLength(1);
    expect(infra.platforms).toHaveLength(1);

    const savedWithoutLayoutPreferences = HostInfrastructureConfigSchema.parse({
      schemaVersion: 2,
      systemSettings: { appearance: "dark", accentTheme: "astral-blue" }
    });
    expect(savedWithoutLayoutPreferences.systemSettings).toMatchObject({
      appearance: "dark",
      accentTheme: "astral-blue",
      navRailMode: "expanded",
      inspectorView: "trace"
    });

    const profile = AgentConfigProfileSchema.parse({
      id: "profile_default",
      name: "默认私密配置",
      primaryChat: { modelInstanceId: "mdl_deepseek-flash" }
    });
    expect(profile.conversationGate).toEqual({ debounceMs: 1200 });
    const legacy = AgentConfigProfileSchema.parse({
      ...profile,
      conversationGate: { debounceMs: 1000, triggerAt: true, triggerKeywords: ["older"], proactiveReplyRatePct: 15 },
      socialMaskEnabled: true,
      socialMaskDampingPct: 70
    });
    expect(legacy.conversationGate).toEqual({ debounceMs: 1000 });
    expect(legacy.socialMaskEnabled).toBe(true);
    expect(legacy).not.toHaveProperty("socialMaskDampingPct");

    const instanceCfg = InstanceProfileAndCapabilitiesConfigSchema.parse({
      defaultProfileId: "profile_default",
      profiles: [profile],
      routingRules: [
        {
          id: "rule_default",
          label: "公开频道",
          umoPattern: "*:public_livestream:*",
          audienceScope: "public_all",
          profileId: "profile_default"
        }
      ],
      capabilities: {
        knowledge: {
          embeddingBinding: { modelInstanceId: "mdl_bge-m3" }
        },
        multimodal: {
          ttsBinding: { modelInstanceId: "mdl_warm-v2" }
        }
      }
    });
    expect(instanceCfg.capabilities.knowledge.embeddingBinding?.modelInstanceId).toBe("mdl_bge-m3");
    expect(instanceCfg.capabilities.multimodal.ttsBinding?.modelInstanceId).toBe("mdl_warm-v2");
    expect(exportProtocolSchemaCatalog().control_plane.HostInfrastructureConfigSchema.name).toBe(
      "HostInfrastructureConfigSchema"
    );
  });
});
