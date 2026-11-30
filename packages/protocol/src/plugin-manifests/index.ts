import { z } from "zod";

import {
  AudienceScopeSchema,
  SensorModalitySchema,
  VenueTypeSchema
} from "../core-v0/primitives.js";

/** Independently-versioned domains of cognitive state (5 built-in domains + open custom.<ns>.<domain>). */
export const WellKnownStateDomainSchema = z.enum([
  "D1_WORKING_TURN",
  "D2_CONTINUOUS_STATES",
  "D3_MEMORY_PROJECTION",
  "D4_COMMITMENTS_TASKS",
  "D5_IDENTITY_NARRATIVE"
]);
export type WellKnownStateDomain = z.infer<typeof WellKnownStateDomainSchema>;

export const CustomStateDomainSchema = z
  .string()
  .regex(/^custom\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/)
  .refine(
    (domain): domain is `custom.${string}.${string}` => domain.startsWith("custom."),
    "Custom state domains must match custom.<namespace>.<domain>"
  );
export type CustomStateDomain = z.infer<typeof CustomStateDomainSchema>;

export const StateDomainSchema = z.union([
  WellKnownStateDomainSchema,
  CustomStateDomainSchema
]);
export type StateDomain = z.infer<typeof StateDomainSchema>;

export const WellKnownExtensionFacetIdSchema = z.enum([
  "channel.bridge",
  "agent.tool_provider",
  "agent.skill_manual",
  "agent.model_adapter",
  "agent.embedding_adapter",
  "agent.transcription_adapter",
  "agent.speech_adapter",
  "agent.image_generation_adapter",
  "agent.context_contributor",
  "agent.context_compactor",
  "agent.execution_guard",
  "perception.ingress",
  "perception.source",
  "perception.transducer",
  "perception.extractor",
  "perception.filter",
  "cognition.state_domain",
  "cognition.state_dynamics",
  "cognition.proposal_policy",
  "cognition.capability_policy",
  "cognition.consolidation_strategy",
  "cognition.response_contract",
  "cognition.attention_arbitrator",
  "cognition.context_contributor",
  "cognition.memory_provider",
  "cognition.sleep_organ",
  "expression.realizer",
  "expression.media_transcoder",
  "expression.intent_decorator",
  "console.surface",
  "console.ui_slot",
  "console.config_schema",
  "extension.asset_codec"
]);
export type WellKnownExtensionFacetId = z.infer<typeof WellKnownExtensionFacetIdSchema>;

export const ExtensionFacetIdSchema = z.union([
  WellKnownExtensionFacetIdSchema,
  z.string().regex(
    /^(?:(?:channel|agent|perception|cognition|expression|console|extension)\.[a-z][a-z0-9_]*|custom\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)$/
  )
]);
export type ExtensionFacetId = z.infer<typeof ExtensionFacetIdSchema>;

/** Each mapping opts one carrier source into a versioned domain interface. */
export const CarrierProjectionSchema = z.object({
  source: z.string().min(1), facet: ExtensionFacetIdSchema, version: z.number().int().positive(),
  options: z.record(z.unknown()).optional()
});
export type CarrierProjection = z.infer<typeof CarrierProjectionSchema>;


/** An exact version is a contract. Providers from other versions are never substituted. */
export const ExtensionServiceRefSchema = z.object({
  owner: z.string().min(1), name: z.string().min(1), version: z.number().int().positive().safe()
});
export type ExtensionServiceRef = z.infer<typeof ExtensionServiceRefSchema>;
const ServiceDependencySchema = ExtensionServiceRefSchema.extend({
  facet: ExtensionFacetIdSchema.optional(),
  service: ExtensionServiceRefSchema.optional()
});
export const ExtensionServicesSchema = z.object({
  defines: z.array(ExtensionServiceRefSchema).optional(),
  provides: z.array(ExtensionServiceRefSchema).optional(),
  requires: z.array(ServiceDependencySchema).optional(),
  optional: z.array(ServiceDependencySchema).optional()
});

