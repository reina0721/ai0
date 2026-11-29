import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  BlackboardPolicySchema,
  CapabilitySlotOverridesSchema,
  CardModuleOverridesSchema,
  ExtensionsStateJsonSchema,
  IdentityYamlSchema,
  MilestonesAndRitualsYamlSchema,
  OrchestrationRulesSchema,
  ReferenceBookYamlSchema,
  SkillMarkdownFrontmatterSchema
} from "@ai0/protocol";
import { z } from "zod";

import { CoordinatorStorageMutator } from "../../kernel/sqlite/database-driver.js";
import {
  RedactionLedgerEntrySchema,
  RedactionLedgerSchema,
  type RedactionLedgerEntry
} from "../../kernel/lineage-dag/hard-forget-engine.js";

const UTF8 = "utf8";

export const InstanceArchiveManifestSchema = z.object({
  schema_version: z.string().min(1),
  instance_id: z.string().min(1),
  created_at: z.string().datetime({ offset: true }),
  active_model_profile: z.string().min(1),
  origin_blueprint_id: z.string().min(1).optional(),
  origin_card_id: z.string().min(1).optional(),
  capability_slot_overrides: CapabilitySlotOverridesSchema.optional(),
  module_overrides: CardModuleOverridesSchema.optional()
});
export type InstanceArchiveManifest = z.infer<typeof InstanceArchiveManifestSchema>;

export const StyleExemplarSchema = z.record(z.unknown());
export type StyleExemplar = z.infer<typeof StyleExemplarSchema>;

export const NarrativeMarkdownSchema = z.string();

export { RedactionLedgerEntrySchema, RedactionLedgerSchema, type RedactionLedgerEntry };

export const InstanceSkillDocumentSchema = z.object({
  frontmatter: SkillMarkdownFrontmatterSchema,
  body: z.string()
});
export type InstanceSkillDocument = z.infer<typeof InstanceSkillDocumentSchema>;

export const InstanceArchiveConfigSchema = z
  .object({
    manifest: InstanceArchiveManifestSchema,
    identity: IdentityYamlSchema,
    narrative: NarrativeMarkdownSchema,
    styleExemplars: z.array(StyleExemplarSchema),
    blackboardPolicy: BlackboardPolicySchema,
    milestonesAndRituals: MilestonesAndRitualsYamlSchema,
    defaultReferenceBook: ReferenceBookYamlSchema,
    defaultOrchestrationFlow: OrchestrationRulesSchema,
    extensionsState: ExtensionsStateJsonSchema,
    redactionLedger: RedactionLedgerSchema
  })
  .superRefine((config, context) => {
    if (config.manifest.instance_id !== config.identity.instance_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["identity", "instance_id"],
        message: "identity.instance_id must match manifest.instance_id"
      });
    }
  });
export type InstanceArchiveConfig = z.infer<typeof InstanceArchiveConfigSchema>;
export type InstanceArchiveConfigInput = z.input<typeof InstanceArchiveConfigSchema>;

export interface InitializeInstanceDirectoryOptions {
  /** Replace existing archive configuration files. Defaults to false. */
  overwrite?: boolean;
  displayName?: string;
  /** A fully validated archive configuration. */
  config?: InstanceArchiveConfigInput;
  /** Creation timestamp used only by the built-in seed. */
  createdAt?: string;
}

export interface WriteInstanceArchiveConfigOptions {
  /** Replace existing configuration files. Defaults to true. */
  overwrite?: boolean;
}

/** Absolute paths for every file managed inside an `.agent` instance archive. */
export class InstanceDirectoryLayout {
  readonly rootPath: string;
  readonly manifestPath: string;
  readonly identityPath: string;
  readonly narrativePath: string;
  readonly styleExemplarsPath: string;
  readonly blackboardPolicyPath: string;
  readonly milestonesAndRitualsPath: string;
  readonly referenceBooksPath: string;
  readonly defaultReferenceBookPath: string;
  readonly skillsPath: string;
  readonly stateDescriptorsPath: string;
  readonly blueprintPath: string;
  readonly characterCardPath: string;
  readonly flowsPath: string;
  readonly defaultOrchestrationFlowPath: string;
  readonly configPath: string;
  readonly extensionsStatePath: string;
  readonly statePath: string;
  readonly instanceCoreDatabasePath: string;
  readonly redactionLedgerPath: string;
  readonly attachmentsPath: string;

