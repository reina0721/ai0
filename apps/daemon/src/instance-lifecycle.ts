import { inferModelCapabilities, PROVIDER_VENDOR_TEMPLATES } from "@ai0/model-providers/metadata";
import type { DaemonAdminHandler, DaemonAdminHandlers } from "./admin-handler-context.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { CapabilitySlotOverridesSchema, ModelInstanceSchema, ProviderSourceSchema } from "@ai0/protocol";
import {
  addSourceApiKey,
  deleteHostBlueprint,
  deleteHostCharacterCard,
  exportInstanceToBlueprint,
  exportInstanceToCharacterCardV3,
  getHostBlueprint,
  getHostCharacterCard,
  InstanceDirectoryLayout,
  instantiateAgentFromBlueprint,
  isPlaceholderSecret,
  listHostBlueprints,
  listHostCharacterCards,
  makeDefaultModelInstanceId,
  parseAgentBlueprint,
  parseCharacterCardV3,
  readConsoleStudioConfig,
  readHostInfrastructureConfig,
  readHostOwnerClaim,
  readInstanceArchiveConfig,
  readInstanceProfileConfig,
  resolveEffectiveSourceApiKeys,
  RolePresetIdSchema,
  sanitizeAgentBlueprint,
  sanitizeCharacterCardV3,
  saveHostBlueprint,
  saveHostCharacterCard,
  upsertModelInstance,
  upsertProviderSource,
  writeHostOwnerClaim,
  writeInstanceProfileConfig
} from "@ai0/storage";
import type { Ai0DaemonRuntime } from "./index.js";
import { updateStudioConfig } from "./studio-config.js";

type Body = Record<string, unknown>;
function isObject(value: unknown): value is Body {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

class LifecycleRequestError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

export function lifecycleErrorResponse(error: unknown) {
  if (error instanceof LifecycleRequestError) return { status: error.status, body: { error: error.message } };
  if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
    return { status: 409 as const, body: { error: "INSTANCE_ALREADY_EXISTS" } };
  }
  if (error instanceof Error && error.message === "SNAPSHOT_ROLLBACK_IN_PROGRESS") {
    return { status: 409 as const, body: { error: error.message } };
  }
  if (error instanceof SyntaxError || error instanceof TypeError || (error instanceof Error && error.name === "ZodError")) {
    return { status: 400 as const, body: { error: "INVALID_LIFECYCLE_INPUT", message: error.message } };
  }
  throw error;
}

function claimHost(runtime: Ai0DaemonRuntime, mode?: unknown) {
  const previous = readHostOwnerClaim(runtime.hostDir);
  const deploymentMode = mode ?? previous.deploymentMode;
  if (deploymentMode !== "local_sovereign" && deploymentMode !== "public_hosted_strict") {
    throw new LifecycleRequestError(400, "INVALID_DEPLOYMENT_MODE");
  }
  const { claimed, claimedAt } = writeHostOwnerClaim(runtime.hostDir, {
    claimed: true,
    claimedAt: previous.claimedAt ?? new Date().toISOString(),
    deploymentMode,
    ownerTokenHash: createHash("sha256").update(runtime.ownerMasterToken).digest("hex")
  });
  return { claimed, claimedAt, deploymentMode };
}

