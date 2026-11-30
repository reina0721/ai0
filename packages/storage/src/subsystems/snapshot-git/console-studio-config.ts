import {
  blueprintToCharacterCardV3, CharacterCardV3Schema, exportCurrentCharacterCard, projectCharacterIdentity, projectLegacyCharacterIdentity,
  sanitizeCharacterCardV3, type CharacterCardV3
} from "@kernelbrand/character-card";
import { parseCharacterCardV3 } from "@kernelbrand/character-card/node";
import { InstanceDirectoryLayout } from "./instance-directory.js";
import { readRawSourceBlueprint, readRawSourceCard } from "./instance-source-card.js";
import { atomicWriteJson } from "./atomic-file.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const RolePresetIdSchema = z.string().min(1);
export type RolePresetId = z.infer<typeof RolePresetIdSchema>;
export const RelationshipArchetypeSchema = RolePresetIdSchema;
export type RelationshipArchetype = RolePresetId;

export const PromptBrickConfigSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  icon: z.string().default("🧩"),
  maxTokens: z.number().int().min(32).max(2000),
  enabled: z.boolean().default(true),
  locked: z.boolean().default(false),
  audienceMode: z.enum(["all", "private_only", "masked_in_public"]).default("all"),
  educationalTip: z.string(),
  provenance: z.enum(["preset", "studio"]).optional(),
  template: z.string()
});
export type PromptBrickConfig = z.infer<typeof PromptBrickConfigSchema>;

export const PlatformChannelEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["webchat", "desktop", "qq_onebot", "wechat", "feishu", "telegram", "discord", "livestream", "live2d"]),
  name: z.string().min(1),
  endpoint: z.string().default(""),
  enabled: z.boolean().default(true),
  connected: z.boolean().default(false),
  rttMs: z.number().int().nonnegative().default(18),
  defaultProfileId: z.string().default("profile_private_owner"),
  sensors: z.array(z.string()).default([]),
  realizers: z.array(z.string()).default([]),
  actuators: z.array(z.string()).default([]),
  sensorTtlSeconds: z.number().int().min(1).max(3600).default(15),
  debounceMs: z.number().int().min(0).max(10000).default(1200),
  messagesToday: z.number().int().nonnegative().default(0)
});
export type PlatformChannelEntry = z.infer<typeof PlatformChannelEntrySchema>;

export const GrowthProposalSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  targetFile: z.enum(["narrative.md", "identity.yaml"]),
  sourceEventSummary: z.string(),
  beforeText: z.string(),
  afterText: z.string(),
  status: z.enum(["pending", "approved", "rejected"]).default("pending"),
  createdAt: z.string()
});
export type GrowthProposal = z.infer<typeof GrowthProposalSchema>;

export const SubAgentEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().default("🤖"),
  specialty: z.string(),
  modelInstanceId: z.string(),
  systemPrompt: z.string(),
  executionMode: z.enum(["service_executor", "agent_tool_loop"]).default("service_executor"),
  skillIds: z.array(z.string().min(1)).default([]),
  allowedTools: z.array(z.string()).default([]),
  executor: z
    .object({
      owner: z.string().min(1),
      name: z.string().min(1),
      version: z.number().int().positive(),
      provider: z.string().min(1)
    })
    .optional(),
  maxSteps: z.number().int().min(1).max(20).default(8),
  enabled: z.boolean().default(true)
});
export type SubAgentEntry = z.infer<typeof SubAgentEntrySchema>;

export const CoWorkTaskEntrySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  subAgentId: z.string(),
  completionRequirement: z.enum(["text", "knowledge_search"]).optional(),
  status: z.enum(["queued", "running", "waiting_approval", "completed", "paused"]),
  currentStep: z.number().int().min(0).max(8),
  totalSteps: z.number().int().default(8),
  stepLabel: z.string(),
  riskLevel: z.enum(["read_only_safe", "needs_owner_confirm", "high_risk"]),
  createdAt: z.string(),
  outputSummary: z.string().optional(),
  evidenceId: z.string().optional(),
  approvedExecutor: SubAgentEntrySchema.shape.executor,
  approvedRequestDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  crystallizedMemoryId: z.string().optional()
});
export type CoWorkTaskEntry = z.infer<typeof CoWorkTaskEntrySchema>;