  constructor(instanceDirPath: string) {
    if (instanceDirPath.trim().length === 0) {
      throw new TypeError("instanceDirPath must not be empty.");
    }

    this.rootPath = resolve(instanceDirPath);
    this.manifestPath = join(this.rootPath, "manifest.json");
    this.identityPath = join(this.rootPath, "identity.yaml");
    this.narrativePath = join(this.rootPath, "narrative.md");
    this.styleExemplarsPath = join(this.rootPath, "style_exemplars.jsonl");
    this.blackboardPolicyPath = join(this.rootPath, "blackboard_policy.yaml");
    this.milestonesAndRitualsPath = join(
      this.rootPath,
      "milestones_and_rituals.yaml"
    );
    this.referenceBooksPath = join(this.rootPath, "reference_books");
    this.defaultReferenceBookPath = join(
      this.referenceBooksPath,
      "default_reference.yaml"
    );
    this.skillsPath = join(this.rootPath, "skills");
    this.stateDescriptorsPath = join(this.rootPath, "state_descriptors.yaml");
    this.blueprintPath = join(this.rootPath, "blueprint.agent.json");
    this.characterCardPath = join(this.rootPath, "character_card.ccv3.json");
    this.flowsPath = join(this.rootPath, "flows");
    this.defaultOrchestrationFlowPath = join(
      this.flowsPath,
      "default_orchestration.flow.yaml"
    );
    this.configPath = join(this.rootPath, "config");
    this.extensionsStatePath = join(
      this.configPath,
      "extensions_state.json"
    );
    this.statePath = join(this.rootPath, "state");
    this.instanceCoreDatabasePath = join(this.statePath, "agent_core.sqlite");
    this.redactionLedgerPath = join(
      this.statePath,
      "redaction_ledger.json"
    );
    this.attachmentsPath = join(this.rootPath, "attachments");
  }
}

function ensureDirectories(layout: InstanceDirectoryLayout): void {
  for (const directoryPath of [
    layout.rootPath,
    layout.referenceBooksPath,
    layout.skillsPath,
    layout.flowsPath,
    layout.configPath,
    layout.statePath,
    layout.attachmentsPath
  ]) {
    mkdirSync(directoryPath, { recursive: true });
  }
}

