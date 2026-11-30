import { isDeepStrictEqual } from "node:util";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { ResponseContractUnavailable } from "./channel-inference.js";
import { AudienceScopeSchema, ExtensionPermissionsSchema } from "@kernelbrand/protocol";
import { enforceAudienceScope } from "@kernelbrand/gateway";
import {
  CoWorkTaskEntrySchema,
  InstanceConsoleStudioConfigSchema,
  listHostBlueprints,
  listHostCharacterCards,
  parseCharacterCardV3,
  readConsoleStudioConfig,
  readHostInfrastructureConfig,
  readInstanceArchiveConfig,
  writeExtensionRuntimeConfig,
  type CoWorkTaskEntry
} from "@kernelbrand/storage";
import { type KernelBrandDaemonRuntime } from "./index.js";
import { completeOnboarding, lifecycleErrorResponse, LifecycleRequestError } from "./instance-lifecycle.js";
import {
  createNewAgentInstance,
  createPrivacyScrubbedReleasePackage,
  distillAndOptionallyApplyCard,
  ingestKnowledgeDocument,
  reviewGrowthProposal,
  runManualConsolidation,
  searchKnowledgeChunks
} from "./studio-instance.js";
import { dispatchOrAdvanceCoWorkTask } from "./studio-tasks.js";
import { readConversation } from "./studio-conversations.js";
import { prepareStudioConfigPatch, updateStudioConfig } from "./studio-config.js";
import { parseMode, readJsonObject, isOwnerRequest } from "./http-helpers.js";
import { channelDirectory, isBuiltinChannelRecord, isExternalClient } from "./channel-directory.js";

function acceptStudioTaskEdits(runtime: KernelBrandDaemonRuntime, proposed: unknown): CoWorkTaskEntry[] | undefined {
  const parsed = CoWorkTaskEntrySchema.array().safeParse(proposed);
  const saved = readConsoleStudioConfig(runtime.instanceDir).agency.activeTasks;
  if (!parsed.success || parsed.data.length !== saved.length) return;

  const proposedById = new Map(parsed.data.map(task => [task.id, task]));
  const tasks: CoWorkTaskEntry[] = [];
  for (const current of saved) {
    const proposedTask = proposedById.get(current.id);
    if (!proposedTask) return;
    if (isDeepStrictEqual(current, proposedTask)) {
      tasks.push(current);
      continue;
    }
    if (current.status === "running" || current.status === "completed" ||
        runtime.storage.getEventById(`evt_task_claim_${current.id}`) ||
        runtime.storage.getEventById(`evt_task_${current.id}`)) return;

    const { title, subAgentId, completionRequirement } = proposedTask;
    const requested = { ...current, title, subAgentId };
    if (completionRequirement === undefined) delete requested.completionRequirement;
    else requested.completionRequirement = completionRequirement;
    if (!title.trim() || !isDeepStrictEqual(proposedTask, requested)) return;
    const edited: CoWorkTaskEntry = {
      ...requested, title: title.trim(), status: "waiting_approval", stepLabel: "等待批准"
    };
    delete edited.approvedExecutor;
    delete edited.approvedRequestDigest;
    tasks.push(edited);
  }
  return tasks;
}

