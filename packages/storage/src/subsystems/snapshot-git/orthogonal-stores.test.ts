import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HostInfrastructureConfigSchema, ProviderSourceSchema, ModelInstanceSchema } from "@kernelbrand/protocol";
import { afterEach, describe, expect, it } from "vitest";

import { resolveHostChatConnection } from "./instance-capability-binding.js";
import { getHostVaultFilePath, saveHostVaultKey, readHostVaultKey, resolveEffectiveSourceApiKeys } from "./host-vault.js";
import { findModelReferences } from "./model-references.js";
import {
  upsertProviderSource,
  deleteProviderSource,
  addSourceApiKey,
  removeSourceApiKey,
  upsertModelInstance,
  deleteModelInstance
} from "./host-provider-store.js";
import { importMcpServersFromJson, upsertPlatformChannelInstance } from "./host-integration-store.js";
import { getHostInfrastructureFilePath, resolveHostInfrastructureDir, readHostInfrastructureConfig } from "./host-infrastructure-store.js";
import {
  deleteUserAgentSkill,
  importUserSkillMarkdown,
  listAgentSkills,
  saveUserAgentSkill,
  setAgentSkillEnabled
} from "./instance-skills-store.js";
import {
  deleteExtensionRuntimeState,
  readExtensionsState,
  writeExtensionRuntimeConfig
} from "./extension-state-store.js";
import {
  ensureOrthogonalStores,
  readInstanceProfileConfig
} from "./instance-profile-store.js";

