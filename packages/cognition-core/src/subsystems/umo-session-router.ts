import type {
  AgentConfigProfile,
  AudienceScope,
  InstanceProfileAndCapabilitiesConfig,
  ModelSlotBinding,
  ResolvedSessionRoute,
  UmoRoutingRule,
  VenueType
} from "@ai0/protocol";
import type { BrainRegionModelConfig } from "../kernel/brain-region-router.js";
import type { StandardComputeRegion } from "./compute-qos-router.js";

export interface UmoResolutionInput {
  readonly channelId: string;
  readonly venueType: VenueType;
  readonly sessionKey: string;
  /** Maximum privacy audience permitted by the transport/token attestation. */
  readonly maxAudienceCeiling: AudienceScope;
  readonly config: InstanceProfileAndCapabilitiesConfig;
}

export interface UmoResolutionOutput {
  readonly route: ResolvedSessionRoute;
  readonly profile: AgentConfigProfile;
  readonly matchedRule?: UmoRoutingRule;
  readonly regionBindings: Readonly<Record<StandardComputeRegion, { primary: ModelSlotBinding; fallback: ModelSlotBinding }>>;
}

function audienceRank(scope: AudienceScope): number {
  if (scope === "only_owner") return 2;
  if (scope === "public_all") return 0;
  return 1;
}

function clampAudienceScope(
  desired: AudienceScope,
  ceiling: AudienceScope
): { scope: AudienceScope; downgraded: boolean } {
  const desiredRank = audienceRank(desired);
  const ceilingRank = audienceRank(ceiling);
  if (desiredRank > ceilingRank) {
    return { scope: ceiling, downgraded: true };
  }
  if (desiredRank === 1 && ceilingRank === 1) {
    return { scope: ceiling, downgraded: false };
  }
  return { scope: desired, downgraded: false };
}

export function formatUmo(channelId: string, venueType: string, sessionKey: string): string {
  const norm = (value: string, fallback: string) => value.trim() || fallback;
  return `${norm(channelId, "channel.default")}:${norm(venueType, "private_1on1")}:${norm(sessionKey, "default")}`;
}

function matchSegment(pattern: string, actual: string): boolean {
  if (pattern === "*" || pattern === "") return true;
  if (!pattern.includes("*")) return pattern === actual;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`, "u").test(actual);
}

export function matchesUmoPattern(pattern: string, umo: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed === "*" || trimmed === "*:*:*" || trimmed === "::") return true;
  if (trimmed === umo) return true;

  const pParts = trimmed.split(":");
  const uParts = umo.split(":");
  if (pParts.length === 3 && uParts.length >= 3) {
    const actualSession = uParts.slice(2).join(":");
    return (
      matchSegment(pParts[0]!, uParts[0]!) &&
      matchSegment(pParts[1]!, uParts[1]!) &&
      matchSegment(pParts[2]!, actualSession)
    );
  }
  return matchSegment(trimmed, umo);
}

function patternSpecificity(pattern: string): number {
  return pattern
    .split(":")
    .filter((segment) => segment.length > 0 && segment !== "*")
    .reduce((score, segment) => score + (segment.includes("*") ? 1 : 3), 0);
}

export function buildRegionBindingsFromProfile(
  profile: AgentConfigProfile
): Readonly<Record<StandardComputeRegion, { primary: ModelSlotBinding; fallback: ModelSlotBinding }>> {
  const primary = profile.primaryChat;
  const fallback = profile.computeRegionOverrides.fallbackChat ?? primary;
  const l0 = profile.computeRegionOverrides.L0_policy_guard ?? {
    providerId: "prov_local_guard",
    modelId: "policy-l0-guard-v1"
  };

  return Object.freeze({
    W1_fast_dialogue: { primary, fallback },
    W2_agency_planner: {
      primary: profile.computeRegionOverrides.W2_agency_planner ?? primary,
      fallback
    },
    W3_background_consolidation: {
      primary: profile.computeRegionOverrides.W3_background_consolidation ?? fallback,
      fallback
    },
    W4_multimodal: {
      primary: profile.computeRegionOverrides.W4_multimodal ?? primary,
      fallback
    },
    L0_policy_guard: { primary: l0, fallback: l0 }
  });
}

export function toComputeRouterConfig(
  bindings: Readonly<Record<StandardComputeRegion, { primary: ModelSlotBinding; fallback: ModelSlotBinding }>>
): Record<StandardComputeRegion, BrainRegionModelConfig> {
  return {
    W1_fast_dialogue: {
      primary_model_id: bindings.W1_fast_dialogue.primary.modelId,
      fallback_model_id: bindings.W1_fast_dialogue.fallback.modelId
    },
    W2_agency_planner: {
      primary_model_id: bindings.W2_agency_planner.primary.modelId,
      fallback_model_id: bindings.W2_agency_planner.fallback.modelId
    },
    W3_background_consolidation: {
      primary_model_id: bindings.W3_background_consolidation.primary.modelId,
      fallback_model_id: bindings.W3_background_consolidation.fallback.modelId
    },
    W4_multimodal: {
      primary_model_id: bindings.W4_multimodal.primary.modelId,
      fallback_model_id: bindings.W4_multimodal.fallback.modelId
    },
    L0_policy_guard: {
      primary_model_id: bindings.L0_policy_guard.primary.modelId,
      fallback_model_id: bindings.L0_policy_guard.fallback.modelId
    }
  };
}

export function resolveSessionProfile(input: UmoResolutionInput): UmoResolutionOutput {
  const umo = formatUmo(input.channelId, input.venueType, input.sessionKey);
  const candidates = input.config.routingRules
    .filter((rule) => rule.enabled && matchesUmoPattern(rule.umoPattern, umo))
    .sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority;
      return patternSpecificity(right.umoPattern) - patternSpecificity(left.umoPattern);
    });

  const matchedRule = candidates[0];
  const fallbackProfile =
    input.config.profiles.find((p) => p.id === input.config.defaultProfileId) ??
    input.config.profiles[0]!;
  const profile =
    (matchedRule ? input.config.profiles.find((p) => p.id === matchedRule.profileId) : undefined) ?? fallbackProfile;

  const desiredAudience: AudienceScope = matchedRule?.audienceScope ?? input.maxAudienceCeiling;
  const clamped = clampAudienceScope(desiredAudience, input.maxAudienceCeiling);
  const forcedPublicMask = clamped.scope !== "only_owner";
  const socialMaskActive = forcedPublicMask || profile.socialMaskEnabled;
  const socialMaskDampingPct = forcedPublicMask
    ? Math.max(70, profile.socialMaskDampingPct)
    : profile.socialMaskEnabled
      ? profile.socialMaskDampingPct
      : 0;

  const regionBindings = buildRegionBindingsFromProfile(profile);

  return {
    profile,
    matchedRule,
    regionBindings,
    route: {
      umo,
      matchedRuleId: matchedRule?.id ?? null,
      matchedRuleLabel: matchedRule?.label ?? "默认兜底配置 (*:*:*)",
      profileId: profile.id,
      profileName: profile.name,
      effectiveAudienceScope: clamped.scope,
      audienceDowngradedByCeiling: clamped.downgraded,
      primaryChat: regionBindings.W1_fast_dialogue.primary,
      fallbackChat: regionBindings.W1_fast_dialogue.fallback,
      socialMaskActive,
      socialMaskDampingPct,
      maxContextTokens: profile.maxContextTokens,
      debounceMs: profile.conversationGate.debounceMs
    }
  };
}