export function registerStudioHttpRoutes(app: Hono, runtime: KernelBrandDaemonRuntime): void {
  app.get("/api/studio/bootstrap", async (c) => {
    const mode = parseMode(c.req.query("mode"));
    const snapshot = await runtime.buildConsoleLiveSnapshot(mode);
    return c.json({
      ok: true,
      ownerToken: runtime.consoleSessionToken,
      snapshot
    });
  });

  app.get("/api/studio/config", (c) =>
    c.json({ ok: true, config: readConsoleStudioConfig(runtime.instanceDir) })
  );

  app.post("/api/studio/config", async (c) => {
    const body = await readJsonObject(c);
    const patch = (
      typeof body.patch === "object" && body.patch !== null ? body.patch : body
    ) as Record<string, unknown>;
    const studioPatch = patch.agentStudio;
    const editsIdentity = studioPatch !== null && typeof studioPatch === "object" &&
      ["currentCharacterCard", "displayName", "coreSystemPrompt", "referenceBooks", "styleExemplars"]
        .some(field => Object.hasOwn(studioPatch, field));
    if (("agency" in patch || "ecosystem" in patch || editsIdentity) && !isOwnerRequest(runtime, c)) {
      return c.json({ error: "UNAUTHORIZED" }, 401);
    }
    if ("agency" in patch) {
      const agency = patch.agency;
      if (!agency || typeof agency !== "object" || Array.isArray(agency)) {
        return c.json({ error: "INVALID_STUDIO_AGENCY" }, 400);
      }
      if (Object.hasOwn(agency, "activeTasks")) {
        const activeTasks = acceptStudioTaskEdits(runtime, (agency as Record<string, unknown>).activeTasks);
        if (!activeTasks) return c.json({ error: "TASK_STATE_WRITE_FORBIDDEN" }, 409);
        patch.agency = { ...agency, activeTasks };
      }
    }
    try {
      const saved = updateStudioConfig(runtime, patch);
      const snapshot = await runtime.buildConsoleLiveSnapshot("live");
      return c.json({ ok: true, config: saved, snapshot });
    } catch (error) {
      if (error instanceof ZodError) return c.json({ error: "INVALID_STUDIO_CONFIG", issues: error.issues }, 400);
      throw error;
    }
  });

  app.post("/api/studio/plugin-enabled", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const { id, enabled, permissions } = await readJsonObject(c);
    if (typeof id !== "string" || typeof enabled !== "boolean") {
      return c.json({ error: "INVALID_PLUGIN_SETTING" }, 400);
    }
    const plugin = runtime.pluginLoader.getPlugin(id);
    if (!plugin) return c.json({ error: "PLUGIN_NOT_FOUND" }, 404);
    const grants = ExtensionPermissionsSchema.optional().safeParse(permissions);
    if (!grants.success || (grants.data && !plugin.carrier)) {
      return c.json({ error: "INVALID_CARRIER_PERMISSIONS" }, 400);
    }
    const { plugins } = readConsoleStudioConfig(runtime.instanceDir).ecosystem;
    const existing = plugins.find((item) => item.id === id);
    if (existing) existing.enabled = enabled;
    else {
      const { display_name: name, version, facets, carrier_kind: carrier } = plugin.manifest;
      plugins.push({
        id,
        name,
        version,
        bus: facets[0] ?? "extension.service",
        carrier,
        enabled,
        description: "",
        configFields: []
      });
    }
    updateStudioConfig(runtime, { ecosystem: { plugins } });
    writeExtensionRuntimeConfig(
      runtime.instanceDir,
      id,
      runtime.pluginLoader.getPluginConfig(runtime.extensionHost, id).config,
      {
        carrier_kind: plugin.manifest.carrier_kind,
        facets: plugin.manifest.facets,
        enabled,
        permissions: grants.data ?? plugin.manifest.permissions
      }
    );
    await runtime.refreshCapabilities(true);
    return c.json({ ok: true });
  });

  app.post("/api/studio/prompt-preview", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    const base = readConsoleStudioConfig(runtime.instanceDir);
    const override = (
      typeof body.config === "object" && body.config !== null ? body.config : undefined
    ) as typeof base | undefined;
    const parsed = InstanceConsoleStudioConfigSchema.safeParse(override ?? base);
    if (!parsed.success) return c.json({ error: "INVALID_STUDIO_DRAFT" }, 400);
    const draft = override ? prepareStudioConfigPatch(base, parsed.data) : base;
    const turn = {
      text: typeof body.text === "string" ? body.text : "",
      principalId: "owner:local",
      thread: typeof body.thread === "string" ? body.thread : undefined,
      channel_id: typeof body.channelId === "string" ? body.channelId : undefined,
      mode: body.mode === "sandbox" ? ("sandbox" as const) : ("live" as const)
    };
    const compile = async (
      audience_scope: "only_owner" | "public_all",
      venue_type: "private_1on1" | "public_livestream"
    ) => {
      try {
        return await runtime.previewChannelRequest({ ...turn, audience_scope, venue_type }, draft);
      } catch (error) {
        if (error instanceof ResponseContractUnavailable) return { unavailable: true, reason: error.message };
        throw error;
      }
    };
    const privatePreview = await compile("only_owner", "private_1on1");
    const publicPreview = await compile("public_all", "public_livestream");
    return c.json({ ok: true, privatePreview, publicPreview });
  });

  app.post("/api/studio/distill-apply", async (c) => {
    const { asset, card, base64Png, format, provider, apply: applyValue, roleArchetype: _legacyRole, ...inlineCard } = await readJsonObject(c);
    const apply = applyValue === true;
    if (apply && !isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    try {
      const result = await distillAndOptionallyApplyCard(runtime, {
        asset: asset ?? card ?? (typeof base64Png === "string"
          ? parseCharacterCardV3(Buffer.from(base64Png, "base64"))
          : inlineCard),
        format: typeof format === "string" ? format : undefined,
        provider: typeof provider === "string" ? provider.trim() || undefined : undefined,
        apply
      });
      return c.json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === "ASSET_CODEC_UNAVAILABLE") return c.json({ error: error.message }, 404);
        if (error.message === "AMBIGUOUS_ASSET_CODEC") return c.json({ error: error.message }, 409);
      }
      const failure = lifecycleErrorResponse(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.post("/api/studio/co-work-task", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    const requirement = body.completionRequirement;
    if (requirement !== undefined && requirement !== "text" && requirement !== "knowledge_search") {
      return c.json({ ok: false, error: "INVALID_COMPLETION_REQUIREMENT" }, 400);
    }
    const result = await dispatchOrAdvanceCoWorkTask(runtime, {
      action: (body.action as "create" | "approve" | "complete" | "execute" | "pause") ?? "create",
      taskId: typeof body.taskId === "string" ? body.taskId : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
      completionRequirement: requirement,
      subAgentId: typeof body.subAgentId === "string" ? body.subAgentId : undefined
    });
    return c.json(result, result.ok ? 200 : 404);
  });

  app.post("/api/studio/growth-proposal", async (c) => {
    const body = await readJsonObject(c);
    const result = reviewGrowthProposal(
      runtime,
      String(body.proposalId ?? ""),
      body.decision === "rejected" ? "rejected" : "approved"
    );
    return c.json(result);
  });

  app.post("/api/studio/consolidation-run", (c) => c.json(runManualConsolidation(runtime)));

  app.post("/api/studio/rag-ingest", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    const result = await ingestKnowledgeDocument(
      runtime,
      {
        collectionId: String(body.collectionId ?? "kb_custom_notes"),
        title: String(body.title ?? "notes.md"),
        content: String(body.content ?? "")
      },
      body.mode === "sandbox" || c.req.query("mode") === "sandbox"
    );
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post("/api/studio/rag-search", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    return c.json(
      await searchKnowledgeChunks(
        runtime,
        {
          query: String(body.query ?? ""),
          collectionId:
            typeof body.collectionId === "string" && body.collectionId ? body.collectionId : undefined
        },
        body.mode === "sandbox" || c.req.query("mode") === "sandbox"
      )
    );
  });

  app.post("/api/studio/publish-pack", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    if (!runtime.hasActiveInstance) return c.json({ error: "NO_ACTIVE_INSTANCE" }, 409);
    const body = await readJsonObject(c);
    const result = createPrivacyScrubbedReleasePackage(runtime, {
      packageType: body.packageType === "kernelbrandpack" ? "kernelbrandpack" : "blueprint-template",
      includePromptBricks: body.includePromptBricks !== false,
      includeReferenceBooks: body.includeReferenceBooks !== false,
      includeSkillsAndFlows: body.includeSkillsAndFlows !== false
    });
    return c.json(result);
  });

  app.get("/api/studio/instances", (c) => c.json({ ok: true, instances: runtime.listAgentInstances() }));

  app.post("/api/studio/instances", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    try {
      const { card } = body;
      if (card !== undefined && typeof card !== "string" &&
        (card === null || typeof card !== "object" || Array.isArray(card))) {
        throw new LifecycleRequestError(400, "INVALID_CHARACTER_CARD");
      }
      return c.json(createNewAgentInstance(runtime, {
        slug: typeof body.slug === "string" ? body.slug : undefined,
        displayName: typeof body.displayName === "string" ? body.displayName : undefined,
        coreSystemPrompt: typeof body.coreSystemPrompt === "string" ? body.coreSystemPrompt : undefined,
        cardId: typeof body.cardId === "string" ? body.cardId.trim() || undefined : undefined,
        card: card as string | Record<string, unknown> | undefined,
        avatarEmoji: typeof body.avatarEmoji === "string" ? body.avatarEmoji : undefined
      }));
    } catch (error) {
      const failure = lifecycleErrorResponse(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.get("/api/studio/blueprints", (c) => c.json({ blueprints: listHostBlueprints(runtime.hostDir) }));
  app.get("/api/studio/cards", (c) => c.json({ cards: listHostCharacterCards(runtime.hostDir) }));
  for (const [studioRoute, adminRoute] of Object.entries({
    "host-claim": "host/claim",
    blueprints: "blueprints",
    cards: "cards",
    "instances/instantiate": "instances/instantiate",
    "instances/select": "instances/select"
  })) {
    app.post("/api/studio/" + studioRoute, async (c) => {
      if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
      const result = await runtime.adminServer.handleRequest({
        method: "POST",
        path: "/api/admin/v1/" + adminRoute,
        headers: { "x-kernelbrand-owner-token": c.req.header("x-kernelbrand-owner-token") },
        body: await readJsonObject(c)
      });
      return c.json(result.body, result.status as ContentfulStatusCode);
    });
  }

  app.post("/api/studio/onboarding", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    try {
      return c.json(completeOnboarding(runtime, body));
    } catch (error) {
      const failure = lifecycleErrorResponse(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.post("/api/studio/channel-grants", async (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readJsonObject(c);
    const { channelId, externalUserId, principalId } = body;
    const audience = AudienceScopeSchema.safeParse(body.audience);
    if (
      typeof channelId !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{1,95}$/i.test(channelId) ||
      typeof externalUserId !== "string" ||
      !externalUserId.trim() ||
      typeof principalId !== "string" ||
      !principalId.trim() ||
      !audience.success ||
      (audience.data === "only_owner" && principalId !== "owner:local")
    ) {
      return c.json({ error: "INVALID_BINDING" }, 400);
    }
    const target = body.mode === "sandbox" ? "sandbox" : "live";
    const platform = readHostInfrastructureConfig(runtime.hostDir).platforms.find(item => item.id === channelId);
    if (platform && !isBuiltinChannelRecord(platform) && !isExternalClient(platform) &&
        !channelDirectory(runtime, target === "live" ? "live" : "sandbox:console")
          .registered_channels.some(item => item.channel_id === channelId)) {
      return c.json({ error: "UNSUPPORTED_PLATFORM_ADAPTER" }, 400);
    }
    if (platform && isExternalClient(platform)) {
      if (!platform.enabled) return c.json({ error: "CHANNEL_DISABLED" }, 409);
      if (enforceAudienceScope(audience.data, platform.defaultAudienceCeiling) !== audience.data) {
        return c.json({ error: "AUDIENCE_EXCEEDS_CHANNEL_CEILING" }, 400);
      }
    }
    const db = (target === "live" ? runtime.storage : runtime.sandboxStorage).sqlite;
    db.prepare("INSERT OR IGNORE INTO channel_principal_bindings VALUES (?,?,?)").run(
      channelId,
      externalUserId,
      principalId
    );
    const bound = db
      .prepare("SELECT principal_id FROM channel_principal_bindings WHERE channel_id=? AND external_id=?")
      .get(channelId, externalUserId);
    if (bound?.principal_id !== principalId) return c.json({ error: "BINDING_CONFLICT" }, 409);
    const clockNow = (target === "live" ? runtime.virtualClock : runtime.sandboxClock).nowMs();
    const token = runtime.channelGateway.issueScopedCapabilityToken(
      {
        channel_id: channelId,
        principal_id: principalId,
        instance_id: readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id,
        target,
        max_audience_privacy_ceiling: audience.data,
        allowed_modalities: ["text"],
        expires_at_ts_ms: clockNow + 3600000
      },
      runtime.ownerMasterToken
    );
    return c.json({ token, channelId, principalId, target });
  });

  app.get("/api/studio/conversations/history", (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
    const conversation = c.req.query("conversation");
    if (!conversation || !Number.isSafeInteger(before)) return c.json({ error: "INVALID_CURSOR" }, 400);
    const storage = c.req.query("mode") === "sandbox" ? runtime.sandboxStorage : runtime.storage;
    return c.json({ messages: readConversation(storage, conversation, before) });
  });
}