export const ExtensionCarrierKindSchema = z.enum([
  "declarative_blueprint_asset",
  "markdown_skill_manual",
  "zero_code_protocol_bridge",
  "visual_cognitive_flow",
  "native_code_plugin"
]);
export type ExtensionCarrierKind = z.infer<typeof ExtensionCarrierKindSchema>;

export const ConsoleUiSlotTargetSchema = z.string().regex(/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/i);
export type ConsoleUiSlotTarget = z.infer<typeof ConsoleUiSlotTargetSchema>;

export const ExtensionPermissionsSchema = z.object({
  read_blackboard_domains: z.array(StateDomainSchema),
  propose_mutation_domains: z.array(StateDomainSchema),
  max_audience_scope: AudienceScopeSchema,
  network_access: z.boolean()
});
export type ExtensionPermissions = z.infer<typeof ExtensionPermissionsSchema>;

export const ConsoleWidgetTypeSchema = z.enum([
  "timeseries_chart",
  "kv_badges",
  "markdown_card_list",
  "json_schema_form",
  "sandboxed_iframe_stage",
  "web_stage_module",
  "contribution_module"
]);
export type ConsoleWidgetType = z.infer<typeof ConsoleWidgetTypeSchema>;

export const ConsoleUiSlotContributionSchema = z.object({
  slot_target: ConsoleUiSlotTargetSchema,
  widget_type: ConsoleWidgetTypeSchema,
  title: z.string(),
  data_endpoint: z.string().optional(),
  route_path: z.string().optional(),
  channel_id: z.string().optional(),
  entry_module: z.string().optional(),
  style_sheets: z.array(z.string()).optional(),
  iframe_src: z.string().optional()
});
export type ConsoleUiSlotContribution = z.infer<
  typeof ConsoleUiSlotContributionSchema
>;

export const PluginOriginSchema = z.enum(["builtin", "instance", "external"]);
export type PluginOrigin = z.infer<typeof PluginOriginSchema>;

export const RuntimeConsoleUiSlotSchema = ConsoleUiSlotContributionSchema.extend({
  entry_module_url: z.string().optional(),
  style_sheet_urls: z.array(z.string()).optional(),
  iframe_src_url: z.string().optional()
});
export type RuntimeConsoleUiSlot = z.infer<typeof RuntimeConsoleUiSlotSchema>;

const PagePathSchema = z.string().regex(/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9._-]+)*$/u)
  .refine(path => !path.split("/").some(part => part === "." || part === ".."));
export const ConsolePageSchema = z.object({
  path: PagePathSchema, title: z.string().min(1), aliases: z.array(PagePathSchema).optional(),
  navigation: z.boolean().optional(), channel_id: z.string().min(1).optional(),
  entry_module: z.string().min(1), style_sheets: z.array(z.string()).optional()
});
export interface RuntimeConsolePage {
  path: string;
  title: string;
  navigation?: boolean;
  aliases?: string[];
  channel_id?: string;
  entry_module_url?: string;
  iframe_src_url?: string;
  style_sheet_urls?: string[];
}
export const PluginConfigFieldOptionSchema = z.object({
  value: z.string(),
  label: z.string()
});
export type PluginConfigFieldOption = z.infer<typeof PluginConfigFieldOptionSchema>;

export const PluginConfigFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(["string", "text", "int", "float", "bool", "secret", "select", "list"]),
  hint: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
  required: z.boolean().optional(),
  options: z.array(PluginConfigFieldOptionSchema).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  group: z.string().optional()
});
export type PluginConfigField = z.infer<typeof PluginConfigFieldSchema>;

export const DynamicContractRefSchema = z.object({
  kind: z.enum(["perception_event", "cognition_protocol", "agent_capability", "expression_protocol"]),
  namespace: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive().safe()
});
export type DynamicContractRef = z.infer<typeof DynamicContractRefSchema>;