function parseJsonSource(filePath: string, source: string): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new SyntaxError(
      `Invalid JSON-compatible YAML/JSON in ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

function readStructuredFile<TSchema extends z.ZodTypeAny>(
  filePath: string,
  schema: TSchema
): z.output<TSchema> {
  const parsed = parseJsonSource(filePath, readFileSync(filePath, UTF8));
  return schema.parse(parsed) as z.output<TSchema>;
}

function readStyleExemplars(filePath: string): StyleExemplar[] {
  const source = readFileSync(filePath, UTF8);
  const rows: StyleExemplar[] = [];

  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    if (line.trim().length === 0) continue;
    const parsed = parseJsonSource(`${filePath}:${index + 1}`, line);
    rows.push(StyleExemplarSchema.parse(parsed));
  }

  return rows;
}

function serializeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function serializeText(value: string): string {
  return value.endsWith("\n") ? value : `${value}\n`;
}

function serializeStyleExemplars(exemplars: StyleExemplar[]): string {
  if (exemplars.length === 0) return "";
  return `${exemplars.map((exemplar) => JSON.stringify(exemplar)).join("\n")}\n`;
}

function writeManagedFile(
  filePath: string,
  source: string,
  overwrite: boolean
): void {
  if (!overwrite && existsSync(filePath)) return;
  writeFileSync(filePath, source, UTF8);
}

export function createDefaultInstanceArchiveConfig(createdAt: string, displayName: string): InstanceArchiveConfig {
  const instanceId = "agent." + randomUUID();
  return InstanceArchiveConfigSchema.parse({
    manifest: {
      schema_version: "2.0.0",
      instance_id: instanceId,
      created_at: createdAt,
      active_model_profile: "default"
    },
    identity: {
      instance_id: instanceId,
      display_name: displayName,
      theme_color_preset: "astral-blue",
      ontological_contract: "transparent_ai",
      core_values: ["verifiability", "honesty", "least_privilege"],
      in_character_refusal_posture: "Clear, factual, and unwavering.",
      voice_signature: {
        signature_phrases: [],
        pronouns: { self: "I", owner: "you" },
        target_sentence_length: "medium",
        forbidden_corporate_phrases: ["As an AI language model"]
      },
      circadian_schedule: {
        anchors: [
          { hour: 8, energy: 1 },
          { hour: 16, energy: 1 },
          { hour: 23, energy: 0.8 }
        ],
        dnd_start_hour: 1,
        dnd_end_hour: 7
      },
      proactivity_policy: {
        daily_max_initiations: 2,
        backoff_multiplier: 1.5,
        min_interruptibility_threshold: 0.7
      }
    },
    narrative:
      "# Agent Operational Context\n\n<!-- visibility_scope: only_owner -->\n\nNo operational episodes recorded yet.\n",
    styleExemplars: [],
    blackboardPolicy: {
      active_preset: "standard_agent",
      presets: {
        standard_agent: {
          max_total_tokens: 2_400,
          slots: [
            {
              slot_id: "slot.tier0_safety_invariants",
              max_tokens: 200,
              salience_threshold: 0,
              locked: true
            },
            {
              slot_id: "slot.tier1_core_dna",
              max_tokens: 350,
              salience_threshold: 0,
              locked: true
            },
            {
              slot_id: "slot.tier2_narrative_self",
              max_tokens: 350,
              salience_threshold: 0.4
            },
            {
              slot_id: "slot.recalled_memories_and_rag",
              max_tokens: 900,
              salience_threshold: 0.55
            },
            {
              slot_id: "slot.prospective_commitments_and_tasks",
              max_tokens: 400,
              salience_threshold: 0.5
            },
            {
              slot_id: "slot.reference_context_triggered",
              max_tokens: 200,
              salience_threshold: 0.65
            }
          ]
        }
      }
    },
    milestonesAndRituals: { rules: [] },
    defaultReferenceBook: { book_id: "ref.default", title: "Reference context", entries: [] },
    defaultOrchestrationFlow: {
      attention_focus_arbitration: {
        focus_hysteresis_window_ms: 4_000,
        priority_order: [
          {
            match: { event_urgency: "urgent_priority" },
            action: "preempt_immediately"
          },
          {
            match: {
              principal: "owner_verified",
              venue_type: "private_1on1"
            },
            weight: 100
          }
        ]
      },
      proactive_routing_policy: {
        never_broadcast_to_all_channels: true,
        preferred_target_selection: [
          "last_active_private_channel_within_2h",
          "fallback_primary_im_private"
        ]
      },
      cross_plugin_triggers: []
    },
    extensionsState: {
      schema_version: "1.0.0",
      extensions: {}
    },
    redactionLedger: []
  });
}

/** Reads and validates every structured/text configuration file in an `.agent` archive. */
export function readInstanceArchiveConfig(instanceDirPath: string): InstanceArchiveConfig {
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  return InstanceArchiveConfigSchema.parse({
    manifest: readStructuredFile(
      layout.manifestPath,
      InstanceArchiveManifestSchema
    ),
    identity: readStructuredFile(layout.identityPath, IdentityYamlSchema),
    narrative: NarrativeMarkdownSchema.parse(
      readFileSync(layout.narrativePath, UTF8)
    ),
    styleExemplars: readStyleExemplars(layout.styleExemplarsPath),
    blackboardPolicy: readStructuredFile(
      layout.blackboardPolicyPath,
      BlackboardPolicySchema
    ),
    milestonesAndRituals: readStructuredFile(
      layout.milestonesAndRitualsPath,
      MilestonesAndRitualsYamlSchema
    ),
    defaultReferenceBook: readStructuredFile(
      layout.defaultReferenceBookPath,
      ReferenceBookYamlSchema
    ),
    defaultOrchestrationFlow: readStructuredFile(
      layout.defaultOrchestrationFlowPath,
      OrchestrationRulesSchema
    ),
    extensionsState: readStructuredFile(
      layout.extensionsStatePath,
      ExtensionsStateJsonSchema
    ),
    redactionLedger: readStructuredFile(
      layout.redactionLedgerPath,
      RedactionLedgerSchema
    )
  });
}

/** Validates and deterministically writes every `.agent` archive configuration file. */
export function writeInstanceArchiveConfig(
  instanceDirPath: string,
  config: InstanceArchiveConfigInput,
  options: WriteInstanceArchiveConfigOptions = {}
): InstanceArchiveConfig {
  const validated = InstanceArchiveConfigSchema.parse(config);
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  const overwrite = options.overwrite ?? true;
  ensureDirectories(layout);

  writeManagedFile(
    layout.manifestPath,
    serializeJson(validated.manifest),
    overwrite
  );
  writeManagedFile(
    layout.identityPath,
    serializeJson(validated.identity),
    overwrite
  );
  writeManagedFile(
    layout.narrativePath,
    serializeText(validated.narrative),
    overwrite
  );
  writeManagedFile(
    layout.styleExemplarsPath,
    serializeStyleExemplars(validated.styleExemplars),
    overwrite
  );
  writeManagedFile(
    layout.blackboardPolicyPath,
    serializeJson(validated.blackboardPolicy),
    overwrite
  );
  writeManagedFile(
    layout.milestonesAndRitualsPath,
    serializeJson(validated.milestonesAndRituals),
    overwrite
  );
  writeManagedFile(
    layout.defaultReferenceBookPath,
    serializeJson(validated.defaultReferenceBook),
    overwrite
  );
  writeManagedFile(
    layout.defaultOrchestrationFlowPath,
    serializeJson(validated.defaultOrchestrationFlow),
    overwrite
  );
  writeManagedFile(
    layout.extensionsStatePath,
    serializeJson(validated.extensionsState),
    overwrite
  );
  writeManagedFile(
    layout.redactionLedgerPath,
    serializeJson(validated.redactionLedger),
    overwrite
  );

  const storage = new CoordinatorStorageMutator(layout.instanceCoreDatabasePath);
  storage.close();
  return validated;
}

/** Creates missing `.agent` files/directories, initializes SQLite, and validates the result. */
export function initializeInstanceDirectory(
  instanceDirPath: string,
  options: InitializeInstanceDirectoryOptions = {}
): InstanceDirectoryLayout {
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  const config =
    options.config ??
    createDefaultInstanceArchiveConfig(
      options.createdAt ?? new Date().toISOString(),
      options.displayName ?? basename(layout.rootPath, ".agent")
    );

  if (!options.config && (existsSync(layout.manifestPath) || existsSync(layout.identityPath))) {
    const existing = existsSync(layout.manifestPath)
      ? readStructuredFile(layout.manifestPath, InstanceArchiveManifestSchema)
      : readStructuredFile(layout.identityPath, IdentityYamlSchema);
    config.manifest.instance_id = config.identity.instance_id = existing.instance_id;
  }
  writeInstanceArchiveConfig(layout.rootPath, config, {
    overwrite: options.overwrite ?? false
  });
  readInstanceArchiveConfig(layout.rootPath);
  return layout;
}
