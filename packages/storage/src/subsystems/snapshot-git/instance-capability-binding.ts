import { resolveCapabilitySlots } from "@kernelbrand/protocol";
import type {
  HostInfrastructureConfig,
  InstanceProfileAndCapabilitiesConfig,
  ModelSlotBinding,
  ProviderCapabilityKind
} from "@kernelbrand/protocol";
import type { InstanceArchiveManifest } from "./instance-directory.js";
import { resolveEffectiveSourceApiKeys } from "./host-vault.js";
import { resolveBoundProviderModel } from "./model-references.js";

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
          binding: { modelInstanceId: model.id }
        }
      ];
    })
    .sort((left, right) => right.rank - left.rank)
    .map((model) => model.binding);
}

export function resolveChatConnection(
  infrastructure: HostInfrastructureConfig,
  binding: ModelSlotBinding | undefined,
  hostDir: string
) {
  const resolved = resolveBoundProviderModel(binding, infrastructure);
  if (!resolved) return;
  const { source, model } = resolved;
  const { adapterType } = source;
  if (
    !source.enabled ||
    adapterType === "builtin_local" ||
    !model.enabled ||
    model.capabilityKind !== "chat" ||
    model.health.status === "error"
  ) return;

  const apiKeys = resolveEffectiveSourceApiKeys(hostDir, source);
  const keylessEndpoint = adapterType === "ollama" ||
    (adapterType === "custom_http" && model.health.status === "ready" && Boolean(source.baseUrl.trim()));
  if (apiKeys.length === 0 && !keylessEndpoint) return;

  return { source, model, apiKeys, adapterType };
}

export function resolveHostChatConnection(infrastructure: HostInfrastructureConfig, hostDir: string) {
  for (const binding of availableModels(infrastructure, "chat")) {
    const connection = resolveChatConnection(infrastructure, binding, hostDir);
    if (connection) return { binding, connection };
  }
}

export function resolveInstanceTurnModelBinding(
  instanceManifest: InstanceArchiveManifest,
  instanceProfiles: InstanceProfileAndCapabilitiesConfig,
  infrastructure: HostInfrastructureConfig,
  hostDir: string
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
    const key = slotKey === "consciousness" ? "reasoning" : slotKey;
    const override = instanceManifest.capability_slot_overrides?.[key];
    const preferred = models.find(model => model.modelInstanceId === inherited?.modelInstanceId);
    const canUse = capability === "chat"
      ? (binding: ModelSlotBinding) => Boolean(resolveChatConnection(infrastructure, binding, hostDir))
      : undefined;
    let fallback: ModelSlotBinding | undefined = preferred ?? models[0];
    if (canUse && override?.mode !== "Override") {
      fallback = preferred && canUse(preferred)
        ? preferred
        : models.find(model => model !== preferred && canUse(model));
    }
    const resolved = resolveCapabilitySlots({ [key]: fallback ?? {} }, override && { [key]: override })[key]!;
    const binding = models.find(model => model.modelInstanceId === resolved.modelInstanceId);
    if (binding && canUse && override?.mode === "Override" && !canUse(binding)) return;
    return binding && { ...binding, ...(resolved.voiceId ? { voiceId: resolved.voiceId } : {}) };
  };

  return {
    consciousness: resolveSlot("consciousness", "chat", profile?.primaryChat),
    vision: resolveSlot("vision", "vision", profile?.computeRegionOverrides.W4_multimodal),
    speech: resolveSlot("speech", "tts", instanceProfiles.capabilities.multimodal.ttsBinding),
    embedding: resolveSlot("embedding", "embedding", instanceProfiles.capabilities.knowledge.embeddingBinding),
    transcription: resolveSlot("transcription", "stt", instanceProfiles.capabilities.multimodal.sttBinding)
  };
}
