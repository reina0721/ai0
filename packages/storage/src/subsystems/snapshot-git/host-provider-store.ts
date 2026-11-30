import { randomUUID } from "node:crypto";
import {
  ModelInstanceSchema,
  ProviderSourceSchema,
  type HostInfrastructureConfig,
  type ModelInstance,
  type ProviderApiKeyEntry,
  type ProviderHealth,
  type ProviderSource
} from "@kernelbrand/protocol";
import {
  isPlaceholderSecret,
  parseEnvVarReference,
  saveHostVaultKey,
  deleteHostVaultKey
} from "./host-vault.js";
import { readHostInfrastructureConfig, writeHostInfrastructureConfig } from "./host-infrastructure-store.js";

function removeVaultEntryAfterConfigWrite(
  hostDirPath: string,
  previous: HostInfrastructureConfig,
  sourceId: string,
  keyId?: string
): void {
  try {
    deleteHostVaultKey(hostDirPath, sourceId, keyId);
  } catch (error) {
    writeHostInfrastructureConfig(hostDirPath, previous);
    throw error;
  }
}

export function upsertProviderSource(
  hostDirPath: string,
  source: ProviderSource
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const validated = ProviderSourceSchema.parse(source);
  const exists = current.providerSources.some((item) => item.id === validated.id);
  const nextSources = exists
    ? current.providerSources.map((item) => (item.id === validated.id ? validated : item))
    : [...current.providerSources, validated];
  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    providerSources: nextSources
  });
}

export function deleteProviderSource(
  hostDirPath: string,
  sourceId: string
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const config = writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    providerSources: current.providerSources.filter((item) => item.id !== sourceId),
    modelInstances: current.modelInstances.filter((item) => item.sourceId !== sourceId)
  });
  removeVaultEntryAfterConfigWrite(hostDirPath, current, sourceId);
  return config;
}

export function addSourceApiKey(
  hostDirPath: string,
  sourceId: string,
  rawInput: string,
  label = ""
): { config: HostInfrastructureConfig; keyEntry: ProviderApiKeyEntry } {
  const current = readHostInfrastructureConfig(hostDirPath);
  const source = current.providerSources.find((s) => s.id === sourceId);
  if (!source) {
    throw new Error(`Provider source not found: ${sourceId}`);
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("API Key 或环境变量名不能为空");
  }

  const keyId = `key_${randomUUID().slice(0, 8)}`;
  const envVarName = parseEnvVarReference(trimmed);
  let keyEntry: ProviderApiKeyEntry;

  if (envVarName) {
    keyEntry = {
      id: keyId,
      label: label.trim() || `环境变量 ${envVarName}`,
      kind: "env_var",
      envVarName,
      maskedPreview: `$${envVarName}`,
      enabled: true
    };
  } else {
    if (isPlaceholderSecret(trimmed)) {
      throw new Error("请输入真实有效的 API Key（非脱敏占位符）");
    }
    const masked = saveHostVaultKey(hostDirPath, sourceId, trimmed, keyId);
    if (!masked) {
      throw new Error("无法保存该密钥到宿主机 Vault");
    }
    keyEntry = {
      id: keyId,
      label: label.trim() || `Key #${source.apiKeys.length + 1}`,
      kind: "vault_secret",
      maskedPreview: masked,
      enabled: true
    };
  }

  const nextSource: ProviderSource = {
    ...source,
    apiKeys: [...source.apiKeys, keyEntry]
  };
  try {
    return { config: upsertProviderSource(hostDirPath, nextSource), keyEntry };
  } catch (error) {
    if (keyEntry.kind === "vault_secret") deleteHostVaultKey(hostDirPath, sourceId, keyId);
    throw error;
  }
}

export function updateSourceApiKey(
  hostDirPath: string,
  sourceId: string,
  keyId: string,
  patch: { enabled?: boolean; label?: string }
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const source = current.providerSources.find((s) => s.id === sourceId);
  if (!source) throw new Error(`Provider source not found: ${sourceId}`);
  const nextKeys = source.apiKeys.map((entry) =>
    entry.id === keyId
      ? {
          ...entry,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.label !== undefined ? { label: patch.label } : {})
        }
      : entry
  );
  return upsertProviderSource(hostDirPath, { ...source, apiKeys: nextKeys });
}

export function removeSourceApiKey(
  hostDirPath: string,
  sourceId: string,
  keyId: string
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const source = current.providerSources.find((s) => s.id === sourceId);
  if (!source) throw new Error(`Provider source not found: ${sourceId}`);
  const target = source.apiKeys.find((entry) => entry.id === keyId);
  const config = upsertProviderSource(hostDirPath, {
    ...source,
    apiKeys: source.apiKeys.filter((entry) => entry.id !== keyId)
  });
  if (target?.kind === "vault_secret") {
    removeVaultEntryAfterConfigWrite(hostDirPath, current, sourceId, keyId);
  }
  return config;
}

// ---------------------------------------------------------------------------
// Tier-2 ModelInstance CRUD
// ---------------------------------------------------------------------------

export function upsertModelInstance(
  hostDirPath: string,
  model: ModelInstance
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const source = current.providerSources.find((s) => s.id === model.sourceId);
  if (!source) {
    throw new Error(`Provider source not found for model: ${model.sourceId}`);
  }
  const validated = ModelInstanceSchema.parse(model);
  const exists = current.modelInstances.some((item) => item.id === validated.id);
  const nextModels = exists
    ? current.modelInstances.map((item) => (item.id === validated.id ? validated : item))
    : [...current.modelInstances, validated];

  // Auto-expand source.supportedCapabilities if user adds a new capability kind model under it
  const nextSources = source.supportedCapabilities.includes(validated.capabilityKind)
    ? current.providerSources
    : current.providerSources.map((s) =>
        s.id === source.id
          ? { ...s, supportedCapabilities: [...s.supportedCapabilities, validated.capabilityKind] }
          : s
      );

  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    providerSources: nextSources,
    modelInstances: nextModels
  });
}

export function deleteModelInstance(
  hostDirPath: string,
  instanceId: string
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    modelInstances: current.modelInstances.filter((item) => item.id !== instanceId)
  });
}

export function updateModelInstanceHealth(
  hostDirPath: string,
  instanceId: string,
  health: ProviderHealth
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    modelInstances: current.modelInstances.map((item) =>
      item.id === instanceId ? { ...item, health } : item
    )
  });
}
