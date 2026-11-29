import { z } from "zod";
import { ContinuousStateDescriptorSchema } from "../cognition/index.js";
import { BodyAnchorDescriptorSchema } from "../perception/index.js";
import { CharacterCardV3Schema, type CharacterCardV3 } from "../character-card-v3/index.js";

export const CapabilitySelectionModeSchema = z.enum(["Inherit", "Override"]);
export type CapabilitySelectionMode = z.infer<typeof CapabilitySelectionModeSchema>;

export const CapabilitySlotSelectionSchema = z.object({
  mode: CapabilitySelectionModeSchema,
  sourceId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  voiceId: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional()
});
export type CapabilitySlotSelection = z.infer<typeof CapabilitySlotSelectionSchema>;

/**
 * Open capability slot map (distilled from AIRI's module override resolver, generalized beyond fixed 3 slots):
 * Supports arbitrary capability roles such as "reasoning", "fast", "coding", "vision", "embedding", "stt", "tts".
 */
export const CapabilitySlotOverridesSchema = z.record(z.string().min(1), CapabilitySlotSelectionSchema);
export type CapabilitySlotOverrides = z.infer<typeof CapabilitySlotOverridesSchema>;

export interface ResolvedCapabilityBinding {
  readonly sourceId?: string;
  readonly modelId?: string;
  readonly voiceId?: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

/**
 * Pure, side-effect-free per-turn/per-instance capability slot resolver (distilled from AIRI ADR 2026-11-11).
 * Never mutates host global defaults; resolves Inherit vs Override deterministically.
 */
export function resolveCapabilitySlots(
  hostDefaults: Readonly<Record<string, ResolvedCapabilityBinding>>,
  overrides?: CapabilitySlotOverrides
): Record<string, ResolvedCapabilityBinding> {
  const keys = new Set<string>([...Object.keys(hostDefaults), ...Object.keys(overrides ?? {})]);
  const resolved: Record<string, ResolvedCapabilityBinding> = {};
  for (const slot of keys) {
    const fallback = hostDefaults[slot] ?? {};
    const override = overrides?.[slot];
    if (!override || override.mode === "Inherit" || override.sourceId === "speech-noop") {
      resolved[slot] = { ...fallback };
      continue;
    }
    const sourceId = override.sourceId ?? fallback.sourceId;
    const modelId = override.modelId ?? (sourceId === fallback.sourceId ? fallback.modelId : undefined);
    const voiceId =
      override.voiceId ??
      (sourceId === fallback.sourceId && modelId === fallback.modelId ? fallback.voiceId : undefined);
    resolved[slot] = {
      ...(sourceId ? { sourceId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(voiceId ? { voiceId } : {}),
      ...(override.options || fallback.options
        ? { options: { ...(fallback.options ?? {}), ...(override.options ?? {}) } }
        : {})
    };
  }
  return resolved;
}

/**
 * Clean-Slate V2 Universal Static Agent Blueprint (`agent_blueprint_v1`).
 * Neutral across coding agents, research agents, embodied robots, and optional digital companions.
 */
export const AgentBlueprintV1Schema = z.object({
  spec: z.literal("agent_blueprint_v1"),
  spec_version: z.literal("1.0"),
  blueprint_id: z.string().trim().min(1),
  display_name: z.string().trim().min(1),
  description: z.string().default(""),
  system_instructions: z.string().default(""),
  post_history_instructions: z.string().default(""),
  opening_utterance: z.string().default(""),
  alternate_openings: z.array(z.string()).default([]),
  default_skill_ids: z.array(z.string()).default([]),
  default_tool_allowlist: z.array(z.string()).optional(),
  capability_slot_overrides: CapabilitySlotOverridesSchema.default({}),
  state_descriptors: z.array(ContinuousStateDescriptorSchema).default([]),
  embodiment_anchors: z.array(BodyAnchorDescriptorSchema).default([]),
  tags: z.array(z.string()).default([]),
  author: z.string().default(""),
  version: z.string().default("1.0.0"),
  extensions: z.record(z.string(), z.unknown()).default({})
});
export type AgentBlueprintV1 = z.infer<typeof AgentBlueprintV1Schema>;

/**
 * Lossless pure adapter from Character Card V3 (`chara_card_v3`) into `AgentBlueprintV1`.
 * Preserves unknown `extensions.<namespace>` fields inside `extensions.ccv3_raw` for round-trip export.
 */
export function blueprintFromCharacterCardV3(
  rawCard: CharacterCardV3,
  blueprintId?: string
): AgentBlueprintV1 {
  const card = CharacterCardV3Schema.parse(structuredClone(rawCard));
  const id =
    blueprintId ??
    `bp_${card.data.name.toLowerCase().replace(/[^a-z0-9_-]+/giu, "_").replace(/^_+|_+$/gu, "") || "imported"}`;
  const ai0Ext =
    typeof card.data.extensions?.["ai0.blueprint.v1"] === "object" && card.data.extensions["ai0.blueprint.v1"] !== null
      ? (card.data.extensions["ai0.blueprint.v1"] as Record<string, unknown>)
      : undefined;
  const slotOverrides = ai0Ext?.capability_slot_overrides
    ? CapabilitySlotOverridesSchema.parse(ai0Ext.capability_slot_overrides)
    : {};
  const stateDescriptors = Array.isArray(ai0Ext?.state_descriptors)
    ? ai0Ext.state_descriptors.map((d) => ContinuousStateDescriptorSchema.parse(d))
    : [];
  const instructionParts = [card.data.system_prompt, card.data.personality, card.data.scenario]
    .map((part) => part.trim())
    .filter(Boolean);

  return AgentBlueprintV1Schema.parse({
    spec: "agent_blueprint_v1",
    spec_version: "1.0",
    blueprint_id: id,
    display_name: card.data.name,
    description: card.data.description,
    system_instructions: instructionParts.join("\n\n"),
    post_history_instructions: card.data.post_history_instructions,
    opening_utterance: card.data.first_mes,
    alternate_openings: card.data.alternate_greetings,
    capability_slot_overrides: slotOverrides,
    state_descriptors: stateDescriptors,
    tags: card.data.tags,
    author: card.data.creator,
    version: card.data.character_version || "1.0.0",
    extensions: {
      ...structuredClone(card.data.extensions),
      ...(card.data.character_book ? { character_book: structuredClone(card.data.character_book) } : {}),
      ccv3_fields: {
        personality: card.data.personality,
        scenario: card.data.scenario,
        mes_example: card.data.mes_example,
        creator_notes: card.data.creator_notes,
        system_prompt: card.data.system_prompt,
        character_version: card.data.character_version
      }
    }
  });
}

export function blueprintToCharacterCardV3(blueprintInput: AgentBlueprintV1): CharacterCardV3 {
  const bp = AgentBlueprintV1Schema.parse(structuredClone(blueprintInput));
  const rawExtensions = structuredClone(bp.extensions);
  const ccv3Fields =
    typeof rawExtensions.ccv3_fields === "object" && rawExtensions.ccv3_fields !== null
      ? (rawExtensions.ccv3_fields as Record<string, string>)
      : {};
  const characterBook = rawExtensions.character_book;
  delete rawExtensions.ccv3_fields;
  delete rawExtensions.character_book;

  if (Object.keys(bp.capability_slot_overrides).length > 0 || bp.state_descriptors.length > 0) {
    rawExtensions["ai0.blueprint.v1"] = {
      capability_slot_overrides: bp.capability_slot_overrides,
      state_descriptors: bp.state_descriptors
    };
  }

  return CharacterCardV3Schema.parse({
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      name: bp.display_name,
      description: bp.description,
      personality: ccv3Fields.personality ?? "",
      scenario: ccv3Fields.scenario ?? "",
      first_mes: bp.opening_utterance,
      mes_example: ccv3Fields.mes_example ?? "",
      creator_notes: ccv3Fields.creator_notes ?? "",
      system_prompt: ccv3Fields.system_prompt ?? bp.system_instructions,
      post_history_instructions: bp.post_history_instructions,
      alternate_greetings: bp.alternate_openings,
      tags: bp.tags,
      creator: bp.author,
      character_version: ccv3Fields.character_version ?? bp.version,
      ...(characterBook ? { character_book: characterBook } : {}),
      extensions: rawExtensions
    }
  });
}