export function taskExecutionApprovalDigest(task: CoWorkTaskEntry, agent: SubAgentEntry): string | undefined {
  if (!agent.enabled || task.subAgentId !== agent.id) return undefined;
  if (agent.executionMode === "agent_tool_loop") {
    if (!task.completionRequirement) return undefined;
    const approved = [
      task.id,
      task.title,
      agent.id,
      "agent_tool_loop",
      agent.modelInstanceId,
      task.completionRequirement,
      agent.executor ?? null,
      task.approvedExecutor ?? null,
      [...new Set(agent.allowedTools)].sort(),
      [...new Set(agent.skillIds)].sort()
    ];
    return createHash("sha256").update(JSON.stringify(approved)).digest("hex");
  }
  const ref = agent.executor;
  if (!ref) return undefined;
  const approved = [
    task.id,
    task.title,
    agent.id,
    ref.owner,
    ref.name,
    ref.version,
    ref.provider,
    ...(task.completionRequirement ? [task.completionRequirement] : []),
    [...new Set(agent.allowedTools)].sort()
  ];
  return createHash("sha256").update(JSON.stringify(approved)).digest("hex");
}

export function isTaskExecutionApproved(task: CoWorkTaskEntry, agent?: SubAgentEntry): boolean {
  if (!agent || !task.approvedRequestDigest) return false;
  if (agent.executionMode === "agent_tool_loop") {
    return task.approvedRequestDigest === taskExecutionApprovalDigest(task, agent);
  }
  const approval = task.approvedExecutor;
  const ref = agent.executor;
  return Boolean(
    approval &&
      ref &&
      ref.owner === approval.owner &&
      ref.name === approval.name &&
      ref.version === approval.version &&
      ref.provider === approval.provider &&
      task.approvedRequestDigest === taskExecutionApprovalDigest(task, agent)
  );
}

export const ScheduledPromiseEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["agent_promise", "user_upcoming_event", "cron_job"]),
  title: z.string().min(1),
  scheduleExpr: z.string(),
  status: z.enum(["pending", "due", "fulfilled", "missed"]),
  note: z.string().default("")
});
export type ScheduledPromiseEntry = z.infer<typeof ScheduledPromiseEntrySchema>;

