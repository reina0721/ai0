import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { HostInfrastructureConfig } from "@kernelbrand/protocol";
import {
  findModelReferences,
  getInstanceProfilesFilePath,
  InstanceArchiveManifestSchema,
  InstanceDirectoryLayout,
  readConsoleStudioConfig,
  readInstanceProfileConfig,
  type ProviderReferenceUsage
} from "@kernelbrand/storage";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";
import { discoverInstanceDirectories } from "./studio-instance.js";

interface InstanceModelUsage {
  scope: ProviderReferenceUsage["scope"] | "archive_capability_override" | "studio_subagent";
  instanceId: string;
  targetId: string;
  targetLabel: string;
}

export function sourceModelIds(infrastructure: HostInfrastructureConfig, sourceId: string): string[] {
  return infrastructure.modelInstances.filter(model => model.sourceId === sourceId).map(model => model.id);
}

export function readModelUsage(runtime: KernelBrandDaemonRuntime) {
  const directories = new Set(discoverInstanceDirectories(runtime.instancesRoot).map(id => join(runtime.instancesRoot, id)));
  if (runtime.hasActiveInstance) directories.add(runtime.instanceDir);
  const failures: string[] = [];
  const archives: Array<{
    instanceId: string;
    displayName: string;
    overrides: NonNullable<ReturnType<typeof InstanceArchiveManifestSchema.parse>["capability_slot_overrides"]>;
    profiles?: ReturnType<typeof readInstanceProfileConfig>;
    subagents: ReturnType<typeof readConsoleStudioConfig>["agency"]["subAgents"];
  }> = [];
  for (const dir of directories) {
    const manifestPath = new InstanceDirectoryLayout(dir).manifestPath;
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = InstanceArchiveManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
      const studio = readConsoleStudioConfig(dir);
      archives.push({
        instanceId: manifest.instance_id,
        displayName: studio.agentStudio.displayName,
        overrides: manifest.capability_slot_overrides ?? {},
        profiles: existsSync(getInstanceProfilesFilePath(dir)) ? readInstanceProfileConfig(dir) : undefined,
        subagents: studio.agency.subAgents
      });
    } catch {
      failures.push(basename(dir));
    }
  }

  function references(modelIds: readonly string[]): InstanceModelUsage[] {
    const ids = new Set(modelIds);
    return archives.flatMap(({ instanceId, displayName, overrides, profiles, subagents }) => {
      const usages: Array<Omit<InstanceModelUsage, "instanceId">> = profiles ? findModelReferences(modelIds, profiles) : [];
      for (const [slot, binding] of Object.entries(overrides)) {
        if (binding.mode === "Override" && binding.modelInstanceId && ids.has(binding.modelInstanceId)) {
          usages.push({ scope: "archive_capability_override", targetId: slot, targetLabel: `能力槽「${slot}」` });
        }
      }
      for (const agent of subagents) {
        if (ids.has(agent.modelInstanceId)) {
          usages.push({ scope: "studio_subagent", targetId: agent.id, targetLabel: `子智能体「${agent.name}」` });
        }
      }
      return usages.map(usage => ({ ...usage, instanceId, targetLabel: `「${displayName}」${usage.targetLabel}` }));
    });
  }

  return { failures, references };
}

export function projectModelUsages(runtime: KernelBrandDaemonRuntime, infrastructure: HostInfrastructureConfig) {
  const { references } = readModelUsage(runtime);
  return {
    sourceUsages: Object.fromEntries(infrastructure.providerSources.map(source =>
      [source.id, references(sourceModelIds(infrastructure, source.id))]
    )),
    modelUsages: Object.fromEntries(infrastructure.modelInstances.map(model => [model.id, references([model.id])]))
  };
}
