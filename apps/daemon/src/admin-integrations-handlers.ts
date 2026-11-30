import { getSupportedReasoningEfforts, inferModelCapabilities } from "@kernelbrand/model-providers/metadata";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";
import { randomUUID } from "node:crypto";
import { fetchUpstreamProviderModels, probeUpstreamModelInstance, type FetchProviderModelsResult, type ProbeModelInstanceResult } from "@kernelbrand/model-providers";
import {
  ModelInstanceSchema,
  PlatformChannelInstanceSchema,
  ProviderSourceSchema,
  type DiscoveredRemoteModel,
  type ModelInstance,
  type ProviderCapabilityKind,
  type ProviderCatalogSource,
  type ProviderSource
} from "@kernelbrand/protocol";
import {
  addSourceApiKey,
  deleteModelInstance,
  deletePlatformChannelInstance,
  deleteProviderSource,
  getModelCatalogEntry,
  makeDefaultModelInstanceId,
  readHostInfrastructureConfig,
  removeSourceApiKey,
  resolveEffectiveSourceApiKeys,
  sameProviderCatalogConnection,
  updateModelInstanceHealth,
  updateSourceApiKey,
  upsertModelInstance,
  upsertPlatformChannelInstance,
  upsertProviderSource,
  writeHostInfrastructureConfig
} from "@kernelbrand/storage";
import { type DaemonAdminHandlers, isRecord, bodyOf, strings } from "./admin-handler-context.js";
import { projectModelUsages, readModelUsage, sourceModelIds } from "./provider-model-usage.js";
import { KERNELBRAND_EMBEDDING_PROBE_TEXT, KERNELBRAND_OPENCODE_USER_AGENT, builtinGuardModel, hostProviderTemplates } from "./host-provider-presets.js";
import { channelDirectory, channelEndpoints, isBuiltinChannelRecord, isExternalClient } from "./channel-directory.js";

function modelDeletionConflict(runtime: KernelBrandDaemonRuntime, modelIds: readonly string[], error: string) {
  const { references, failures } = readModelUsage(runtime);
  if (failures.length) {
    return { status: 409, body: { error: "MODEL_REFERENCES_UNAVAILABLE", archives: failures } };
  }
  const usages = references(modelIds);
  if (usages.length) {
    return { status: 409, body: { error, message: "该模型正在被实例使用，请先解绑。", usages } };
  }
}

function unsupportedReasoningEffort(source: ProviderSource | undefined, model: ModelInstance, stored?: ModelInstance) {
  if (!model.reasoningEffort) return undefined;
  const allowed =
    source && source.adapterType !== "builtin_local" && model.capabilityKind === "chat"
      ? getSupportedReasoningEfforts(
          source.adapterType,
          model.modelId,
          getModelCatalogEntry(source, model.modelId, stored),
          source.baseUrl
        )
      : [];
  return allowed.includes(model.reasoningEffort)
    ? undefined
    : {
        status: 400,
        body: { error: "UNSUPPORTED_REASONING_EFFORT", message: "当前模型不支持所选推理强度。", allowed }
      };
}

function unavailableCatalogLimit(source: ProviderSource | undefined, model: ModelInstance, stored?: ModelInstance) {
  const catalog = source ? getModelCatalogEntry(source, model.modelId, stored) : undefined;
  if (
    (model.useCatalogContextWindow && !stored?.useCatalogContextWindow && catalog?.contextWindow === undefined) ||
    (model.useCatalogMaxOutputTokens && !stored?.useCatalogMaxOutputTokens && catalog?.maxOutputTokens === undefined)
  ) {
    return {
      status: 400,
      body: { error: "MODEL_CATALOG_LIMIT_UNAVAILABLE", message: "模型目录未提供所选上限，请刷新目录或改用本地设置。" }
    };
  }
  return undefined;
}

