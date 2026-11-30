import { atomicWriteJson } from "./atomic-file.js";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  InstanceProfileAndCapabilitiesConfigSchema,
  type HostInfrastructureConfig,
  type InstanceProfileAndCapabilitiesConfig
} from "@kernelbrand/protocol";
import { resolveHostInfrastructureDir, readHostInfrastructureConfig } from "./host-infrastructure-store.js";
import { resolveHostChatConnection } from "./instance-capability-binding.js";

export function getInstanceProfilesFilePath(instanceDirPath: string): string {
  return join(resolve(instanceDirPath), "config", "profiles.json");
}

export function createDefaultInstanceProfileConfig(
  infrastructure: HostInfrastructureConfig,
  hostDirPath: string
): InstanceProfileAndCapabilitiesConfig {
  return InstanceProfileAndCapabilitiesConfigSchema.parse({
    schemaVersion: 1,
    defaultProfileId: "default",
    profiles: [
      {
        id: "default",
        name: "Default",
        primaryChat: resolveHostChatConnection(infrastructure, hostDirPath)?.binding
      }
    ],
    routingRules: [],
    capabilities: { knowledge: {}, multimodal: {} }
  });
}

export function ensureOrthogonalStores(
  instanceDirPath: string,
  hostDirPath: string = resolveHostInfrastructureDir(instanceDirPath)
): {
  infrastructure: HostInfrastructureConfig;
  instanceProfiles: InstanceProfileAndCapabilitiesConfig;
} {
  const infrastructure = readHostInfrastructureConfig(hostDirPath);
  const instanceProfiles = readInstanceProfileConfig(instanceDirPath, infrastructure, hostDirPath);
  return { infrastructure, instanceProfiles };
}

export function readInstanceProfileConfig(
  instanceDirPath: string,
  infrastructure?: HostInfrastructureConfig,
  hostDirPath: string = resolveHostInfrastructureDir(instanceDirPath)
): InstanceProfileAndCapabilitiesConfig {
  const filePath = getInstanceProfilesFilePath(instanceDirPath);
  if (!existsSync(filePath)) {
    const seeded = createDefaultInstanceProfileConfig(
      infrastructure ?? readHostInfrastructureConfig(hostDirPath),
      hostDirPath
    );
    return writeInstanceProfileConfig(instanceDirPath, seeded);
  }
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  return InstanceProfileAndCapabilitiesConfigSchema.parse(raw);
}

export function writeInstanceProfileConfig(
  instanceDirPath: string,
  config: InstanceProfileAndCapabilitiesConfig
): InstanceProfileAndCapabilitiesConfig {
  const validated = InstanceProfileAndCapabilitiesConfigSchema.parse(config);
  atomicWriteJson(getInstanceProfilesFilePath(instanceDirPath), validated);
  return validated;
}
