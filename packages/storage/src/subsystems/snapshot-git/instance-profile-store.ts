import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  InstanceProfileAndCapabilitiesConfigSchema,
  type HostInfrastructureConfig,
  type InstanceProfileAndCapabilitiesConfig
} from "@ai0/protocol";
import {
  createDefaultHostInfrastructureConfig,
  readHostInfrastructureConfig,
  resolveHostInfrastructureDir
} from "./host-infrastructure-store.js";
import { resolveHostDefaultChatBinding } from "./instance-capability-binding.js";

export function getInstanceProfilesFilePath(instanceDirPath: string): string {
  return join(resolve(instanceDirPath), "config", "profiles.json");
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", encoding: "utf8" });
    renameSync(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

export function createDefaultInstanceProfileConfig(
  infrastructure: HostInfrastructureConfig = createDefaultHostInfrastructureConfig()
): InstanceProfileAndCapabilitiesConfig {
  return InstanceProfileAndCapabilitiesConfigSchema.parse({
    schemaVersion: 1,
    defaultProfileId: "default",
    profiles: [
      {
        id: "default",
        name: "Default",
        primaryChat:
          resolveHostDefaultChatBinding(infrastructure) ?? {
            providerId: "unconfigured",
            modelId: "unconfigured"
          }
      }
    ],
    routingRules: [],
    capabilities: { knowledge: {}, multimodal: {} }
  });
}

export function ensureOrthogonalStoresMigrated(
  instanceDirPath: string,
  hostDirPath: string = resolveHostInfrastructureDir(instanceDirPath)
): {
  infrastructure: HostInfrastructureConfig;
  instanceProfiles: InstanceProfileAndCapabilitiesConfig;
} {
  const infrastructure = readHostInfrastructureConfig(hostDirPath);
  const instanceProfiles = existsSync(getInstanceProfilesFilePath(instanceDirPath))
    ? readInstanceProfileConfig(instanceDirPath)
    : writeInstanceProfileConfig(instanceDirPath, createDefaultInstanceProfileConfig(infrastructure));
  return { infrastructure, instanceProfiles };
}

export function readInstanceProfileConfig(instanceDirPath: string): InstanceProfileAndCapabilitiesConfig {
  const filePath = getInstanceProfilesFilePath(instanceDirPath);
  if (!existsSync(filePath)) {
    const seeded = createDefaultInstanceProfileConfig(
      readHostInfrastructureConfig(resolveHostInfrastructureDir(instanceDirPath))
    );
    writeInstanceProfileConfig(instanceDirPath, seeded);
    return seeded;
  }
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  return InstanceProfileAndCapabilitiesConfigSchema.parse(raw);
}

export function writeInstanceProfileConfig(
  instanceDirPath: string,
  config: InstanceProfileAndCapabilitiesConfig
): InstanceProfileAndCapabilitiesConfig {
  const validated = InstanceProfileAndCapabilitiesConfigSchema.parse({ ...config, schemaVersion: 1 });
  atomicWriteJson(getInstanceProfilesFilePath(instanceDirPath), validated);
  return validated;
}