export const ExtensionContractsSchema = z.object({
  defines: z.array(DynamicContractRefSchema).optional(),
  consumes: z.array(DynamicContractRefSchema).optional()
});
export type ExtensionContracts = z.infer<typeof ExtensionContractsSchema>;

export const RuntimePluginDescriptorSchema = z.object({
  extension_id: z.string(),
  display_name: z.string(),
  description: z.string().optional(),
  version: z.string(),
  author: z.string(),
  tags: z.array(z.string()).optional(),
  carrier_kind: ExtensionCarrierKindSchema,
  facets: z.array(ExtensionFacetIdSchema),
  services: ExtensionServicesSchema.optional(),
  contracts: ExtensionContractsSchema.optional(),
  projections: z.array(CarrierProjectionSchema).optional(),
  origin: PluginOriginSchema,
  enabled: z.boolean(),
  permissions: ExtensionPermissionsSchema.optional(),
  config_fields: z.array(PluginConfigFieldSchema).optional(),
  config_schema: z.union([z.string(), z.record(z.unknown())]).optional(),
  module_urls: z.array(z.string()).optional(),
  missing_assets: z.array(z.string()).optional(),
  pages: z.array(ConsolePageSchema.omit({ entry_module: true, style_sheets: true }).extend({ entry_module_url: z.string().optional(), iframe_src_url: z.string().optional(), style_sheet_urls: z.array(z.string()).optional() })).optional(),
  ui_slots: z.array(RuntimeConsoleUiSlotSchema)
});
export type RuntimePluginDescriptor = z.infer<
  typeof RuntimePluginDescriptorSchema
>;

export const ConsoleContributionsSchema = z.object({
  pages: z.array(ConsolePageSchema).optional(),
  modules: z.array(z.string().min(1)).optional(),
  config_fields: z.array(PluginConfigFieldSchema).optional(),
  config_schema: z
    .union([z.string(), z.record(z.unknown())])
    .optional(),
  default_config_profiles: z.record(z.unknown()).optional(),
  ui_slots: z.array(ConsoleUiSlotContributionSchema).optional()
});
export type ConsoleContributions = z.infer<typeof ConsoleContributionsSchema>;

/** Carrier V: kernelbrand.extension.json for a native code plugin. */
export const KernelBrandExtensionManifestSchema = z.object({
  manifest_version: z.literal("2.0.0"),
  extension_id: z.string(),
  display_name: z.string(),
  description: z.string().optional(),
  version: z.string(),
  author: z.string(),
  homepage: z.string().optional(),
  tags: z.array(z.string()).optional(),
  carrier_kind: ExtensionCarrierKindSchema,
  default_enabled: z.boolean().optional(),
  facets: z.array(ExtensionFacetIdSchema).default([]),
  services: ExtensionServicesSchema.optional(),
  contracts: ExtensionContractsSchema.optional(),
  projections: z.array(CarrierProjectionSchema).optional(),
  values: z.record(z.unknown()).optional(),
  flows: z.record(z.array(ExtensionServiceRefSchema).min(1)).optional(),
  entry: z.string().optional(),
  permissions: ExtensionPermissionsSchema,
  console_contributions: ConsoleContributionsSchema.optional()
}).superRefine((manifest, ctx) => {
  const services = manifest.services;
  if (manifest.projections?.some(item => !manifest.facets.includes(item.facet))) {
    ctx.addIssue({ code: "custom", path: ["projections"], message: "Projection targets an undeclared facet" });
  }
  const hasContracts = Object.values(manifest.contracts ?? {}).some(entries => entries?.length);
  if (!manifest.facets.length && !Object.values(services ?? {}).some(entries => entries?.length) && !hasContracts) {
    ctx.addIssue({ code: "custom", path: ["facets"], message: "Declare a facet or a service" });
  }
  if (services?.defines?.some(ref => ref.owner !== manifest.extension_id)) {
    ctx.addIssue({ code: "custom", path: ["services", "defines"], message: "Only the owner can define a service contract" });
  }
  for (const edge of [...services?.requires ?? [], ...services?.optional ?? []]) {
    if (edge.facet && !manifest.facets.includes(edge.facet)) {
      ctx.addIssue({ code: "custom", path: ["services"], message: "Dependency targets an undeclared facet" });
    }
    const target = edge.service;
    if (target && (edge.facet || !services?.provides?.some(ref =>
      ref.owner === target.owner && ref.name === target.name && ref.version === target.version))) {
      ctx.addIssue({ code: "custom", path: ["services"], message: "Dependency must target a single declared service or facet" });
    }
  }
});
export type KernelBrandExtensionManifest = z.infer<typeof KernelBrandExtensionManifestSchema>;

