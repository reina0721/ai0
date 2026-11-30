import type {
  AgentConfigProfile,
  HostInfrastructureConfig,
  InstanceProfileAndCapabilitiesConfig,
  ModelSlotBinding
} from "@kernelbrand/protocol";

export interface ProviderReferenceUsage {
  readonly scope: "profile_primary" | "profile_compute_override" | "capability_knowledge" | "capability_multimodal";
  readonly targetId: string;
  readonly targetLabel: string;
}

export function resolveBoundProviderModel(binding: ModelSlotBinding | undefined, infrastructure: HostInfrastructureConfig) {
  const model = infrastructure.modelInstances.find(entry => entry.id === binding?.modelInstanceId);
  const source = model && infrastructure.providerSources.find(entry => entry.id === model.sourceId);
  return model && source ? { source, model } : undefined;
}

export type ModelBindingDomains = {
  readonly profiles?: readonly AgentConfigProfile[];
  readonly capabilities?: Partial<InstanceProfileAndCapabilitiesConfig["capabilities"]>;
};

interface ConfiguredModelBinding {
  readonly modelInstanceId: string;
  readonly path: readonly (string | number)[];
  readonly usage: ProviderReferenceUsage;
}

const computeSlotLabels: ReadonlyArray<[keyof AgentConfigProfile["computeRegionOverrides"], string]> = [
  ["fallbackChat", "备用降级"],
  ["W2_agency_planner", "W2 规划"],
  ["W3_background_consolidation", "W3 后台整理"],
  ["W4_multimodal", "W4 多模态"],
  ["L0_policy_guard", "L0 策略守卫"]
];

function* configuredModelBindings(config: ModelBindingDomains): IterableIterator<ConfiguredModelBinding> {
  for (const [index, profile] of (config.profiles ?? []).entries()) {
    if (profile.primaryChat) {
      yield {
        modelInstanceId: profile.primaryChat.modelInstanceId,
        path: ["profiles", index, "primaryChat"],
        usage: {
          scope: "profile_primary",
          targetId: profile.id,
          targetLabel: `配置「${profile.name}」主力对话`
        }
      };
    }
    for (const [slot, slotLabel] of computeSlotLabels) {
      const binding = profile.computeRegionOverrides[slot];
      if (!binding) continue;
      yield {
        modelInstanceId: binding.modelInstanceId,
        path: ["profiles", index, "computeRegionOverrides", slot],
        usage: {
          scope: "profile_compute_override",
          targetId: profile.id,
          targetLabel: `配置「${profile.name}」${slotLabel}`
        }
      };
    }
  }

  const { knowledge, multimodal } = config.capabilities ?? {};
  const capabilitySlots = [
    ["knowledge", "embeddingBinding", knowledge?.embeddingBinding, "knowledge.embedding", "知识库 Embedding"],
    ["knowledge", "rerankBinding", knowledge?.rerankBinding, "knowledge.rerank", "知识库 Rerank"],
    ["multimodal", "ttsBinding", multimodal?.ttsBinding, "multimodal.tts", "语音合成 TTS"],
    ["multimodal", "sttBinding", multimodal?.sttBinding, "multimodal.stt", "语音识别 STT"]
  ] as const;
  for (const [domain, slot, binding, targetId, targetLabel] of capabilitySlots) {
    if (!binding) continue;
    yield {
      modelInstanceId: binding.modelInstanceId,
      path: ["capabilities", domain, slot],
      usage: { scope: domain === "knowledge" ? "capability_knowledge" : "capability_multimodal", targetId, targetLabel }
    };
  }
}

export function findModelReferences(
  modelInstanceIds: readonly string[],
  instanceConfig: InstanceProfileAndCapabilitiesConfig
): ProviderReferenceUsage[] {
  const ids = new Set(modelInstanceIds);
  return [...configuredModelBindings(instanceConfig)]
    .filter((reference) => ids.has(reference.modelInstanceId))
    .map((reference) => reference.usage);
}

function referenceKey(reference: ConfiguredModelBinding): string {
  return JSON.stringify(reference.path[0] === "profiles"
    ? ["profiles", reference.usage.targetId, ...reference.path.slice(2)]
    : reference.path);
}

/** Validate changed references while allowing stale slots to be cleared after a forced removal. */
export function findUnknownModelBindingChanges(
  infrastructure: HostInfrastructureConfig,
  before: ModelBindingDomains,
  after: ModelBindingDomains
) {
  const previous = new Map([...configuredModelBindings(before)].map((reference) => [referenceKey(reference), reference.modelInstanceId]));
  const sourceIds = new Set(infrastructure.providerSources.map((source) => source.id));
  const modelIds = new Set(infrastructure.modelInstances.filter((model) => sourceIds.has(model.sourceId)).map((model) => model.id));
  return [...configuredModelBindings(after)].flatMap((reference) =>
    modelIds.has(reference.modelInstanceId) || previous.get(referenceKey(reference)) === reference.modelInstanceId
      ? []
      : [{ path: [...reference.path, "modelInstanceId"], modelInstanceId: reference.modelInstanceId }]
  );
}