export const InstanceConsoleStudioConfigSchema = z.object({
  version: z.literal(2),
  onboardingCompleted: z.boolean().default(false),
  agentStudio: z.object({
    displayName: z.string().min(1),
    currentCharacterCard: CharacterCardV3Schema.optional(),
    avatarEmoji: z.string().default("🤖"),
    tagline: z.string().default(""),
    responseContract: z.string().trim().min(1).default("agent.standard_v1"),
    maxRunTokens: z.number().int().positive().nullish().transform(limit => limit ?? undefined),
    maxInteractiveSteps: z.number().int().min(1).max(128).default(6),
    readOnlyTools: z.array(z.object({ packageId: z.string().min(1), name: z.string().min(1) })).default([]),
    allowOwnerWebchatSubagents: z.boolean().optional(),
    manualPackageIds: z.array(z.string().min(1)).default([]),
    primaryRole: RolePresetIdSchema.optional(),
    publicRole: RolePresetIdSchema.optional(),
    autoSwitchByVenue: z.boolean().default(true),
    workVenueRole: RolePresetIdSchema.optional(),
    ontologicalMode: z.enum(["transparent_autonomous", "custom_persona"]).default("transparent_autonomous"),
    coreSystemPrompt: z.string(),
    signaturePhrases: z.array(z.string()).default([]),
    bannedCliches: z.array(z.string()),
    styleExemplars: z.array(
      z.object({
        id: z.string(),
        contextTag: z.string(),
        user: z.string(),
        assistant: z.string()
      })
    ),
    promptBricks: z.array(PromptBrickConfigSchema),
    maxBlackboardTokens: z.number().int().min(800).max(6000).default(2400),
    continuousDynamicsPolicy: z.object({
      baselineOffset: z.number().min(-1).max(1).default(0),
      impulseSensitivity: z.number().min(0.1).max(2).default(1.0),
      stateHalfLifeHours: z.number().min(1).max(72).default(12),
      tensionHalfLifeHours: z.number().min(2).max(168).default(24),
      maxDailyProactive: z.number().int().min(0).max(20).default(0),
      extensionIntensity: z.number().min(0).max(100).default(0),
      respectExitIntent: z.boolean().default(true)
    }),
    scheduleAnchors: z.array(
      z.object({
        hour: z.number().int().min(0).max(23),
        energy: z.number().min(0).max(1)
      })
    ),
    dndStartHour: z.number().int().min(0).max(23).default(0),
    dndEndHour: z.number().int().min(0).max(23).default(7),
    referenceBooks: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        keys: z.array(z.string()),
        secondaryKeys: z.array(z.string()).default([]),
        priority: z.number().int().default(80),
        tokenBudget: z.number().int().default(180),
        content: z.string(),
        enabled: z.boolean().default(true)
      })
    )
  }),
  platforms: z.array(PlatformChannelEntrySchema),
  evolution: z.object({
    consolidationFirewall: z.object({
      level0Only: z.boolean().default(true),
      blockNonLiteralFrames: z.boolean().default(true),
      autoTriggerIdleMins: z.number().int().min(5).max(720).default(45),
      maxArchivePct: z.number().int().min(5).max(50).default(20)
    }),
    curiositySources: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        type: z.enum(["rss", "kb", "mcp_readonly"]),
        urlOrRef: z.string(),
        enabled: z.boolean().default(true)
      })
    ),
    consolidationJournal: z.array(
      z.object({
        id: z.string(),
        date: z.string(),
        title: z.string(),
        content: z.string(),
        kind: z.enum(["consolidation_summary", "curiosity_note"])
      })
    ),
    growthProposals: z.array(GrowthProposalSchema)
  }),
  agency: z.object({
    subAgents: z.array(SubAgentEntrySchema),
    activeTasks: z.array(CoWorkTaskEntrySchema),
    scheduledPromises: z.array(ScheduledPromiseEntrySchema)
  }),
  ecosystem: z.object({
    plugins: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        version: z.string(),
        bus: z.string(),
        carrier: z.string(),
        enabled: z.boolean(),
        description: z.string(),
        configFields: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            type: z.enum(["text", "number", "boolean", "secret"]),
            value: z.union([z.string(), z.number(), z.boolean()])
          })
        )
      })
    ),
    commands: z.array(
      z.object({
        id: z.string(),
        command: z.string(),
        aliases: z.array(z.string()),
        description: z.string(),
        permission: z.enum(["owner", "admin", "all"]),
        enabled: z.boolean()
      })
    ),
    mcpServers: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        transport: z.enum(["stdio", "sse", "http"]),
        endpoint: z.string(),
        enabled: z.boolean(),
        tools: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            risk: z.enum(["read_only_safe", "needs_owner_confirm"])
          })
        )
      })
    ),
    skills: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        inCharacterDemeanor: z.string(),
        tools: z.array(z.string()),
        bodyMarkdown: z.string(),
        enabled: z.boolean()
      })
    ),
    ecaFlows: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        whenExpr: z.string(),
        ifExpr: z.string(),
        thenAction: z.string(),
        enabled: z.boolean()
      })
    )
  }),
}).strict();

export type InstanceConsoleStudioConfig = z.infer<typeof InstanceConsoleStudioConfigSchema>;

export function createDefaultConsoleStudioConfig(
  displayName = "Agent",
  onboardingCompleted = false
): InstanceConsoleStudioConfig {
  return InstanceConsoleStudioConfigSchema.parse({
    version: 2,
    onboardingCompleted,
    agentStudio: {
      displayName,
      avatarEmoji: "🤖",
      tagline: "",
      autoSwitchByVenue: false,
      coreSystemPrompt: "",
      signaturePhrases: [],
      bannedCliches: [],
      styleExemplars: [],
      promptBricks: [],
      continuousDynamicsPolicy: { maxDailyProactive: 0, extensionIntensity: 0, baselineOffset: 0 },
      scheduleAnchors: [],
      referenceBooks: []
    },
    platforms: [],
    evolution: { consolidationFirewall: {}, curiositySources: [], consolidationJournal: [], growthProposals: [] },
    agency: { subAgents: [], activeTasks: [], scheduledPromises: [] },
    ecosystem: { plugins: [], commands: [], mcpServers: [], skills: [], ecaFlows: [] }
  });
}

export function getConsoleStudioConfigPath(instanceDirPath: string): string {
  return join(resolve(instanceDirPath), "config", "console_studio.json");
}