export const CapabilityRiskSchema = z.enum([
  "read_only_safe",
  "low_read_and_scoped_write",
  "high_side_effect_privileged"
]);
export type CapabilityRisk = z.infer<typeof CapabilityRiskSchema>;

export const SkillInvocationPolicySchema = z.object({
  modelInvocable: z.boolean(),
  userInvocable: z.boolean()
});
export const SkillOriginTrustSchema = z.enum(["trusted_host", "trusted_workspace", "untrusted_workspace"]);
export const OpenSkillNameSchema = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const allowedSkillTools = z.union([z.array(z.string().min(1)), z.string().transform(value => value.trim().split(/\s+/u).filter(Boolean))]);

/** Carrier II accepts Agent Skills metadata and the original kernelbrand extensions. */
export const SkillMarkdownFrontmatterSchema = z.object({
  projections: z.array(CarrierProjectionSchema).optional(),
  name: OpenSkillNameSchema.optional(),
  skill_id: z.string().min(1).optional(),
  display_name: z.string().min(1).optional(),
  description: z.string().default(""),
  "when-to-use": z.string().optional(),
  when_to_use: z.string().optional(),
  "allowed-tools": allowedSkillTools.optional(),
  allowed_tools: allowedSkillTools.optional(),
  "disable-model-invocation": z.boolean().optional(),
  "user-invocable": z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  required_mcp_tools: z.array(z.string()).default([]),
  capability_risk: CapabilityRiskSchema.default("read_only_safe"),
  max_audience_scope: AudienceScopeSchema.default("only_owner"),
  in_character_demeanor: z.string().default(""),
  crystallize_as_episodic_memory: z.boolean().default(false),
  required_vault_secrets: z.array(z.string()).optional(),
  config_schema: z.record(z.unknown()).optional()
}).superRefine((record, context) => {
  if ((!record.skill_id || !record.display_name) && (!record.name || !record.description.trim())) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Expected name and description or skill_id and display_name" });
  }
  if (record["allowed-tools"] !== undefined && record.allowed_tools !== undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Specify only one allowed-tools spelling" });
  }
}).transform(record => ({
  ...record,
  skill_id: record.skill_id ?? `skill.${record.name!}`,
  display_name: record.display_name ?? record.name!,
  when_to_use: record.when_to_use ?? record["when-to-use"],
  allowed_tools: record.allowed_tools ?? record["allowed-tools"],
  invocation_policy: {
    modelInvocable: record["disable-model-invocation"] !== true,
    userInvocable: record["user-invocable"] !== false
  }
}));

export function assertSafeSkillFrontmatter(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected a YAML mapping");
  const pending: object[] = [value];
  while (pending.length) {
    const mapping = pending.pop()!;
    for (const [key, entry] of Object.entries(mapping)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new TypeError("Forbidden Skill YAML mapping key");
      }
      if (entry && typeof entry === "object") pending.push(entry);
    }
  }
}
export type SkillMarkdownFrontmatter = z.infer<
  typeof SkillMarkdownFrontmatterSchema
