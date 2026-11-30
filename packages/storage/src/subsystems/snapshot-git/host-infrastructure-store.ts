import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HostInfrastructureConfigSchema, type HostInfrastructureConfig, type ProviderSource } from "@kernelbrand/protocol";
import { atomicWriteJson } from "./atomic-file.js";
import { createDefaultHostInfrastructureConfig } from "./host-infrastructure-defaults.js";

export function resolveHostInfrastructureDir(instanceDirPath: string): string {
  return join(dirname(resolve(instanceDirPath)), "host");
}

export function getHostInfrastructureFilePath(hostDirPath: string): string {
  return join(resolve(hostDirPath), "infrastructure.json");
}

function hydrateSourceApiKeyStatuses(
  sources: readonly ProviderSource[],
  env: Readonly<Record<string, string | undefined>> = process.env
): ProviderSource[] {
  return sources.map((source) => ({
    ...source,
    apiKeys: source.apiKeys.map((entry) =>
      entry.kind === "env_var" && entry.envVarName
        ? { ...entry, envPresent: Boolean(env[entry.envVarName]?.trim()) }
        : entry
    )
  }));
}

export function readHostInfrastructureConfig(hostDirPath: string): HostInfrastructureConfig {
  const filePath = getHostInfrastructureFilePath(hostDirPath);
  if (!existsSync(filePath)) {
    const seeded = createDefaultHostInfrastructureConfig();
    writeHostInfrastructureConfig(hostDirPath, seeded);
    return seeded;
  }
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  const config = HostInfrastructureConfigSchema.parse(raw);
  return { ...config, providerSources: hydrateSourceApiKeyStatuses(config.providerSources) };
}

export function writeHostInfrastructureConfig(
  hostDirPath: string,
  config: HostInfrastructureConfig
): HostInfrastructureConfig {
  const parsed = HostInfrastructureConfigSchema.parse(config);
  const validated = { ...parsed, providerSources: hydrateSourceApiKeyStatuses(parsed.providerSources) };
  // Strip live envPresent before writing to disk so file stays deterministic
  const toDisk = {
    ...validated,
    providerSources: validated.providerSources.map((src) => ({
      ...src,
      apiKeys: src.apiKeys.map(({ envPresent: _omit, ...rest }) => rest)
    }))
  };
  atomicWriteJson(getHostInfrastructureFilePath(hostDirPath), toDisk);
  return validated;
}