function instantiateInstance(runtime: Ai0DaemonRuntime, body: Body) {
  if (runtime.mutableState.rollbackInProgress) throw new LifecycleRequestError(409, "SNAPSHOT_ROLLBACK_IN_PROGRESS");
  const blueprintId = trimmed(body.blueprintId);
  const cardId = trimmed(body.cardId);
  if (!blueprintId && !cardId) throw new LifecycleRequestError(400, "BLUEPRINT_OR_CARD_ID_REQUIRED");

  if (blueprintId) {
    const blueprint = getHostBlueprint(runtime.hostDir, blueprintId);
    if (!blueprint) throw new LifecycleRequestError(404, "BLUEPRINT_NOT_FOUND");
    const layout = instantiateAgentFromBlueprint({
      instancesDirPath: runtime.instancesRoot,
      hostDirPath: runtime.hostDir,
      blueprintId,
      blueprint,
      slug: trimmed(body.slug) || undefined,
      capabilitySlotOverrides: CapabilitySlotOverridesSchema.optional().parse(body.capabilitySlotOverrides),
      onboardingCompleted: true
    });
    runtime.activateInstanceDirectory(layout.rootPath);
    return activeInstance(runtime);
  }

  const card = getHostCharacterCard(runtime.hostDir, cardId);
  if (!card) throw new LifecycleRequestError(404, "CARD_NOT_FOUND");
  const layout = instantiateAgentFromBlueprint({
    instancesDirPath: runtime.instancesRoot,
    hostDirPath: runtime.hostDir,
    blueprintId: cardId,
    card,
    slug: trimmed(body.slug) || undefined,
    capabilitySlotOverrides: CapabilitySlotOverridesSchema.optional().parse(body.capabilitySlotOverrides),
    onboardingCompleted: true
  });
  runtime.activateInstanceDirectory(layout.rootPath);
  return activeInstance(runtime);
}

function activeInstance(runtime: Ai0DaemonRuntime) {
  return {
    ok: true,
    instanceId: readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id,
    instanceDir: runtime.instanceDir,
    readiness: runtime.computeReadiness()
  };
}

function findInstance(runtime: Ai0DaemonRuntime, id: unknown): string {
  if (runtime.hasActiveInstance && id === readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id) {
    return runtime.instanceDir;
  }
  const instances = runtime.listAgentInstances();
  const archive =
    instances.find((inst) => inst.id === id) ??
    instances.find((inst) => readInstanceArchiveConfig(inst.path).manifest.instance_id === id);
  if (!archive) throw new LifecycleRequestError(404, "INSTANCE_NOT_FOUND");
  return archive.path;
}