>;

export const ProtocolBridgeTransportSchema = z.enum([
  "mcp_stdio",
  "mcp_sse",
  "mcp_streamable_http",
  "protocol_v0_ws_inbound",
  "protocol_v0_ws_outbound",
  "openapi_webhook",
  "openai_compatible_api"
]);
export type ProtocolBridgeTransport = z.infer<
  typeof ProtocolBridgeTransportSchema
>;

/** Carrier III: a protocol, MCP, or webhook bridge configuration. */
export const ProtocolBridgeConfigSchema = z.object({
  bridge_id: z.string(),
  display_name: z.string(),
  facets: z.array(ExtensionFacetIdSchema).min(1),
  transport: ProtocolBridgeTransportSchema,
  endpoint_or_command: z.string(),
  capability_risk: CapabilityRiskSchema.optional(),
  required_vault_secrets: z.array(z.string()).optional(),
  config_schema: z.record(z.unknown()).optional()
});
export type ProtocolBridgeConfig = z.infer<typeof ProtocolBridgeConfigSchema>;

export const AttentionPriorityRuleSchema = z.object({
  match: z.record(z.unknown()),
  action: z.string().optional(),
  weight: z.number().optional()
});
export type AttentionPriorityRule = z.infer<typeof AttentionPriorityRuleSchema>;

export const CrossPluginTriggerSchema = z.object({
  rule_id: z.string(),
  when: z.object({
    source_channel: z.string(),
    semantic_event: z.string()
  }),
  if_condition: z.string(),
  then_actions: z.array(z.record(z.unknown()))
});
export type CrossPluginTrigger = z.infer<typeof CrossPluginTriggerSchema>;

/** Carrier IV: orchestration_rules.yaml. */
export const OrchestrationRulesSchema = z.object({
  attention_focus_arbitration: z.object({
    focus_hysteresis_window_ms: z.number(),
    priority_order: z.array(AttentionPriorityRuleSchema)
  }),
  proactive_routing_policy: z.object({
    never_broadcast_to_all_channels: z.literal(true),
    preferred_target_selection: z.array(z.string())
  }),
  cross_plugin_triggers: z.array(CrossPluginTriggerSchema)
});
export type OrchestrationRules = z.infer<typeof OrchestrationRulesSchema>;

const CustomBlackboardSlotIdSchema = z
  .string()
  .regex(/^slot\.custom(?:_organs)?\..+$/);

export const BlackboardSlotIdSchema = z.union([
  z.enum([
    "slot.tier0_safety_invariants",
    "slot.tier1_core_dna",
    "slot.tier2_narrative_self",
    "slot.embodiment_and_sensory_buckets",
    "slot.continuous_state_dynamics",
    "slot.recalled_memories_and_rag",
    "slot.prospective_commitments_and_tasks",
    "slot.reference_context_triggered"
  ]),
  CustomBlackboardSlotIdSchema
]);
export type BlackboardSlotId = z.infer<typeof BlackboardSlotIdSchema>;

export const BlackboardSlotPolicySchema = z.object({
  slot_id: BlackboardSlotIdSchema,
  max_tokens: z.number(),
  salience_threshold: z.number(),
  locked: z.boolean().optional()
});
export type BlackboardSlotPolicy = z.infer<typeof BlackboardSlotPolicySchema>;

export const BlackboardPresetSchema = z.object({
  max_total_tokens: z.number(),
  slots: z.array(BlackboardSlotPolicySchema)
});
export type BlackboardPreset = z.infer<typeof BlackboardPresetSchema>;

/** Carrier IV: blackboard_policy.yaml. */
export const BlackboardPolicySchema = z.object({
  active_preset: z.string(),
  presets: z.record(BlackboardPresetSchema)
});
export type BlackboardPolicy = z.infer<typeof BlackboardPolicySchema>;

