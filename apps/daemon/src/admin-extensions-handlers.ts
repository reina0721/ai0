import { AudienceScopeSchema, CarrierProjectionSchema, McpServerConfigSchema, type CapabilityRisk } from "@kernelbrand/protocol";
import { bundlePrivacyScrubbedCreatorAsset } from "./asset-bundler.js";
import {
  deleteMcpServerConfig,
  deleteUserAgentSkill,
  importMcpServersFromJson,
  importUserSkillMarkdown,
  listAgentSkills,
  readHostInfrastructureConfig,
  saveUserAgentSkill,
  setAgentSkillEnabled,
  upsertMcpServerConfig
} from "@kernelbrand/storage";
import { probeMcpServer, sameMcpConnection, withCurrentMcpDiscovery } from "./mcp-probe.js";
import { type DaemonAdminHandlers, isRecord, bodyOf, strings, finite, selected, targetMode } from "./admin-handler-context.js";

export function createExtensionsAdminHandlers(): DaemonAdminHandlers {
  return {
    "extensions.manage": (runtime, request, context) => {
      const body = bodyOf(request.body);
      const host = selected(runtime, context.target_instance).extensions;
      if (request.method !== "GET" && typeof body.extension_id === "string" && typeof body.enabled === "boolean") {
        if (context.target_instance === "live") {
          return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
        }
        if (!host.getPackage(body.extension_id)) return { status: 404, body: { error: "UNKNOWN_EXTENSION" } };
        host.setPackageEnabled(body.extension_id, body.enabled);
      }
      return { extensions: host.listPackages() };
    },
    "extensions.hotReload": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      const id = context.params.extensionId;
      const rev = await runtime.reloadExtension(
        id ?? "",
        targetMode(context.target_instance),
        bodyOf(body.config),
        finite(body.expected_rev, 0)
      );
      return { extension_id: id, rev };
    },
    "extensions.market": async (runtime, request) => {
      const registryUrl = typeof request.query?.registry_url === "string" ? request.query.registry_url : undefined;
      const catalog = await runtime.pluginLoader.listMarketCatalog(registryUrl);
      return { entries: catalog };
    },
    "extensions.install": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const source =
        body.source === "local_path" || body.source === "manifest_bundle" || body.source === "market"
          ? body.source
          : undefined;
      if (!source) {
        return {
          status: 400,
          body: { error: "INVALID_INSTALL_SOURCE", message: "请指定安装来源 (local_path / manifest_bundle / market)" }
        };
      }
      try {
        const installed = await runtime.installExternalExtension({
          source,
          ...(typeof body.localPath === "string" ? { localPath: body.localPath } : {}),
          ...(isRecord(body.manifest) ? { manifest: body.manifest } : {}),
          ...(typeof body.marketEntryId === "string" ? { marketEntryId: body.marketEntryId } : {}),
          ...(typeof body.registryUrl === "string" ? { registryUrl: body.registryUrl } : {})
        });
        return {
          status: 201,
          body: {
            installed: runtime.pluginLoader.getDescriptor(installed.manifest.extension_id),
            revision: runtime.pluginLoader.revision
          }
        };
      } catch (err) {
        return {
          status: 400,
          body: { error: "EXTENSION_INSTALL_FAILED", message: err instanceof Error ? err.message : String(err) }
        };
      }
    },
    "extensions.reloadAll": async (runtime, _request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const res = await runtime.reloadAllExtensions();
      runtime.emitTelemetry("[SYS]", { action: "extensions_reloaded_all", ...res }, "live");
      return res;
    },
    "extensions.reloadOne": async (runtime, _request, context) => {
      const id = context.params.extensionId ?? "";
      if (!runtime.pluginLoader.getPlugin(id)) {
        return { status: 404, body: { error: "EXTENSION_NOT_FOUND" } };
      }
      const mode = targetMode(context.target_instance);
      const res = await runtime.reloadSingleExtension(id, mode);
      runtime.emitTelemetry("[SYS]", { action: "extension_reloaded", extensionId: id, ...res }, context.target_instance);
      return { extension_id: id, ...res };
    },
    "extensions.config": async (runtime, request, context) => {
      const id = context.params.extensionId ?? "";
      const plugin = runtime.pluginLoader.getPlugin(id);
      if (!plugin) return { status: 404, body: { error: "EXTENSION_NOT_FOUND" } };
      const mode = targetMode(context.target_instance);
      const host = selected(runtime, context.target_instance).extensions;

      if (request.method === "GET") {
        const current = runtime.pluginLoader.getPluginConfig(host, id);
        return {
          extension_id: id,
          display_name: plugin.manifest.display_name,
          config_fields: plugin.manifest.console_contributions?.config_fields ?? [],
          config_schema: plugin.manifest.console_contributions?.config_schema,
          rev: current.rev,
          config: current.config
        };
      }

      const body = bodyOf(request.body);
      const nextConfig = isRecord(body.config) ? body.config : body;
      const expected = typeof body.expected_rev === "number" ? body.expected_rev : undefined;
      try {
        const rev = await runtime.reloadExtension(id, mode, nextConfig, expected);
        const updated = runtime.pluginLoader.getPluginConfig(host, id);
        runtime.emitTelemetry("[SYS]", { action: "extension_config_saved", extensionId: id, rev }, context.target_instance);
        return { extension_id: id, rev, config: updated.config };
      } catch (err) {
        return {
          status: 409,
          body: { error: "EXTENSION_CONFIG_UPDATE_FAILED", message: err instanceof Error ? err.message : String(err) }
        };
      }
    },
    "extensions.uninstall": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const id = context.params.extensionId ?? "";
      const keepConfig = request.query?.keep_config === "true";
      try {
        await runtime.uninstallExternalExtension(id, keepConfig);
        runtime.emitTelemetry("[SYS]", { action: "extension_uninstalled", extensionId: id, keepConfig }, "live");
        return { uninstalled: id, keepConfig };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes("BUILTIN_PLUGIN_PROTECTED") ? 409 : 400;
        return { status, body: { error: status === 409 ? "BUILTIN_PLUGIN_PROTECTED" : "UNINSTALL_FAILED", message } };
      }
    },
    "extensions.mcp": async (runtime, request, context) => {
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      if (request.method === "GET") {
        return { mcpServers: infra.mcpServers };
      }
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const parsed = McpServerConfigSchema.safeParse({
        ...body,
        id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : `mcp_${Date.now().toString(36)}`
      });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_MCP_SERVER", issues: parsed.error.issues } };
      }
      const saved = upsertMcpServerConfig(
        runtime.hostDir,
        withCurrentMcpDiscovery(parsed.data, infra.mcpServers.find((server) => server.id === parsed.data.id))
      );
      await runtime.refreshCapabilities(true);
      runtime.emitTelemetry("[SYS]", { action: "mcp_server_upserted", serverId: parsed.data.id }, "live");
      return {
        status: 201,
        body: { server: saved.mcpServers.find((s) => s.id === parsed.data.id), mcpServers: saved.mcpServers }
      };
    },
    "extensions.mcpImportJson": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      const payload = body.json ?? body.raw ?? request.body;
      try {
        const result = importMcpServersFromJson(runtime.hostDir, payload);
        await runtime.refreshCapabilities(true);
        runtime.emitTelemetry("[SYS]", { action: "mcp_servers_imported", count: result.imported.length }, "live");
        return { status: 201, body: { imported: result.imported, mcpServers: result.config.mcpServers } };
      } catch (err) {
        return {
          status: 400,
          body: { error: "MCP_JSON_IMPORT_FAILED", message: err instanceof Error ? err.message : String(err) }
        };
      }
    },
    "extensions.mcpItem": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const serverId = context.params.serverId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const existing = infra.mcpServers.find((s) => s.id === serverId);
      if (!existing) return { status: 404, body: { error: "MCP_SERVER_NOT_FOUND" } };

      if (request.method === "DELETE") {
        const saved = deleteMcpServerConfig(runtime.hostDir, serverId);
        await runtime.refreshCapabilities(true);
        runtime.emitTelemetry("[SYS]", { action: "mcp_server_deleted", serverId }, "live");
        return { deleted: serverId, mcpServers: saved.mcpServers };
      }

      const parsed = McpServerConfigSchema.safeParse({ ...existing, ...bodyOf(request.body), id: serverId });
      if (!parsed.success) {
        return { status: 400, body: { error: "INVALID_MCP_PATCH", issues: parsed.error.issues } };
      }
      const saved = upsertMcpServerConfig(runtime.hostDir, withCurrentMcpDiscovery(parsed.data, existing));
      await runtime.refreshCapabilities(true);
      runtime.emitTelemetry("[SYS]", { action: "mcp_server_updated", serverId }, "live");
      return { server: saved.mcpServers.find((s) => s.id === serverId), mcpServers: saved.mcpServers };
    },
    "extensions.mcpProbe": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const serverId = context.params.serverId ?? "";
      const infra = readHostInfrastructureConfig(runtime.hostDir);
      const existing = infra.mcpServers.find((s) => s.id === serverId);
      if (!existing) return { status: 404, body: { error: "MCP_SERVER_NOT_FOUND" } };
      const probe = await probeMcpServer(existing, request.signal);
      request.signal?.throwIfAborted();
      const current = readHostInfrastructureConfig(runtime.hostDir).mcpServers.find((server) => server.id === serverId);
      if (!current || !sameMcpConnection(existing, current)) {
        return { status: 409, body: { error: "MCP_CONFIGURATION_CHANGED" } };
      }
      const nextServer = McpServerConfigSchema.parse({
        ...current,
        status: probe.status,
        lastLatencyMs: probe.latencyMs,
        lastError: probe.ok ? undefined : probe.detail,
        lastProbedAt: new Date().toISOString(),
        discoveredTools: probe.ok ? probe.tools : existing.discoveredTools
      });
      upsertMcpServerConfig(runtime.hostDir, nextServer);
      await runtime.refreshCapabilities(true);
      runtime.emitTelemetry(
        "[SYS]",
        { action: "mcp_server_probed", serverId, ok: probe.ok, toolCount: probe.tools.length },
        context.target_instance
      );
      return { ...probe, server: nextServer };
    },
    "extensions.skills": async (runtime, request, context) => {
      if (request.method === "GET") {
        return { skills: listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir) };
      }
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const body = bodyOf(request.body);
      try {
        if (typeof body.rawMarkdown === "string" && body.rawMarkdown.trim()) {
          const imported = importUserSkillMarkdown(
            runtime.instanceDir,
            body.rawMarkdown,
            typeof body.slug === "string" ? body.slug : undefined
          );
          await runtime.refreshCapabilities(true);
          runtime.emitTelemetry("[SYS]", { action: "skill_imported", skillId: imported.id }, "live");
          return {
            status: 201,
            body: { skill: imported, skills: listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir) }
          };
        }
        const displayName = String(body.displayName ?? "").trim();
        if (!displayName) {
          return { status: 400, body: { error: "INVALID_SKILL", message: "技能名称不能为空" } };
        }
        const risk =
          body.capabilityRisk === "low_read_and_scoped_write" || body.capabilityRisk === "high_side_effect_privileged"
            ? (body.capabilityRisk as CapabilityRisk)
            : "read_only_safe";
        const scopeParsed = AudienceScopeSchema.safeParse(body.maxAudienceScope ?? "only_owner");
        const created = saveUserAgentSkill(runtime.instanceDir, {
          projections: CarrierProjectionSchema.array().optional().parse(body.projections),
          ...(typeof body.slug === "string" && body.slug.trim() ? { slug: body.slug.trim() } : {}),
          ...(typeof body.id === "string" && body.id.trim() ? { id: body.id.trim() } : {}),
          displayName,
          description: typeof body.description === "string" ? body.description : "",
          requiredMcpTools: strings(body.requiredMcpTools),
          requiredVaultSecrets: strings(body.requiredVaultSecrets),
          capabilityRisk: risk,
          maxAudienceScope: scopeParsed.success ? scopeParsed.data : "only_owner",
          inCharacterDemeanor: typeof body.inCharacterDemeanor === "string" ? body.inCharacterDemeanor : "",
          crystallizeAsEpisodicMemory: Boolean(body.crystallizeAsEpisodicMemory),
          bodyMarkdown: typeof body.bodyMarkdown === "string" ? body.bodyMarkdown : "",
          enabled: body.enabled !== false
        });
        await runtime.refreshCapabilities(true);
        runtime.emitTelemetry("[SYS]", { action: "skill_created", skillId: created.id }, "live");
        return {
          status: 201,
          body: { skill: created, skills: listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir) }
        };
      } catch (err) {
        return {
          status: 400,
          body: { error: "SKILL_SAVE_FAILED", message: err instanceof Error ? err.message : String(err) }
        };
      }
    },
    "extensions.skillItem": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const skillId = context.params.skillId ?? "";
      const all = listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir);
      const existing = all.find((s) => s.id === skillId || s.slug === skillId);
      if (!existing) return { status: 404, body: { error: "SKILL_NOT_FOUND" } };

      if (request.method === "DELETE") {
        try {
          deleteUserAgentSkill(runtime.instanceDir, existing.id, runtime.bundledSkillsDir);
          await runtime.refreshCapabilities(true);
          runtime.emitTelemetry("[SYS]", { action: "skill_deleted", skillId: existing.id }, "live");
          return { deleted: existing.id, skills: listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir) };
        } catch (err) {
          return {
            status: 409,
            body: { error: "SKILL_READONLY", message: err instanceof Error ? err.message : String(err) }
          };
        }
      }

      const body = bodyOf(request.body);
      if (request.method === "PATCH" && typeof body.enabled === "boolean" && Object.keys(body).length === 1) {
        setAgentSkillEnabled(runtime.instanceDir, existing.id, body.enabled);
        await runtime.refreshCapabilities(true);
        const skills = listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir);
        return { skill: skills.find((s) => s.id === existing.id), skills };
      }

      if (existing.readonly) {
        if (typeof body.enabled === "boolean") {
          setAgentSkillEnabled(runtime.instanceDir, existing.id, body.enabled);
          await runtime.refreshCapabilities(true);
          const skills = listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir);
          return { skill: skills.find((s) => s.id === existing.id), skills };
        }
        return { status: 409, body: { error: "SKILL_READONLY", message: "内置技能为只读，请先复制为用户技能后再编辑内容" } };
      }

      const risk =
        body.capabilityRisk === "low_read_and_scoped_write" || body.capabilityRisk === "high_side_effect_privileged"
          ? (body.capabilityRisk as CapabilityRisk)
          : existing.capabilityRisk;
      const scopeParsed = AudienceScopeSchema.safeParse(body.maxAudienceScope ?? existing.maxAudienceScope);
      const projections = CarrierProjectionSchema.array().optional().safeParse(body.projections);
      if (!projections.success) return { status: 400, body: { error: "INVALID_SKILL_PROJECTIONS" } };
      const updated = saveUserAgentSkill(runtime.instanceDir, {
        projections: projections.data ?? existing.projections,
        slug: existing.slug,
        id: existing.id,
        displayName:
          typeof body.displayName === "string" && body.displayName.trim() ? body.displayName : existing.displayName,
        description: typeof body.description === "string" ? body.description : existing.description,
        requiredMcpTools: Array.isArray(body.requiredMcpTools) ? strings(body.requiredMcpTools) : existing.requiredMcpTools,
        requiredVaultSecrets: Array.isArray(body.requiredVaultSecrets)
          ? strings(body.requiredVaultSecrets)
          : existing.requiredVaultSecrets,
        capabilityRisk: risk,
        maxAudienceScope: scopeParsed.success ? scopeParsed.data : existing.maxAudienceScope,
        inCharacterDemeanor:
          typeof body.inCharacterDemeanor === "string" ? body.inCharacterDemeanor : existing.inCharacterDemeanor,
        crystallizeAsEpisodicMemory:
          typeof body.crystallizeAsEpisodicMemory === "boolean"
            ? body.crystallizeAsEpisodicMemory
            : existing.crystallizeAsEpisodicMemory,
        bodyMarkdown: typeof body.bodyMarkdown === "string" ? body.bodyMarkdown : existing.bodyMarkdown,
        enabled: typeof body.enabled === "boolean" ? body.enabled : existing.enabled
      });
      runtime.emitTelemetry("[SYS]", { action: "skill_updated", skillId: updated.id }, "live");
      await runtime.refreshCapabilities(true);
      return { skill: updated, skills: listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir) };
    },
    "extensions.bundleExport": (runtime, request) => {
      const bundle = bundlePrivacyScrubbedCreatorAsset(bodyOf(request.body).asset ?? request.body);
      return { filename: bundle.filename, sha256: bundle.sha256, excluded_keys: bundle.excluded_keys };
    }
  };
}