function localTemplateCatalog(source: ProviderSource, httpStatus: number | undefined) {
  if ((source.lastFetchedAt && source.catalogSource !== "built_in") ||
      (httpStatus !== undefined && httpStatus !== 404 && httpStatus !== 405)) return;
  const baseUrl = source.baseUrl.trim().replace(/\/+$/u, "");
  const preset = hostProviderTemplates.find(
    (template) =>
      !template.requiresApiKey &&
      template.adapterType === source.adapterType &&
      template.vendor === source.vendor &&
      template.defaultBaseUrl === baseUrl &&
      source.supportedCapabilities.includes(template.capabilityKind)
  );
  if (!preset?.defaultModels.length) return;
  return {
    models: preset.defaultModels.map((modelId) => ({
      modelId,
      inferredCapability: preset.capabilityKind,
      capabilities: hostModelCapabilities(modelId, preset.capabilityKind)
    })),
    detail: "已加载本地预设目录，可添加模型后测试连接。"
  };
}

function upstreamCapability(kind: ProviderCapabilityKind) {
  return kind === "guard_lora" ? "moderation" : kind;
}

function hostModelCapabilities(modelId: string, kind: ProviderCapabilityKind) {
  return inferModelCapabilities(modelId, upstreamCapability(kind));
}

type HostCatalog = Omit<FetchProviderModelsResult, "models" | "catalogSource"> & {
  models: DiscoveredRemoteModel[];
  catalogSource?: ProviderCatalogSource;
};

async function discoverSourceCatalog(
  source: ProviderSource, apiKeys: readonly string[], signal?: AbortSignal
): Promise<HostCatalog> {
  signal?.throwIfAborted();
  if (source.adapterType === "builtin_local") {
    return {
      ok: true, models: [builtinGuardModel], catalogSource: "built_in", latencyMs: 0, detail: "本地内建守卫模型已就绪"
    };
  }
  const catalog = await fetchUpstreamProviderModels({
    adapterType: source.adapterType,
    baseUrl: source.baseUrl,
    apiKeys,
    customHeaders: source.customHeaders,
    timeoutMs: Math.min(source.timeoutMs, 20000),
    fallbackCapability: upstreamCapability(source.supportedCapabilities[0] ?? "chat"),
    userAgent: KERNELBRAND_OPENCODE_USER_AGENT,
    signal
  });
  const fallback = !catalog.ok && source.adapterType === "custom_http" && localTemplateCatalog(source, catalog.httpStatus);
  if (fallback) return { ...catalog, ...fallback, ok: true, catalogSource: "built_in" };
  const models = catalog.models.flatMap(({ inferredCapability, supportedReasoningEfforts, ...model }) =>
    inferredCapability === "image" ? [] : [{
      ...model,
      inferredCapability: inferredCapability === "moderation" ? "guard_lora" as const : inferredCapability,
      supportedReasoningEfforts: supportedReasoningEfforts?.slice()
    }]
  );
  return { ...catalog, models };
}