describe("orthogonal host infrastructure & instance profile stores", () => {
  it("seeds a fresh host configuration in an isolated data directory", () => {
    const root = mkdtempSync(join(tmpdir(), "host-config-"));
    dirs.push(root);
    readHostInfrastructureConfig(root);
    const raw = JSON.parse(readFileSync(getHostInfrastructureFilePath(root), "utf8"));
    expect(HostInfrastructureConfigSchema.parse(raw)).toMatchObject({
      schemaVersion: 2,
      providerSources: expect.any(Array),
      modelInstances: expect.any(Array),
      platforms: expect.any(Array)
    });
  });
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("initializes unconfigured host profiles as unconfigured and inherits configured host default models", () => {
    const root = mkdtempSync(join(tmpdir(), "kernelbrand-ortho-"));
    dirs.push(root);
    const instanceDir = join(root, "alpha.agent");
    const hostDir = resolveHostInfrastructureDir(instanceDir);
    const { infrastructure, instanceProfiles } = ensureOrthogonalStores(instanceDir, hostDir);
    expect(resolveHostChatConnection(infrastructure, hostDir)).toBeUndefined();
    expect(instanceProfiles.profiles[0]?.primaryChat).toBeUndefined();
    expect(ensureOrthogonalStores(instanceDir, hostDir).instanceProfiles).toEqual(instanceProfiles);

    upsertProviderSource(hostDir, ProviderSourceSchema.parse({
      id: "ready_source", vendor: "Relay", label: "Ready Chat", adapterType: "openai_compatible"
    }));
    addSourceApiKey(hostDir, "ready_source", "sk-live-key-1234567890");
    const configuredInfra = upsertModelInstance(hostDir, ModelInstanceSchema.parse({
      id: "ready_model", sourceId: "ready_source", displayName: "Ready", modelId: "gpt-4.1-mini",
      capabilityKind: "chat", health: {status: "ready", latencyMs: 42}
    }));
    const betaInstanceDir = join(root, "beta.agent");
    const beta = ensureOrthogonalStores(betaInstanceDir, hostDir);
    expect(beta.instanceProfiles.profiles[0]?.primaryChat).toEqual(
      resolveHostChatConnection(configuredInfra, hostDir)?.binding
    );
  });

  it("reports incompatible infrastructure and vault files without rewriting them or losing model bindings", () => {
    const hostDir = mkdtempSync(join(tmpdir(), "kernelbrand-formats-"));
    dirs.push(hostDir);
    const configFile = getHostInfrastructureFilePath(hostDir);
    const legacyConfig = '{"schemaVersion":1,"providers":[]}';
    writeFileSync(configFile, legacyConfig);
    expect(() => readHostInfrastructureConfig(hostDir)).toThrow();
    expect(readFileSync(configFile, "utf8")).toBe(legacyConfig);

    const freshHost = join(hostDir, "fresh");
    upsertProviderSource(freshHost, ProviderSourceSchema.parse({
      id: "source", vendor: "Relay", label: "Relay", adapterType: "openai_compatible"
    }));
    const { keyEntry } = addSourceApiKey(freshHost, "source", "fixture-secret");
    const previous = upsertModelInstance(freshHost, ModelInstanceSchema.parse({
      id: "model", sourceId: "source", displayName: "Test", modelId: "upstream", capabilityKind: "chat"
    }));
    const vaultFile = getHostVaultFilePath(freshHost);
    const legacyVault = '{"source":"legacy-secret"}';
    writeFileSync(vaultFile, legacyVault);
    expect(() => removeSourceApiKey(freshHost, "source", keyEntry.id)).toThrow();
    expect(readHostInfrastructureConfig(freshHost)).toEqual(previous);
    expect(() => deleteProviderSource(freshHost, "source")).toThrow();
    expect(readHostInfrastructureConfig(freshHost)).toEqual(previous);
    expect(readFileSync(vaultFile, "utf8")).toBe(legacyVault);
  });

  it("supports dynamic provider & platform CRUD with isolated host vault secrets", () => {
    const root = mkdtempSync(join(tmpdir(), "kernelbrand-ortho-crud-"));
    dirs.push(root);
    const instanceDir = join(root, "alpha.agent");
    const hostDir = resolveHostInfrastructureDir(instanceDir);

    ensureOrthogonalStores(instanceDir, hostDir);

    const source = ProviderSourceSchema.parse({
      id: "prov_custom_openai", label: "我的中转站", vendor: "Relay", adapterType: "openai_compatible"
    });
    upsertProviderSource(hostDir, source);
    const { keyEntry } = addSourceApiKey(hostDir, source.id, "sk-test-secret-1234567890");
    expect(keyEntry.maskedPreview).toContain("••••••");
    expect(readHostVaultKey(hostDir, source.id, keyEntry.id)).toBe("sk-test-secret-1234567890");
    saveHostVaultKey(hostDir, source.id, "sk-rotated-999999999", keyEntry.id);
    expect(readHostVaultKey(hostDir, source.id, keyEntry.id)).toBe("sk-rotated-999999999");

    const withPlatform = upsertPlatformChannelInstance(hostDir, {
      id: "qq.napcat.main",
      label: "QQ 群聊桥接",
      adapterKind: "qq_onebot",
      endpoint: "ws://127.0.0.1:3001",
      authMode: "scoped_token",
      defaultAudienceCeiling: "group:default",
      enabled: true,
      notes: "NapCat OneBot v11"
    });
    expect(withPlatform.platforms.some((p) => p.id === "qq.napcat.main")).toBe(true);

    const instanceCfg = readInstanceProfileConfig(instanceDir);
    expect(findModelReferences(["mdl_custom"], instanceCfg)).toHaveLength(0);
    deleteProviderSource(hostDir, "prov_custom_openai");
    expect(readHostInfrastructureConfig(hostDir).providerSources.some((p) => p.id === "prov_custom_openai")).toBe(false);
    expect(readHostVaultKey(hostDir, source.id, keyEntry.id)).toBeUndefined();
  });

  it("supports v2 ProviderSource multi-key rotation, $ENV_VAR resolution, ModelInstances, and MCP JSON import", () => {
    const root = mkdtempSync(join(tmpdir(), "kernelbrand-ortho-v2-"));
    dirs.push(root);
    const hostDir = join(root, "host");

    const seeded = readHostInfrastructureConfig(hostDir);
    expect(seeded.schemaVersion).toBe(2);
    expect(seeded.providerSources.length).toBeGreaterThanOrEqual(6);
    expect(seeded.modelInstances.length).toBeGreaterThanOrEqual(8);

    upsertProviderSource(hostDir, {
      id: "src_sf",
      label: "SiliconFlow 硅基流动",
      vendor: "SiliconFlow",
      adapterType: "openai_compatible",
      supportedCapabilities: ["chat", "embedding"],
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKeys: [],
      keyRotationStrategy: "round_robin",
      proxyUrl: "",
      timeoutMs: 45000,
      customHeaders: {},
      discoveredModels: [],
      enabled: true
    });

    const { keyEntry: k1 } = addSourceApiKey(hostDir, "src_sf", "sk-sf-real-secret-11111111", "主 Key");
    const { keyEntry: k2 } = addSourceApiKey(hostDir, "src_sf", "$TEST_KERNELBRAND_SF_KEY", "CI 环境变量");
    expect(k1.kind).toBe("vault_secret");
    expect(k2.kind).toBe("env_var");
    expect(k2.envVarName).toBe("TEST_KERNELBRAND_SF_KEY");

    const afterKeys = readHostInfrastructureConfig(hostDir);
    const sf = afterKeys.providerSources.find((s) => s.id === "src_sf")!;
    const resolvedKeys = resolveEffectiveSourceApiKeys(hostDir, sf, {
      TEST_KERNELBRAND_SF_KEY: "sk-env-resolved-22222222"
    });
    expect(resolvedKeys).toEqual(["sk-sf-real-secret-11111111", "sk-env-resolved-22222222"]);

    upsertModelInstance(hostDir, {
      id: "mdl_sf_qwen",
      sourceId: "src_sf",
      displayName: "Qwen2.5 72B",
      modelId: "Qwen/Qwen2.5-72B-Instruct",
      capabilityKind: "chat",
      enabled: true,
      capabilities: { vision: false, tools: true, reasoning: false, streaming: true },
      defaultTemperature: 0.7,
      defaultMaxTokens: 4096,
      customParams: {},
      health: { status: "untested", latencyMs: 0 }
    });
    expect(readHostInfrastructureConfig(hostDir).modelInstances.some((m) => m.id === "mdl_sf_qwen")).toBe(true);

    removeSourceApiKey(hostDir, "src_sf", k1.id);
    deleteModelInstance(hostDir, "mdl_sf_qwen");
    expect(readHostInfrastructureConfig(hostDir).modelInstances.some((m) => m.id === "mdl_sf_qwen")).toBe(false);

    const { imported } = importMcpServersFromJson(hostDir, {
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "$GITHUB_TOKEN" }
        },
        weather: {
          url: "http://127.0.0.1:8787/mcp",
          transport: "streamable_http",
          headers: { "x-api-key": "test" }
        }
      }
    });
    expect(imported).toHaveLength(2);
    expect(imported.find((s) => s.name === "github")?.transport).toBe("stdio");
    expect(imported.find((s) => s.name === "weather")?.transport).toBe("streamable_http");
  });

  it("reads bundled SKILL.md, manages user .agent/skills CRUD, and persists extension runtime state", () => {
    const root = mkdtempSync(join(tmpdir(), "kernelbrand-skills-ext-"));
    dirs.push(root);
    const instanceDir = join(root, "atlas.agent");
    const bundledDir = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../../plugins/skills-and-mcp"
    );

    const created = saveUserAgentSkill(instanceDir, {
      slug: "build-diagnostics",
      displayName: "构建诊断流程",
      description: "自动分析构建失败根因",
      requiredMcpTools: ["local.fs"],
      inCharacterDemeanor: "清晰简洁",
      bodyMarkdown: "# Build Diagnostics\n\nInspect compiler logs first."
    });
    expect(created.source).toBe("instance_user");
    expect(created.readonly).toBe(false);

    const imported = importUserSkillMarkdown(
      instanceDir,
      `---\nskill_id: "instance.skill.imported-note"\ndisplay_name: "导入速记"\ndescription: "快速整理记录"\nrequired_mcp_tools: ["notes.append"]\n---\n\n# Note Body\n`
    );
    expect(imported.displayName).toBe("导入速记");

    setAgentSkillEnabled(instanceDir, created.id, false);
    const listed = listAgentSkills(instanceDir, bundledDir);
    expect(listed.find((s) => s.id === created.id)?.enabled).toBe(false);
    expect(listed.some((s) => s.source === "plugin_bundled" && s.readonly)).toBe(true);

    const bundled = listed.find((s) => s.source === "plugin_bundled")!;
    expect(() => deleteUserAgentSkill(instanceDir, bundled.id, bundledDir)).toThrow();

    deleteUserAgentSkill(instanceDir, created.id, bundledDir);
    expect(listAgentSkills(instanceDir, bundledDir).some((s) => s.id === created.id)).toBe(false);

    writeExtensionRuntimeConfig(
      instanceDir,
      "community.organ.audit-journal",
      { max_fragments: 4 },
      { facets: ["cognition.context_contributor"] }
    );
    const extState = readExtensionsState(instanceDir);
    expect(extState.extensions["community.organ.audit-journal"]?.config_values.max_fragments).toBe(4);
    expect(extState.extensions["community.organ.audit-journal"]?.facets).toEqual(["cognition.context_contributor"]);
    deleteExtensionRuntimeState(instanceDir, "community.organ.audit-journal");
    expect(readExtensionsState(instanceDir).extensions["community.organ.audit-journal"]).toBeUndefined();
  });
});
