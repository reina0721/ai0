import { z } from "zod";
import { ContinuousStateDescriptorSchema } from "../cognition/index.js";
import { BodyAnchorDescriptorSchema } from "../perception/index.js";

export const CapabilitySelectionModeSchema = z.enum(["Inherit", "Override"]);
export type CapabilitySelectionMode = z.infer<typeof CapabilitySelectionModeSchema>;

export const CapabilitySlotSelectionSchema = z.object({
  mode: CapabilitySelectionModeSchema,
  modelInstanceId: z.string().min(1).optional(),
  voiceId: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional()
}).strict().refine(slot => slot.mode === "Inherit" || Boolean(slot.modelInstanceId), "Override requires a model instance");
export type CapabilitySlotSelection = z.infer<typeof CapabilitySlotSelectionSchema>;

/**
 * Open capability slot map (distilled from AIRI's module override resolver, generalized beyond fixed 3 slots):
 * Supports arbitrary capability roles such as "reasoning", "fast", "coding", "vision", "embedding", "stt", "tts".
 */
export const CapabilitySlotOverridesSchema = z.record(z.string().min(1), CapabilitySlotSelectionSchema);
export type CapabilitySlotOverrides = z.infer<typeof CapabilitySlotOverridesSchema>;

export interface ResolvedCapabilityBinding {
  readonly modelInstanceId?: string;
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
    if (!override || override.mode === "Inherit") {
      resolved[slot] = { ...fallback };
      continue;
    }
    const modelInstanceId = override.modelInstanceId;
    const voiceId = override.voiceId ?? (modelInstanceId === fallback.modelInstanceId ? fallback.voiceId : undefined);
    resolved[slot] = {
      modelInstanceId,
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