export const OntologicalContractSchema = z.enum([
  "poetic_cyber_life",
  "strict_rp",
  "transparent_ai"
]);
export type OntologicalContract = z.infer<typeof OntologicalContractSchema>;

export const ThemeColorPresetSchema = z.union([
  z.enum(["sakura-pink", "astral-blue", "cyber-emerald"]),
  z.literal("cerasus-pink").transform(() => "sakura-pink" as const)
]);
export type ThemeColorPreset = z.infer<typeof ThemeColorPresetSchema>;

export const VoiceSignatureSchema = z.object({
  signature_phrases: z.array(z.string()).default([]),
  pronouns: z.object({ self: z.string(), owner: z.string() }),
  target_sentence_length: z.enum(["short", "medium", "expressive"]),
  forbidden_corporate_phrases: z.array(z.string())
});
export type VoiceSignature = z.infer<typeof VoiceSignatureSchema>;

export const CircadianScheduleSchema = z.object({
  anchors: z.array(z.object({ hour: z.number(), energy: z.number() })),
  dnd_start_hour: z.number(),
  dnd_end_hour: z.number()
});
export type CircadianSchedule = z.infer<typeof CircadianScheduleSchema>;

export const ProactivityPolicySchema = z.object({
  daily_max_initiations: z.number(),
  backoff_multiplier: z.number(),
  min_interruptibility_threshold: z.number()
});
export type ProactivityPolicy = z.infer<typeof ProactivityPolicySchema>;

/** Carrier I: identity.yaml. */
export const IdentityYamlSchema = z.object({
  instance_id: z.string(),
  display_name: z.string(),
  theme_color_preset: ThemeColorPresetSchema.optional(),
  ontological_contract: OntologicalContractSchema,
  core_values: z.array(z.string()),
  in_character_refusal_posture: z.string(),
  voice_signature: VoiceSignatureSchema,
  circadian_schedule: CircadianScheduleSchema,
  proactivity_policy: ProactivityPolicySchema
});
export type IdentityYaml = z.infer<typeof IdentityYamlSchema>;

export const ReferenceBookEntrySchema = z.object({
  entry_id: z.string(),
  keys: z.array(z.string()),
  secondary_keys: z.array(z.string()).optional(),
  content: z.string(),
  recursive_depth: z.number(),
  priority: z.number(),
  max_token_budget: z.number(),
  enabled: z.boolean()
});
export type ReferenceBookEntry = z.infer<typeof ReferenceBookEntrySchema>;

/** Carrier I: reference_book.yaml (generalized keyword-triggered context book). */
export const ReferenceBookYamlSchema = z.object({
  book_id: z.string(),
  title: z.string(),
  entries: z.array(ReferenceBookEntrySchema)
});
export type ReferenceBookYaml = z.infer<typeof ReferenceBookYamlSchema>;

export const MilestoneCategorySchema = z.enum([
  "temporal_anniversary",
  "trust_breakthrough",
  "joint_agency_achievement",
  "story_event"
]);
export type MilestoneCategory = z.infer<typeof MilestoneCategorySchema>;

export const PositiveMilestoneRewardsSchema = z.object({
  unlocked_nickname: z.string().optional(),
  new_voice_exemplar: z.string().optional(),
  prospective_greeting: z.string().optional()
});
export type PositiveMilestoneRewards = z.infer<
  typeof PositiveMilestoneRewardsSchema
>;

export const MilestoneRuleSchema = z.object({
  milestone_id: z.string(),
  title: z.string(),
  category: MilestoneCategorySchema,
  condition_expr: z.string(),
  positive_rewards: PositiveMilestoneRewardsSchema
});
export type MilestoneRule = z.infer<typeof MilestoneRuleSchema>;