/** Replace only the active instance's card and the fields derived from it. */
export function setStudioCharacterCard(config: InstanceConsoleStudioConfig, input: CharacterCardV3) {
  const { card } = sanitizeCharacterCardV3(CharacterCardV3Schema.parse(input));
  const studio = config.agentStudio;
  const previousEntries = studio.currentCharacterCard?.data.character_book?.entries ?? [];
  const entries = card.data.character_book?.entries ?? [];
  Object.assign(studio, projectCharacterIdentity(card), { currentCharacterCard: card });
  if (isDeepStrictEqual(previousEntries, entries)) return;
  const authoredBooks = studio.referenceBooks.filter(entry => !/^(?:ref-entry-|ref_distilled_)\d+$/u.test(entry.id));
  const cardBooks = entries.map((entry, index) => ({
    id: "ref-entry-" + index,
    title: typeof entry.name === "string" ? entry.name : "Reference entry",
    keys: z.array(z.string()).catch([]).parse(entry.keys),
    secondaryKeys: z.array(z.string()).catch([]).parse(entry.secondary_keys),
    priority: z.number().int().catch(80).parse(entry.priority),
    tokenBudget: 180,
    content: entry.content,
    enabled: entry.enabled !== false
  }));
  studio.referenceBooks = [...cardBooks, ...authoredBooks];
}

function restoreStudioCharacter(config: InstanceConsoleStudioConfig, instanceDirPath: string) {
  const studio = config.agentStudio;
  if (studio.currentCharacterCard) return;

  const layout = new InstanceDirectoryLayout(instanceDirPath);
  const archivedCard = readRawSourceCard(layout);
  // The previous projection has to see the original fields, before current import policy changes them.
  const matchesCard = archivedCard && projectLegacyCharacterIdentity(archivedCard).coreSystemPrompt === studio.coreSystemPrompt;
  const archivedBlueprint = matchesCard ? undefined : readRawSourceBlueprint(layout);
  const matchesBlueprint = archivedBlueprint &&
    projectLegacyCharacterIdentity(archivedBlueprint).coreSystemPrompt === studio.coreSystemPrompt;
  const blueprintCard = archivedBlueprint && (!archivedCard || matchesBlueprint)
    ? blueprintToCharacterCardV3(archivedBlueprint) : undefined;
  const source = archivedCard ?? blueprintCard;
  let card = source ? sanitizeCharacterCardV3(source).card : parseCharacterCardV3({ name: studio.displayName });

  if (matchesBlueprint && archivedCard && blueprintCard) {
    // The blueprint proves where the prompt came from. The actual source card owns its metadata and other fields.
    const { system_prompt, description, personality, scenario } = sanitizeCharacterCardV3(blueprintCard).card.data;
    Object.assign(card.data, { system_prompt, description, personality, scenario });
  }
  if (matchesCard || matchesBlueprint) {
    card.data.name = CharacterCardV3Schema.shape.data.shape.name.parse(studio.displayName);
  } else {
    card = exportCurrentCharacterCard(card, studio);
  }
  Object.assign(studio, projectCharacterIdentity(card), { currentCharacterCard: card });
}

export function readConsoleStudioConfig(
  instanceDirPath: string,
  fallbackDisplayName = basename(resolve(instanceDirPath), ".agent")
): InstanceConsoleStudioConfig {
  const filePath = getConsoleStudioConfigPath(instanceDirPath);
  if (!existsSync(filePath)) {
    return createDefaultConsoleStudioConfig(fallbackDisplayName);
  }
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("Invalid studio configuration");
  }
  const config = InstanceConsoleStudioConfigSchema.parse(raw);
  restoreStudioCharacter(config, instanceDirPath);
  return config;
}

export function writeConsoleStudioConfig(
  instanceDirPath: string,
  config: InstanceConsoleStudioConfig
): InstanceConsoleStudioConfig {
  const validated = InstanceConsoleStudioConfigSchema.parse(config);
  const studio = validated.agentStudio;
  // Older callers edit the aggregate fields on a config snapshot. Persist those edits in the card too.
  const card = studio.currentCharacterCard;
  if (card) {
    const identity = projectCharacterIdentity(card);
    if (studio.coreSystemPrompt !== identity.coreSystemPrompt) {
      const editedCard = exportCurrentCharacterCard(card, studio);
      Object.assign(studio, projectCharacterIdentity(editedCard), { currentCharacterCard: editedCard });
    } else if (studio.displayName !== identity.displayName) {
      card.data.name = CharacterCardV3Schema.shape.data.shape.name.parse(studio.displayName);
      studio.displayName = card.data.name;
    }
  } else {
    restoreStudioCharacter(validated, instanceDirPath);
  }
  const filePath = getConsoleStudioConfigPath(instanceDirPath);
  for (const brick of validated.agentStudio.promptBricks) {
    brick.provenance ??= "studio";
  }
  atomicWriteJson(filePath, validated);
  return validated;
}

