import type {
  HostInfrastructureConfig,
  InstanceProfileAndCapabilitiesConfig,
  ModelSlotBinding,
  ProviderCapabilityKind
} from "@ai0/protocol";
import type { InstanceArchiveManifest } from "./instance-directory.js";

function availableModels(infrastructure: HostInfrastructureConfig, capability: ProviderCapabilityKind | "vision") {
  const sources = new Map(infrastructure.providerSources.filter((source) => source.enabled).map((source) => [source.id, source]));
  return infrastructure.modelInstances
    .flatMap((model) => {
      const source = sources.get(model.sourceId);
      if (
        !source ||
        !model.enabled ||
        model.health.status === "error" ||
        (capability === "vision"
          ? !(model.capabilityKind === "chat" && model.capabilities.vision)
          : model.capabilityKind !== capability)
      ) {
        return [];
      }
      const keylessAllowed =
        source.adapterType === "ollama" ||
        source.adapterType === "builtin_local" ||
        source.adapterType === "custom_http";
      const hasKey = source.apiKeys.some((key) => key.enabled && (key.kind !== "env_var" || key.envPresent));
      if (!hasKey && !keylessAllowed) return [];
      if (!hasKey && keylessAllowed && model.health.status !== "ready") return [];
      const rank =
        hasKey && model.health.status === "ready"
          ? 4
          : keylessAllowed && model.health.status === "ready"
            ? 3
            : hasKey && model.health.status === "configured"
              ? 2
              : hasKey
                ? 1
                : 0;
      if (rank === 0) return [];
      return [
        {
          rank,
          binding: { providerId: source.id, modelId: model.modelId, modelInstanceId: model.id }
        }
      ];
    })
    .sort((left, right) => right.rank - left.rank)
    .map((model) => model.binding);
}

export function resolveHostDefaultChatBinding(infrastructure: HostInfrastructureConfig): ModelSlotBinding | undefined {
  return availableModels(infrastructure, "chat")[0];
}

export function resolveInstanceTurnModelBinding(
  instanceManifest: InstanceArchiveManifest,
  instanceProfiles: InstanceProfileAndCapabilitiesConfig,
  infrastructure: HostInfrastructureConfig
) {
  const profile =
    instanceProfiles.profiles.find((item) => item.id === instanceManifest.active_model_profile) ??
    instanceProfiles.profiles.find((item) => item.id === instanceProfiles.defaultProfileId);

  const resolveSlot = (
    slotKey: "consciousness" | "vision" | "speech" | "embedding" | "transcription",
    capability: ProviderCapabilityKind | "vision",
    inherited?: ModelSlotBinding
  ) => {
    const models = availableModels(infrastructure, capability);
    const slotOverride =
      instanceManifest.capability_slot_overrides?.[
        slotKey === "consciousness" ? "reasoning" : slotKey
      ] ??
      (slotKey === "consciousness" || slotKey === "vision" || slotKey === "speech"
        ? instanceManifest.module_overrides?.[slotKey]
        : undefined);
    if (slotOverride?.mode === "Override") {
      const binding = models.find(
        (model) =>
          model.providerId === slotOverride.sourceId &&
          (model.modelId === slotOverride.modelId || model.modelInstanceId === slotOverride.modelId)
      );
      const voiceId = "voiceId" in slotOverride ? slotOverride.voiceId : ("voice_id" in slotOverride ? slotOverride.voice_id : undefined);
      return binding && { ...binding, ...(voiceId ? { voice_id: voiceId } : {}) };
    }
    return (
      models.find(
        (model) =>
          inherited?.providerId === model.providerId &&
          (inherited.modelInstanceId
            ? inherited.modelInstanceId === model.modelInstanceId
            : inherited.modelId === model.modelId)
      ) ?? models[0]
    );
  };

  return {
    consciousness: resolveSlot("consciousness", "chat", profile?.primaryChat),
    vision: resolveSlot("vision", "vision", profile?.computeRegionOverrides.W4_multimodal),
    speech: resolveSlot("speech", "tts", instanceProfiles.capabilities.multimodal.ttsBinding),
    embedding: resolveSlot("embedding", "embedding", instanceProfiles.capabilities.knowledge.embeddingBinding),
    transcription: resolveSlot("transcription", "stt", instanceProfiles.capabilities.multimodal.sttBinding)
  };
}