export function createIntegrationsAdminHandlers(): DaemonAdminHandlers {
  return {
    "integrations.sources": (runtime, request, context) => {
      if (request.method === "GET") {
        const infra = readHostInfrastructureConfig(runtime.hostDir);
        return {
          sources: infra.providerSources,
          models: infra.modelInstances,
          templates: hostProviderTemplates,
          ...projectModelUsages(runtime, infra)
        };
      }
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const sourceId =
        typeof body.id === "string" && body.id.trim() ? body.id.trim() : `src_${Date.now().toString(36)}`;
      const parsed = ProviderSourceSchema.safeParse({
        ...body,
        id: sourceId,
        apiKeys: [],
        discoveredModels: [],
        catalogSource: undefined,
        lastFetchedAt: undefined
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_PROVIDER_SOURCE", issues: parsed.error.issues } };
      }
      let saved = upsertProviderSource(runtime.hostDir, parsed.data);
      const initialKey =
        typeof body.initialApiKey === "string"
          ? body.initialApiKey.trim()
          : typeof body.apiKey === "string"
            ? body.apiKey.trim()
            : "";
      if (initialKey) {
        try {
          saved = addSourceApiKey(runtime.hostDir, sourceId, initialKey, "主密钥").config;
        } catch {
          // Allow source creation even if initial key was placeholder
        }
      }
      const initialModels = strings(body.initialModels);
      const defaultCap = parsed.data.supportedCapabilities[0] ?? "chat";
      for (const rawModelId of initialModels) {
        const modelId = rawModelId.trim();
        if (!modelId) continue;
        saved = upsertModelInstance(runtime.hostDir, {
          id: makeDefaultModelInstanceId(sourceId, modelId),
          sourceId,
          displayName: modelId,
          modelId,
          capabilityKind: defaultCap,
          enabled: true,
          capabilities: hostModelCapabilities(modelId, defaultCap),
          defaultTemperature: defaultCap === "chat" ? 0.75 : 0,
          defaultMaxTokens: defaultCap === "chat" ? 4096 : 512,
          customParams: {},
          health: { status: "untested", latencyMs: 0 }
        });
      }
      runtime.emitTelemetry("[SYS]", { action: "provider_source_created", sourceId }, "live");
      return {
        status: 201,
        body: {
          source: saved.providerSources.find((s) => s.id === sourceId),
          sources: saved.providerSources,
          models: saved.modelInstances
        }
      };
    },
    "integrations.sourceItem": (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const sourceId = context.params.sourceId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const existing = infra.providerSources.find((s) => s.id === sourceId);
      if (!existing) return { status: 404, body: { error: "PROVIDER_SOURCE_NOT_FOUND" } };

      if (request.method === "DELETE") {
        const conflict = request.query?.force !== "true" &&
          modelDeletionConflict(runtime, sourceModelIds(infra, sourceId), "PROVIDER_IN_USE");
        if (conflict) return conflict;
        const saved = deleteProviderSource(runtime.hostDir, sourceId);
        runtime.emitTelemetry("[SYS]", { action: "provider_source_deleted", sourceId }, "live");
        return { deleted: sourceId, sources: saved.providerSources, models: saved.modelInstances };
      }

      const body = bodyOf(request.body);
      const parsed = ProviderSourceSchema.safeParse({
        ...existing,
        ...body,
        id: sourceId,
        apiKeys: existing.apiKeys,
        discoveredModels: existing.discoveredModels,
        catalogSource: existing.catalogSource,
        lastFetchedAt: existing.lastFetchedAt
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_PROVIDER_SOURCE_PATCH", issues: parsed.error.issues } };
      }
      const source = parsed.data;
      if (!sameProviderCatalogConnection(existing, source)) {
        source.discoveredModels = [];
        source.catalogSource = undefined;
        source.lastFetchedAt = undefined;
      }
      const saved = upsertProviderSource(runtime.hostDir, source);
      runtime.emitTelemetry("[SYS]", { action: "provider_source_updated", sourceId }, "live");
      return {
        source: saved.providerSources.find((s) => s.id === sourceId),
        sources: saved.providerSources,
        models: saved.modelInstances
      };
    },
    "integrations.sourceKeys": (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const sourceId = context.params.sourceId ?? "";
      const body = bodyOf(request.body);
      const rawKey = String(body.apiKey ?? body.key ?? "").trim();
      const label = typeof body.label === "string" ? body.label : "";
      try {
        const { config, keyEntry } = addSourceApiKey(runtime.hostDir, sourceId, rawKey, label);
        runtime.emitTelemetry("[SYS]", { action: "provider_key_added", sourceId, kind: keyEntry.kind }, "live");
        return { status: 201, body: { keyEntry, source: config.providerSources.find((s) => s.id === sourceId) } };
      } catch (err) {
        return {
          status: 400,
          body: { error: "INVALID_API_KEY", message: err instanceof Error ? err.message : String(err) }
        };
      }
    },
    "integrations.sourceKeyItem": (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const sourceId = context.params.sourceId ?? "";
      const keyId = context.params.keyId ?? "";
      try {
        if (request.method === "DELETE") {
          const saved = removeSourceApiKey(runtime.hostDir, sourceId, keyId);
          runtime.emitTelemetry("[SYS]", { action: "provider_key_deleted", sourceId, keyId }, "live");
          return { deleted: keyId, source: saved.providerSources.find((s) => s.id === sourceId) };
        }
        const body = bodyOf(request.body);
        const saved = updateSourceApiKey(runtime.hostDir, sourceId, keyId, {
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(typeof body.label === "string" ? { label: body.label } : {})
        });
        return { source: saved.providerSources.find((s) => s.id === sourceId) };
      } catch (err) {
        return {
          status: 404,
          body: { error: "PROVIDER_KEY_ERROR", message: err instanceof Error ? err.message : String(err) }
        };
      }
    },
    "integrations.sourceFetchModels": async (runtime, request, context) => {
      const sourceId = context.params.sourceId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const source = infra.providerSources.find((s) => s.id === sourceId);
      if (!source) return { status: 404, body: { error: "PROVIDER_SOURCE_NOT_FOUND" } };
      const effectiveKeys = resolveEffectiveSourceApiKeys(runtime.hostDir, source);
      let result = await discoverSourceCatalog(source, effectiveKeys, request.signal);
      request.signal?.throwIfAborted();
      let lastFetchedAt: string | undefined;
      if (result.ok && context.target_instance === "live") {
        const current = readHostInfrastructureConfig(runtime.hostDir).providerSources.find(
          (entry) => entry.id === sourceId
        );
        if (!current || !sameProviderCatalogConnection(current, source)) {
          result = {
            ...result,
            ok: false,
            models: [],
            catalogSource: undefined,
            detail: "拉取期间服务来源已变更，请重新拉取模型目录。"
          };
        } else {
          lastFetchedAt = new Date().toISOString();
          upsertProviderSource(runtime.hostDir, {
            ...current,
            discoveredModels: result.models,
            catalogSource: result.catalogSource,
            lastFetchedAt
          });
        }
      }
      runtime.emitTelemetry(
        "[SYS]",
        { action: "provider_models_fetched", sourceId, ok: result.ok, count: result.models.length },
        context.target_instance
      );
      return { ...result, lastFetchedAt };
    },
    "integrations.sourceImportModels": (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const sourceId = context.params.sourceId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const source = infra.providerSources.find((entry) => entry.id === sourceId);
      if (!source) return { status: 404, body: { error: "PROVIDER_SOURCE_NOT_FOUND" } };

      const requested = bodyOf(request.body).modelIds;
      const ids = strings(requested);
      if (!Array.isArray(requested) || !ids.length || ids.length !== requested.length || ids.some((id) => !id.trim())) {
        return { status: 400, body: { error: "INVALID_MODEL_SELECTION", message: "请从目录选择至少一个模型。" } };
      }
      const selectedIds = [...new Set(ids)];
      const catalog = new Map(source.discoveredModels.map((entry) => [entry.modelId, entry]));
      const missingIds = selectedIds.filter((id) => !catalog.has(id));
      if (missingIds.length) {
        return {
          status: 400,
          body: {
            error: "MODEL_NOT_IN_CATALOG",
            message: "部分模型已不在此来源的目录中，请刷新后重新选择。",
            modelIds: missingIds
          }
        };
      }

      const existing = new Map(
        infra.modelInstances.filter((model) => model.sourceId === sourceId).map((model) => [model.modelId, model])
      );
      const usedIds = new Set(infra.modelInstances.map((model) => model.id));
      const added: ModelInstance[] = [];
      const models = selectedIds.map((modelId) => {
        const configured = existing.get(modelId);
        if (configured) return configured;
        const entry = catalog.get(modelId)!;
        const capabilityKind = entry.inferredCapability;
        const defaultId = makeDefaultModelInstanceId(sourceId, modelId);
        const id = usedIds.has(defaultId) ? `${defaultId}_${randomUUID()}` : defaultId;
        const model = ModelInstanceSchema.parse({
          id,
          sourceId,
          modelId,
          displayName: modelId,
          capabilityKind,
          capabilities: entry.capabilities ?? hostModelCapabilities(modelId, capabilityKind),
          chatProtocol: entry.chatProtocol,
          supportsTemperature: entry.supportsTemperature,
          catalogContextWindow: entry.contextWindow,
          catalogContextWindowIsInputLimit: entry.contextWindowIsInputLimit,
          catalogMaxOutputTokens: entry.maxOutputTokens,
          useCatalogContextWindow:
            capabilityKind === "chat" && entry.contextWindow !== undefined ? true : undefined,
          useCatalogMaxOutputTokens:
            capabilityKind === "chat" && entry.maxOutputTokens !== undefined ? true : undefined,
          supportedReasoningEfforts: entry.supportedReasoningEfforts,
          defaultTemperature: capabilityKind === "chat" ? 0.75 : 0,
          defaultMaxTokens: capabilityKind === "chat" ? 4096 : 512
        });
        usedIds.add(id);
        added.push(model);
        return model;
      });
      if (added.length) {
        writeHostInfrastructureConfig(runtime.hostDir, { ...infra, modelInstances: [...infra.modelInstances, ...added] });
        runtime.emitTelemetry("[SYS]", { action: "provider_models_imported", sourceId, count: added.length }, "live");
      }
      return { models };
    },
    "integrations.models": (runtime, request, context) => {
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      if (request.method === "GET") {
        return { models: infra.modelInstances, sources: infra.providerSources };
      }
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const sourceId = String(body.sourceId ?? "").trim();
      const modelId = String(body.modelId ?? "").trim();
      const source = infra.providerSources.find((s) => s.id === sourceId);
      if (!source) return { status: 404, body: { error: "PROVIDER_SOURCE_NOT_FOUND" } };
      if (!modelId) return { status: 400, body: { error: "INVALID_MODEL_ID", message: "模型 ID 不能为空" } };
      const capKind = (typeof body.capabilityKind === "string"
        ? body.capabilityKind
        : source.supportedCapabilities[0] ?? "chat") as
        | "chat"
        | "embedding"
        | "rerank"
        | "tts"
        | "stt"
        | "guard_lora";
      const instanceId =
        typeof body.id === "string" && body.id.trim()
          ? body.id.trim()
          : makeDefaultModelInstanceId(sourceId, modelId);
      const parsed = ModelInstanceSchema.safeParse({
        ...body,
        id: instanceId,
        sourceId,
        modelId,
        displayName: typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : modelId,
        capabilityKind: capKind,
        capabilities: isRecord(body.capabilities) ? body.capabilities : hostModelCapabilities(modelId, capKind)
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_MODEL_INSTANCE", issues: parsed.error.issues } };
      }
      const unsupported =
        unsupportedReasoningEffort(source, parsed.data) ?? unavailableCatalogLimit(source, parsed.data);
      if (unsupported) return unsupported;
      const saved = upsertModelInstance(runtime.hostDir, parsed.data);
      runtime.emitTelemetry("[SYS]", { action: "model_instance_created", instanceId, sourceId, modelId }, "live");
      return {
        status: 201,
        body: {
          model: saved.modelInstances.find((m) => m.id === instanceId),
          models: saved.modelInstances,
          sources: saved.providerSources
        }
      };
    },
    "integrations.modelItem": (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const instanceId = context.params.instanceId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const existing = infra.modelInstances.find((m) => m.id === instanceId);
      if (!existing) return { status: 404, body: { error: "MODEL_INSTANCE_NOT_FOUND" } };

      if (request.method === "DELETE") {
        const conflict = request.query?.force !== "true" && modelDeletionConflict(runtime, [existing.id], "MODEL_IN_USE");
        if (conflict) return conflict;
        const saved = deleteModelInstance(runtime.hostDir, instanceId);
        runtime.emitTelemetry("[SYS]", { action: "model_instance_deleted", instanceId }, "live");
        return { deleted: instanceId, models: saved.modelInstances };
      }

      const body = bodyOf(request.body);
      const parsed = ModelInstanceSchema.safeParse({
        ...existing,
        ...body,
        id: instanceId,
        sourceId: existing.sourceId,
        contextWindowOverride:
          body.contextWindowOverride === null
            ? undefined
            : body.contextWindowOverride ?? existing.contextWindowOverride,
        reasoningEffort:
          body.reasoningEffort === null ? undefined : body.reasoningEffort ?? existing.reasoningEffort,
        catalogContextWindow: existing.catalogContextWindow,
        catalogContextWindowIsInputLimit: existing.catalogContextWindowIsInputLimit,
        catalogMaxOutputTokens: existing.catalogMaxOutputTokens,
        supportedReasoningEfforts: existing.supportedReasoningEfforts
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_MODEL_PATCH", issues: parsed.error.issues } };
      }
      const model = parsed.data;
      const source = infra.providerSources.find((entry) => entry.id === model.sourceId);
      if (
        body.reasoningEffort !== undefined ||
        model.modelId !== existing.modelId ||
        model.capabilityKind !== existing.capabilityKind
      ) {
        const unsupported = unsupportedReasoningEffort(source, model, existing);
        if (unsupported) return unsupported;
      }
      const unavailable = unavailableCatalogLimit(source, model, existing);
      if (unavailable) return unavailable;
      const saved = upsertModelInstance(runtime.hostDir, model);
      runtime.emitTelemetry("[SYS]", { action: "model_instance_updated", instanceId }, "live");
      return { model: saved.modelInstances.find((m) => m.id === instanceId), models: saved.modelInstances };
    },
    "integrations.modelTest": async (runtime, request, context) => {
      const instanceId = context.params.instanceId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const model = infra.modelInstances.find((m) => m.id === instanceId);
      if (!model) return { status: 404, body: { error: "MODEL_INSTANCE_NOT_FOUND" } };
      const source = infra.providerSources.find((s) => s.id === model.sourceId);
      if (!source) return { status: 404, body: { error: "PROVIDER_SOURCE_NOT_FOUND" } };

      const apiKeys = resolveEffectiveSourceApiKeys(runtime.hostDir, source);
      const discoveredModel = getModelCatalogEntry(source, model.modelId, model);
      request.signal?.throwIfAborted();
      const probe: ProbeModelInstanceResult = source.adapterType === "builtin_local"
        ? model.modelId === builtinGuardModel.modelId && model.capabilityKind === builtinGuardModel.inferredCapability
          ? { ok: true, status: "ready", latencyMs: 0, detail: "本地安全守卫已内建就绪" }
          : { ok: false, status: "configured", latencyMs: 0, detail: "本地模型未配置探测协议" }
        : await probeUpstreamModelInstance({
        adapterType: source.adapterType,
        baseUrl: source.baseUrl,
        modelId: model.modelId,
        capabilityKind: upstreamCapability(model.capabilityKind),
        discoveredModel,
        reasoningEffort: model.reasoningEffort,
        maxTokens:
          (model.useCatalogMaxOutputTokens ? discoveredModel?.maxOutputTokens : undefined) ?? model.defaultMaxTokens,
        apiKeys,
        customHeaders: source.customHeaders,
        timeoutMs: Math.min(source.timeoutMs, 20000),
        signal: request.signal,
        userAgent: KERNELBRAND_OPENCODE_USER_AGENT,
        embeddingProbeText: KERNELBRAND_EMBEDDING_PROBE_TEXT
      });
      request.signal?.throwIfAborted();

      const nextHealth = {
        status: probe.status,
        latencyMs: probe.latencyMs,
        ...(probe.httpStatus !== undefined ? { httpStatus: probe.httpStatus } : {}),
        lastCheckedAt: new Date().toISOString(),
        detail: probe.detail,
        ...(probe.lastResponseSnippet ? { lastResponseSnippet: probe.lastResponseSnippet } : {})
      };
      if (context.target_instance === "live") {
        updateModelInstanceHealth(runtime.hostDir, instanceId, nextHealth);
      }
      runtime.emitTelemetry(
        "[SYS]",
        { action: "model_instance_tested", instanceId, ok: probe.ok, latencyMs: probe.latencyMs },
        context.target_instance
      );
      return { instanceId, ...probe, health: nextHealth };
    },
    "integrations.platforms": (runtime, request, context) => {
      if (request.method === "GET") {
        const infra = readHostInfrastructureConfig(runtime.hostDir);
        return {
          ...channelDirectory(runtime, context.target_instance),
          platforms: infra.platforms,
          external_client: channelEndpoints(runtime)
        };
      }
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const parsed = PlatformChannelInstanceSchema.safeParse({
        ...body,
        id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : `client.${randomUUID()}`
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_PLATFORM", issues: parsed.error.issues } };
      }
      const platform = parsed.data;
      if (!isExternalClient(platform)) return { status: 400, body: { error: "UNSUPPORTED_PLATFORM_ADAPTER" } };
      if (!/^[a-z0-9][a-z0-9._-]{1,95}$/iu.test(platform.id) || /^builtin\./iu.test(platform.id)) {
        return { status: 400, body: { error: "INVALID_CHANNEL_ID" } };
      }
      if (readHostInfrastructureConfig(runtime.hostDir).platforms.some(item => item.id === platform.id) ||
          channelDirectory(runtime, "live").registered_channels.some(item => item.channel_id === platform.id)) {
        return { status: 409, body: { error: "CHANNEL_ID_IN_USE" } };
      }
      const saved = upsertPlatformChannelInstance(runtime.hostDir, { ...platform, endpoint: "" });
      runtime.emitTelemetry("[SYS]", { action: "platform_upserted", platformId: parsed.data.id }, "live");
      return {
        status: 201,
        body: { platform: saved.platforms.find((p) => p.id === parsed.data.id), platforms: saved.platforms }
      };
    },
    "integrations.platformItem": (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const platformId = context.params.platformId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const existing = infra.platforms.find((p) => p.id === platformId);
      if (!existing) return { status: 404, body: { error: "PLATFORM_NOT_FOUND" } };

      if (request.method === "DELETE") {
        if (isBuiltinChannelRecord(existing)) {
          return {
            status: 409,
            body: { error: "BUILTIN_PLATFORM_PROTECTED", message: "内置官方通道无法删除，请在插件管理中停用。" }
          };
        }
        const saved = deletePlatformChannelInstance(runtime.hostDir, platformId);
        runtime.emitTelemetry("[SYS]", { action: "platform_deleted", platformId }, "live");
        return { deleted: platformId, platforms: saved.platforms };
      }

      const body = bodyOf(request.body);
      const parsed = PlatformChannelInstanceSchema.safeParse({ ...existing, ...body, id: platformId });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_PLATFORM_PATCH", issues: parsed.error.issues } };
      }
      if (!isExternalClient(existing) || !isExternalClient(parsed.data)) {
        return { status: 400, body: { error: "UNSUPPORTED_PLATFORM_ADAPTER" } };
      }
      const saved = upsertPlatformChannelInstance(runtime.hostDir, parsed.data);
      runtime.emitTelemetry("[SYS]", { action: "platform_updated", platformId }, "live");
      return { platform: saved.platforms.find((p) => p.id === platformId), platforms: saved.platforms };
    }
  };
}
