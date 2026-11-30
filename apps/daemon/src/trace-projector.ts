import {
  VerifiableTurnTraceSchema,
  type AudienceScope,
  type EpistemicType,
  type ExpressionEnvelope,
  type InteractionFrame,
  type MemoryTier,
  type PolicyGateVerdict,
  type PrincipalTrust,
  type SensorModality,
  type TaintLevel,
  type TargetInstance,
  type VenueType,
  type VerifiableTurnTrace
} from "@kernelbrand/protocol";

export interface TurnTraceRecalledMemory {
  readonly memory_id: string;
  readonly memory_tier: MemoryTier;
  readonly epistemic_type: EpistemicType;
  readonly visibility_scope: AudienceScope;
  readonly taint_level: TaintLevel;
  readonly score: number;
  readonly content_text: string;
  readonly source_event_ids: readonly string[];
}

export interface ProjectTurnTraceInput {
  readonly traceId: string;
  readonly targetInstance: TargetInstance;
  readonly turnEventId: string;
  readonly virtualTsMs: number;
  readonly stateRevBefore: number;
  readonly stateRevAfter: number;
  readonly principal?: PrincipalTrust;
  readonly venueType: VenueType;
  readonly audienceScope: AudienceScope;
  readonly modality: SensorModality;
  readonly summaryText: string;
  readonly policyGateStatus: "PASS" | "INTERCEPTED_POLICY";
  readonly policyGateVerdicts?: readonly PolicyGateVerdict[];
  readonly salienceScore?: number;
  readonly debounceMergedEvents?: number;
  readonly recognizedIntent?: string;
  readonly sqlAudienceFilterEnforced: string;
  readonly recalledMemories: readonly TurnTraceRecalledMemory[];
  readonly preState: Readonly<Record<string, number>>;
  readonly proposedImpulse?: Readonly<Record<string, string>>;
  readonly clampedPostState: Readonly<Record<string, number>>;
  readonly chosenStrategy: string;
  readonly interactionFrame?: InteractionFrame;
  readonly rationaleText?: string;
  readonly extensionMetadata?: Readonly<Record<string, unknown>>;
  readonly prospectiveCommitment?: {
    readonly commitment_id: string;
    readonly kind: string;
    readonly trigger_virtual_ts: string;
    readonly description: string;
  } | null;
  readonly externalToolInvoked?: {
    readonly tool_id: string;
    readonly arguments: Record<string, unknown>;
  } | null;
  readonly authDecision?: "ALLOW" | "ALLOW_REDACTED" | "REQUIRE_OWNER_CONFIRM" | "DENY";
  readonly expression: ExpressionEnvelope;
  readonly deliveryReceipt?: {
    readonly status: "rendered" | "playing" | "completed" | "interrupted" | "degraded" | "failed";
    readonly spoken_char_offset: number;
    readonly degraded_extensions: string[];
  } | null;
}

/**
 * Neutral audit trace projector (< 200 lines):
 * Projects a Universal Agent turn's verifiable inputs, policy verdicts, memory recall,
 * continuous state delta, tool authorization, and expression envelope into `VerifiableTurnTrace`.
 */
export function projectTurnTrace(input: ProjectTurnTraceInput): VerifiableTurnTrace {
  const actionType =
    input.expression.action_type === "request_observation"
      ? "explicit_silence"
      : input.expression.action_type;

  return VerifiableTurnTraceSchema.parse({
    trace_id: input.traceId,
    target_instance: input.targetInstance,
    turn_event_id: input.turnEventId,
    virtual_ts_ms: input.virtualTsMs,
    state_rev_before: input.stateRevBefore,
    state_rev_after: input.stateRevAfter,
    steps: {
      step1_perception: {
        event_id: input.turnEventId,
        principal: input.principal ?? (input.audienceScope === "only_owner" ? "owner_verified" : "stranger"),
        venue_type: input.venueType,
        audience_scope: input.audienceScope,
        modality: input.modality,
        summary_text: input.summaryText
      },
      step2_gate_safety: {
        policy_gate_status: input.policyGateStatus,
        policy_gate_verdicts: input.policyGateVerdicts ? [...input.policyGateVerdicts] : [],
        salience_score: input.salienceScore ?? 1,
        debounce_merged_events: input.debounceMergedEvents ?? 1,
        recognized_intent: input.recognizedIntent ?? "general_turn"
      },
      step3_memory_recall: {
        sql_audience_filter_enforced: input.sqlAudienceFilterEnforced,
        recalled_memories: input.recalledMemories.map((item) => ({
          memory_id: item.memory_id,
          memory_tier: item.memory_tier,
          epistemic_type: item.epistemic_type,
          visibility_scope: item.visibility_scope,
          taint_level: item.taint_level,
          score: item.score,
          content_text: item.content_text,
          source_event_ids: [...item.source_event_ids]
        }))
      },
      step4_continuous_state: {
        pre_state: { ...input.preState },
        proposed_impulse: { ...(input.proposedImpulse ?? {}) },
        clamped_post_state: { ...input.clampedPostState }
      },
      step5_strategy_proposal: {
        chosen_strategy: input.chosenStrategy,
        ...(input.interactionFrame !== undefined ? { interaction_frame: input.interactionFrame } : {}),
        model_reported_rationale: {
          authority_badge: "MODEL_SELF_REPORT_UNVERIFIED",
          text: input.rationaleText ?? input.chosenStrategy
        },
        ...(input.extensionMetadata && Object.keys(input.extensionMetadata).length > 0
          ? { extension_metadata: { ...input.extensionMetadata } }
          : {})
      },
      step6_tool_auth: {
        prospective_commitment_registered: input.prospectiveCommitment ?? null,
        external_tool_invoked: input.externalToolInvoked ?? null,
        auth_decision: input.authDecision ?? "ALLOW"
      },
      step7_emitted_intent: {
        intent_id: input.expression.intent_id,
        action_type: actionType,
        fallback_text: input.expression.fallback_text,
        chunks_count: 1,
        extensions_attached: Object.keys(input.expression.extensions ?? {})
      },
      step8_delivery_receipt: input.deliveryReceipt ?? null
    }
  });
}
