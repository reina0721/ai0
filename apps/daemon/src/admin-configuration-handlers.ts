import { buildRegionBindingsFromProfile, resolveSessionProfile, toComputeRouterConfig } from "@kernelbrand/cognition-core";
import {
  AgentConfigProfileSchema,
  AudienceScopeSchema,
  DaemonSystemSettingsSchema,
  KnowledgeCapabilityConfigSchema,
  MultimodalCapabilityConfigSchema,
  UmoRoutingRuleSchema,
  VenueTypeSchema,
  type AudienceScope,
  type VenueType
} from "@kernelbrand/protocol";
import {
  findUnknownModelBindingChanges,
  readHostInfrastructureConfig,
  readInstanceProfileConfig,
  writeHostInfrastructureConfig,
  writeInstanceProfileConfig,
  type ModelBindingDomains
} from "@kernelbrand/storage";
import { type DaemonAdminHandlers, bodyOf } from "./admin-handler-context.js";

const profilesSchema = AgentConfigProfileSchema.array().min(1);

function unknownModelBindingError(hostDir: string, before: ModelBindingDomains, after: ModelBindingDomains) {
  const issues = findUnknownModelBindingChanges(readHostInfrastructureConfig(hostDir), before, after);
  if (issues.length) {
    return {
      status: 400,
      body: { error: "UNKNOWN_MODEL_INSTANCE_BINDING", message: "请选择宿主中已登记的模型实例，或清除该绑定。", issues }
    };
  }
}