export function createLifecycleAdminHandlers(): DaemonAdminHandlers {
  const handle =
    (
      operation: (
        runtime: Ai0DaemonRuntime,
        body: Body,
        method: string,
        params: Record<string, string>
      ) => unknown
    ): DaemonAdminHandler =>
    (runtime, request, context) => {
      if (request.method !== "GET" && context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      try {
        return operation(runtime, isObject(request.body) ? request.body : {}, request.method, context.params);
      } catch (error) {
        return lifecycleErrorResponse(error);
      }
    };

  return {
    "system.readiness": (runtime) => runtime.computeReadiness(),
    "host.claim": handle((runtime, body) => ({
      ok: true,
      claim: claimHost(runtime, body.deploymentMode),
      readiness: runtime.computeReadiness()
    })),
    "blueprints.collection": handle((runtime, body, method) => {
      if (method === "GET") return { blueprints: listHostBlueprints(runtime.hostDir) };
      const input =
        isObject(body.blueprint) || typeof body.blueprint === "string"
          ? body.blueprint
          : typeof body.rawText === "string"
            ? body.rawText
            : undefined;
      if (!input) throw new LifecycleRequestError(400, "BLUEPRINT_REQUIRED");
      return {
        status: 201,
        body: { ok: true, ...saveHostBlueprint(runtime.hostDir, input, trimmed(body.blueprintId) || undefined) }
      };
    }),
    "blueprints.item": handle((runtime, _body, method, { blueprintId }) => {
      if (method === "DELETE") {
        if (!deleteHostBlueprint(runtime.hostDir, blueprintId!)) throw new LifecycleRequestError(404, "BLUEPRINT_NOT_FOUND");
        return { ok: true, blueprintId };
      }
      const blueprint = getHostBlueprint(runtime.hostDir, blueprintId!);
      if (!blueprint) throw new LifecycleRequestError(404, "BLUEPRINT_NOT_FOUND");
      return { blueprintId, blueprint };
    }),
    "cards.collection": handle((runtime, body, method) => {
      if (method === "GET") return { cards: listHostCharacterCards(runtime.hostDir) };
      const input =
        isObject(body.card) || typeof body.card === "string"
          ? body.card
          : typeof body.rawText === "string"
            ? body.rawText
            : typeof body.base64Png === "string"
              ? Buffer.from(body.base64Png, "base64")
              : undefined;
      if (!input) throw new LifecycleRequestError(400, "CARD_REQUIRED");
      return {
        status: 201,
        body: { ok: true, ...saveHostCharacterCard(runtime.hostDir, input, trimmed(body.cardId) || undefined) }
      };
    }),
    "cards.item": handle((runtime, _body, method, { cardId }) => {
      if (method === "DELETE") {
        if (!deleteHostCharacterCard(runtime.hostDir, cardId!)) throw new LifecycleRequestError(404, "CARD_NOT_FOUND");
        return { ok: true, cardId };
      }
      const card = getHostCharacterCard(runtime.hostDir, cardId!);
      if (!card) throw new LifecycleRequestError(404, "CARD_NOT_FOUND");
      return { cardId, card };
    }),
    "instances.collection": handle((runtime) => ({ instances: runtime.listAgentInstances() })),
    "instances.instantiate": handle((runtime, body) => ({ status: 201, body: instantiateInstance(runtime, body) })),
    "instances.select": handle((runtime, body) => {
      runtime.activateInstanceDirectory(findInstance(runtime, body.id ?? body.instanceId));
      return activeInstance(runtime);
    }),
    "instances.exportBlueprint": handle((runtime, _body, _method, { instanceId }) => {
      const path = findInstance(runtime, instanceId);
      if (existsSync(new InstanceDirectoryLayout(path).blueprintPath)) {
        return { blueprint: exportInstanceToBlueprint(path) };
      }
      const { identity } = readInstanceArchiveConfig(path);
      return {
        blueprint: sanitizeAgentBlueprint(
          parseAgentBlueprint({
            schema: "ai0.agent_blueprint.v1",
            name: identity.display_name,
            description: identity.core_values.join("\n"),
            core_system_prompt: identity.core_values.join("\n")
          })
        ).blueprint
      };
    }),
    "instances.exportCard": handle((runtime, _body, _method, { instanceId }) => {
      const path = findInstance(runtime, instanceId);
      if (existsSync(new InstanceDirectoryLayout(path).characterCardPath)) {
        return { card: exportInstanceToCharacterCardV3(path) };
      }
      const { identity } = readInstanceArchiveConfig(path);
      return {
        card: sanitizeCharacterCardV3(
          parseCharacterCardV3({
            spec: "chara_card_v3",
            spec_version: "3.0",
            data: { name: identity.display_name, description: identity.core_values.join("\n") }
          })
        ).card
      };
    })
  };
}

function configureOnboardingModel(hostDir: string, body: Body, apiKey: string) {
  if (isPlaceholderSecret(apiKey)) throw new LifecycleRequestError(400, "INVALID_PROVIDER_KEY");
  const infrastructure = readHostInfrastructureConfig(hostDir);
  const providerId = trimmed(body.providerId);
  const previous = infrastructure.providerSources.find((item) => item.id === providerId);
  const template = PROVIDER_VENDOR_TEMPLATES.find((item) => item.id === providerId && item.capabilityKind === "chat");
  if (!previous && !template) throw new LifecycleRequestError(400, "CHAT_PROVIDER_REQUIRED");
  const source = ProviderSourceSchema.parse({
    ...(previous ?? {
      id: providerId,
      label: template!.label,
      vendor: template!.vendor,
      supportedCapabilities: template!.supportedCapabilities,
      adapterType: template!.adapterType
    }),
    enabled: true,
    baseUrl: trimmed(body.baseUrl) || previous?.baseUrl || template?.defaultBaseUrl
  });
  const chatModels = infrastructure.modelInstances.filter(
    (model) => model.sourceId === source.id && model.capabilityKind === "chat"
  );
  const modelId = trimmed(body.modelId) || chatModels[0]?.modelId || template?.defaultModels[0];
  if (!modelId) throw new LifecycleRequestError(400, "CHAT_MODEL_REQUIRED");
  const existing = chatModels.find((model) => model.modelId === modelId);
  const model = ModelInstanceSchema.parse({
    ...(existing ?? {
      id: makeDefaultModelInstanceId(providerId, modelId),
      modelId,
      displayName: modelId,
      sourceId: providerId,
      capabilityKind: "chat",
      capabilities: inferModelCapabilities(modelId, "chat")
    }),
    enabled: true,
    health: { status: "ready", latencyMs: 0 }
  });
  upsertProviderSource(hostDir, source);
  if (!source.apiKeys.some((key) => key.enabled) || !resolveEffectiveSourceApiKeys(hostDir, source).includes(apiKey)) {
    addSourceApiKey(hostDir, source.id, apiKey);
  }
  upsertModelInstance(hostDir, model);
  return { modelInstanceId: model.id };
}

export function completeOnboarding(runtime: Ai0DaemonRuntime, body: Body) {
  if (runtime.mutableState.rollbackInProgress) throw new LifecycleRequestError(409, "SNAPSHOT_ROLLBACK_IN_PROGRESS");
  const shouldInstantiate = !runtime.hasActiveInstance || body.instantiateNew === true;
  const displayName = trimmed(body.displayName);
  const prompt = trimmed(body.coreSystemPrompt);
  const rawCard = isObject(body.card) || typeof body.card === "string" ? body.card : trimmed(body.rawCard);
  const card = shouldInstantiate
    ? rawCard
      ? parseCharacterCardV3(rawCard)
      : undefined
    : undefined;
  const blueprint =
    shouldInstantiate && !card
      ? parseAgentBlueprint({
          schema: "ai0.agent_blueprint.v1",
          name: displayName || "Agent",
          description: prompt,
          core_system_prompt: prompt
        })
      : undefined;
  const role = RolePresetIdSchema.optional().parse(body.primaryRole);
  claimHost(runtime, "local_sovereign");
  const apiKey = trimmed(body.apiKey);
  const binding = apiKey ? configureOnboardingModel(runtime.hostDir, body, apiKey) : undefined;
  if (card) {
    const { cardId } = saveHostCharacterCard(runtime.hostDir, card);
    try {
      instantiateInstance(runtime, { cardId });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") deleteHostCharacterCard(runtime.hostDir, cardId);
      throw error;
    }
  } else if (blueprint) {
    const { blueprintId } = saveHostBlueprint(runtime.hostDir, blueprint);
    try {
      instantiateInstance(runtime, { blueprintId });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") deleteHostBlueprint(runtime.hostDir, blueprintId);
      throw error;
    }
  }
  const current = readConsoleStudioConfig(runtime.instanceDir);
  const primaryRole = role ?? current.agentStudio.primaryRole;
  if (binding || role) {
    const profiles = readInstanceProfileConfig(runtime.instanceDir);
    writeInstanceProfileConfig(runtime.instanceDir, {
      ...profiles,
      profiles: profiles.profiles.map((profile) =>
        profile.id === profiles.defaultProfileId
          ? { ...profile, roleArchetype: primaryRole, ...(binding && { primaryChat: binding }) }
          : profile
      )
    });
  }
  const saved = updateStudioConfig(runtime, {
    onboardingCompleted: true,
    agentStudio: {
      primaryRole,
      displayName: card?.data.name || blueprint?.display_name || displayName || current.agentStudio.displayName,
      ...(!card && prompt ? { coreSystemPrompt: prompt } : {})
    }
  });
  return { ...activeInstance(runtime), config: saved };
}