export function compileStudioPrompt(
  config: InstanceConsoleStudioConfig,
  options: {
    audienceScope: "only_owner" | "public_all";
    venueType?: string;
    platform?: string;
    continuousStates?: Readonly<Record<string, number>>;
    computeBudgetRatio?: number;
    narrativeSummary?: string;
    recalledMemories?: string[];
    unsaidRemainder?: string;
  }
) {
  const isPublic = options.audienceScope === "public_all";
  const replacements: Record<string, string> = {
    "{{displayName}}": config.agentStudio.displayName,
    "{{activeRoleLabel}}": config.agentStudio.displayName,
    // The channel emits the core once in studio.identity. Keep the surrounding authored brick text.
    "{{coreSystemPrompt}}": "",
    "{{signaturePhrases}}": config.agentStudio.signaturePhrases.join(" / "),
    "{{bannedCliches}}": config.agentStudio.bannedCliches.join("、"),
    "{{narrativeSummary}}": options.narrativeSummary ?? "",
    "{{confirmedCollaboration}}": isPublic
      ? ""
      : config.evolution.growthProposals
          .filter((proposal) => proposal.status === "approved" && proposal.targetFile === "narrative.md")
          .map((proposal) => "[已批准记录 " + proposal.id + "] " + proposal.afterText)
          .join("\n"),
    "{{platform}}": options.platform ?? "未指定",
    "{{venueType}}": options.venueType ?? (isPublic ? "public_livestream" : "private_1on1"),
    "{{audienceScope}}": options.audienceScope,
    "{{socialMaskInstruction}}": options.audienceScope,
    "{{desktopWindow}}": options.platform ?? "未上报",
    "{{continuousStates}}": isPublic ? "{}" : JSON.stringify(options.continuousStates ?? {}),
    "{{computeBudgetPct}}":
      options.computeBudgetRatio === undefined ? "" : String(Math.round(options.computeBudgetRatio * 100)),
    "{{extensionIntensity}}": String(config.agentStudio.continuousDynamicsPolicy.extensionIntensity),
    "{{recalledMemories}}": (options.recalledMemories ?? []).join("；"),
    "{{unsaidRemainder}}": options.unsaidRemainder || "无可核实的未交付文本",
    "{{duePromises}}": isPublic
      ? ""
      : config.agency.scheduledPromises
          .slice(0, 2)
          .map((p) => p.title)
          .join("；"),
    "{{activeTasksSummary}}": isPublic
      ? ""
      : config.agency.activeTasks
          .filter((t) => t.status !== "completed")
          .map((t) => `${t.title} (${t.stepLabel})`)
          .join("；") || "当前无进行中的后台异步任务"
  };

  let remaining = config.agentStudio.maxBlackboardTokens;
  const renderedBricks = config.agentStudio.promptBricks.map((brick) => {
    const source = brick.provenance ?? "studio";
    const base = { id: brick.id, title: brick.title, icon: brick.icon, maxTokens: brick.maxTokens, source };
    if (!brick.enabled) {
      return { ...base, tokens: 0, included: false, reason: "已关闭", rendered: "" };
    }
    if (isPublic && brick.audienceMode === "private_only") {
      return { ...base, tokens: 0, included: false, reason: "公开场合自动剥离", rendered: "" };
    }
    const text = brick.template.replace(/\{\{\w+\}\}/gu, (token) => replacements[token] ?? token);
    const prefix = "### " + brick.title + "\n";
    const budget = Math.min(remaining, brick.maxTokens);
    const capacity = Math.floor(budget / 0.72) - [...prefix].length - 2;
    if (capacity <= 0) return { ...base, tokens: 0, included: false, reason: "预算不足", rendered: "" };
    const rendered = [...text].slice(0, capacity).join("");
    const tokens = Math.ceil(([...prefix].length + [...rendered].length + 2) * 0.72);
    remaining -= tokens;
    return { ...base, tokens, included: true, rendered, reason: rendered !== text ? "已裁剪" : undefined };
  });

  const promptText = renderedBricks
    .filter((b) => b.included)
    .map((b) => `### ${b.title}\n${b.rendered}`)
    .join("\n\n");

  const totalTokens = renderedBricks.reduce((sum, b) => sum + b.tokens, 0);
  return {
    promptText,
    totalTokens,
    maxTokens: config.agentStudio.maxBlackboardTokens,
    bricks: renderedBricks
  };
}