/** Carrier I: milestones_and_rituals.yaml. */
export const MilestonesAndRitualsYamlSchema = z.object({
  rules: z.array(MilestoneRuleSchema)
});
export type MilestonesAndRitualsYaml = z.infer<
  typeof MilestonesAndRitualsYamlSchema
>;

export const ScenarioRollbackModeSchema = z.enum([
  "silent_hard",
  "meta_reconciled",
  "dream_bridge"
]);
export type ScenarioRollbackMode = z.infer<typeof ScenarioRollbackModeSchema>;

/** The declarative perception shape used by a .scenario.yaml test step. */
export const ScenarioPerceptionInjectionSchema = z.object({
  channel_id: z.string(),
  venue_type: VenueTypeSchema,
  audience_scope: AudienceScopeSchema,
  actor_principal: z.string(),
  modality: SensorModalitySchema,
  summary_text: z.string()
});
export type ScenarioPerceptionInjection = z.infer<
  typeof ScenarioPerceptionInjectionSchema
>;

export const ScenarioStepSchema = z.object({
  step: z.number(),
  name: z.string(),
  inject_perception: ScenarioPerceptionInjectionSchema.optional(),
  virtual_clock_advance: z
    .object({
      duration: z.string(),
      mode: z.enum(["active_unattended", "hibernation"])
    })
    .optional(),
  create_snapshot: z.string().optional(),
  rollback_to_snapshot: z
    .object({
      snapshot_id: z.string(),
      mode: ScenarioRollbackModeSchema
    })
    .optional(),
  assertions: z.array(z.string())
});
export type ScenarioStep = z.infer<typeof ScenarioStepSchema>;

/** Carrier I: .scenario.yaml. */
export const ScenarioPlaybookSchema = z.object({
  scenario_id: z.string(),
  description: z.string(),
  initial_instance_snapshot: z.string(),
  target_instance_mode: z.literal("sandbox_fork"),
  ablation_matrix_runs: z.array(
    z.object({ run_name: z.string(), disabled_organs: z.array(z.string()) })
  ),
  steps: z.array(ScenarioStepSchema)
});
export type ScenarioPlaybook = z.infer<typeof ScenarioPlaybookSchema>;

export const ScopedCapabilityTokenSchema = z.object({
  token_id: z.string(),
  allowed_channel_id_prefix: z.string(),
  enforced_venue_type: VenueTypeSchema,
  max_audience_privacy_ceiling: AudienceScopeSchema,
  can_authenticate_owner_principal: z.boolean(),
  allowed_actuators: z.array(z.string()),
  issued_at_ms: z.number(),
  signature: z.string().optional()
});
export type ScopedCapabilityToken = z.infer<typeof ScopedCapabilityTokenSchema>;

export const ExtensionLifecycleStatusSchema = z.enum([
  "announced",
  "config_needed",
  "configured",
  "active",
  "disabled",
  "waiting_dependencies",
  "faulted_isolated"
]);
export type ExtensionLifecycleStatus = z.infer<typeof ExtensionLifecycleStatusSchema>;

export const ExtensionPersistentStateSchema = z.object({
  extension_id: z.string(),
  carrier_kind: ExtensionCarrierKindSchema,
  facets: z.array(ExtensionFacetIdSchema),
  enabled: z.boolean(),
  status: ExtensionLifecycleStatusSchema,
  missing_config_keys: z.array(z.string()).optional(),
  active_profile: z.string().optional(),
  config_values: z.record(z.unknown()),
  permission_overrides: ExtensionPermissionsSchema,
  bound_vault_secrets: z.record(z.string()),
  last_error: z.string().optional()
});
export type ExtensionPersistentState = z.infer<
  typeof ExtensionPersistentStateSchema
>;

export const ExtensionsStateJsonSchema = z.object({
  schema_version: z.literal("1.0.0"),
  extensions: z.record(ExtensionPersistentStateSchema)
});
export type ExtensionsStateJson = z.infer<typeof ExtensionsStateJsonSchema>;