export function createConfigurationAdminHandlers(): DaemonAdminHandlers {
  return {
    "config.profiles": (runtime, request, context) => {
      const current = readInstanceProfileConfig(runtime.instanceDir);
      if (request.method === "GET") return current;
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const parsed = profilesSchema.safeParse(body.profiles === undefined ? current.profiles : body.profiles);
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_AGENT_PROFILES", issues: parsed.error.issues } };
      }
      const nextProfiles = parsed.data;
      if (body.profiles !== undefined) {
        const error = unknownModelBindingError(runtime.hostDir, { profiles: current.profiles }, { profiles: nextProfiles });
        if (error) return error;
      }
      const nextDefaultId =
        typeof body.defaultProfileId === "string" && nextProfiles.some((p) => p.id === body.defaultProfileId)
          ? body.defaultProfileId
          : nextProfiles[0]?.id ?? current.defaultProfileId;
      const saved = writeInstanceProfileConfig(runtime.instanceDir, {
        ...current,
        defaultProfileId: nextDefaultId,
        profiles: nextProfiles
      });
      const activeDefault = saved.profiles.find((p) => p.id === saved.defaultProfileId) ?? saved.profiles[0];
      if (activeDefault) {
        runtime.computeRouter.updateRegions(toComputeRouterConfig(buildRegionBindingsFromProfile(activeDefault)));
        runtime.mutableState.debounceWindowMs = activeDefault.conversationGate.debounceMs;
      }
      runtime.emitTelemetry(
        "[SYS]",
        { action: "profiles_saved", defaultProfileId: saved.defaultProfileId, count: saved.profiles.length },
        "live"
      );
      return saved;
    },
    "config.routingRules": (runtime, request, context) => {
      const current = readInstanceProfileConfig(runtime.instanceDir);
      if (request.method === "GET") {
        return { defaultProfileId: current.defaultProfileId, routingRules: current.routingRules };
      }
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const nextRules = Array.isArray(body.routingRules)
        ? body.routingRules.map((item) => UmoRoutingRuleSchema.parse(item))
        : current.routingRules;
      const saved = writeInstanceProfileConfig(runtime.instanceDir, { ...current, routingRules: nextRules });
      runtime.emitTelemetry("[SYS]", { action: "routing_rules_saved", count: saved.routingRules.length }, "live");
      return { defaultProfileId: saved.defaultProfileId, routingRules: saved.routingRules };
    },
    "config.routingRulesTest": (runtime, request) => {
      const body = bodyOf(request.body);
      const config = readInstanceProfileConfig(runtime.instanceDir);
      const channelId = String(body.channelId ?? "builtin.webchat").trim() || "builtin.webchat";
      const venueParsed = VenueTypeSchema.safeParse(body.venueType ?? "private_1on1");
      const venueType: VenueType = venueParsed.success ? venueParsed.data : "private_1on1";
      const sessionKey = String(body.sessionKey ?? "owner:local").trim() || "owner:local";
      const ceilingParsed = AudienceScopeSchema.safeParse(body.maxAudienceCeiling ?? "only_owner");
      const maxAudienceCeiling: AudienceScope = ceilingParsed.success ? ceilingParsed.data : "only_owner";
      const resolved = resolveSessionProfile({ channelId, venueType, sessionKey, maxAudienceCeiling, config });
      return { route: resolved.route, regionBindings: resolved.regionBindings };
    },
    "capabilities.knowledge": (runtime, request, context) => {
      const current = readInstanceProfileConfig(runtime.instanceDir);
      if (request.method === "GET") return current.capabilities.knowledge;
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const patch = bodyOf(request.body);
      const parsed = KnowledgeCapabilityConfigSchema.safeParse({
        ...current.capabilities.knowledge,
        ...patch,
        ...(patch.embeddingBinding === null ? { embeddingBinding: undefined } : {}),
        ...(patch.rerankBinding === null ? { rerankBinding: undefined } : {})
      });
      if (parsed.success && parsed.data.chunkOverlap >= parsed.data.chunkSize) {
        return { status: 400, body: { error: "分块重叠必须小于分块大小" } };
      }
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_KNOWLEDGE_CAPABILITY", issues: parsed.error.issues } };
      }
      const error = unknownModelBindingError(
        runtime.hostDir,
        { capabilities: { knowledge: current.capabilities.knowledge } },
        { capabilities: { knowledge: parsed.data } }
      );
      if (error) return error;
      const saved = writeInstanceProfileConfig(runtime.instanceDir, {
        ...current,
        capabilities: { ...current.capabilities, knowledge: parsed.data }
      });
      runtime.emitTelemetry("[SYS]", { action: "knowledge_capability_saved" }, "live");
      return saved.capabilities.knowledge;
    },
    "capabilities.multimodal": (runtime, request, context) => {
      const current = readInstanceProfileConfig(runtime.instanceDir);
      if (request.method === "GET") return current.capabilities.multimodal;
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const patch = bodyOf(request.body);
      const parsed = MultimodalCapabilityConfigSchema.safeParse({
        ...current.capabilities.multimodal,
        ...patch,
        ...(patch.ttsBinding === null ? { ttsBinding: undefined } : {}),
        ...(patch.sttBinding === null ? { sttBinding: undefined } : {})
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_MULTIMODAL_CAPABILITY", issues: parsed.error.issues } };
      }
      const error = unknownModelBindingError(
        runtime.hostDir,
        { capabilities: { multimodal: current.capabilities.multimodal } },
        { capabilities: { multimodal: parsed.data } }
      );
      if (error) return error;
      const saved = writeInstanceProfileConfig(runtime.instanceDir, {
        ...current,
        capabilities: { ...current.capabilities, multimodal: parsed.data }
      });
      runtime.emitTelemetry("[SYS]", { action: "multimodal_capability_saved" }, "live");
      return saved.capabilities.multimodal;
    },
    "system.dataDirectory": (runtime, request, context) => {
      if (context.target_instance !== "live") return { status: 403, body: { error: "LIVE_HOST_SETTINGS_ONLY" } };
      if (request.method === "GET") return runtime.dataDirectories.describe();
      const { path } = bodyOf(request.body);
      if (path !== null && typeof path !== "string") return { status: 400, body: { error: "INVALID_DATA_DIRECTORY", message: "请输入目录路径。" } };
      try {
        return runtime.dataDirectories.setPath(path);
      } catch (error) {
        return { status: 400, body: { error: "INVALID_DATA_DIRECTORY", message: error instanceof Error ? error.message : "无法保存数据目录。" } };
      }
    },
    "system.settings": (runtime, request, context) => {
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      if (request.method === "GET") return infra.systemSettings;
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const parsed = DaemonSystemSettingsSchema.safeParse({
        ...infra.systemSettings,
        ...bodyOf(request.body)
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_SYSTEM_SETTINGS", issues: parsed.error.issues } };
      }
      const saved = writeHostInfrastructureConfig(runtime.hostDir, {
        ...infra,
        systemSettings: parsed.data
      });
      runtime.emitTelemetry("[SYS]", { action: "system_settings_saved" }, "live");
      return saved.systemSettings;
    }
  };
}
