import type { AudienceScope, CognitionMemoryTier, StateDomain, TaintLevel, WellKnownStateDomain } from "@kernelbrand/protocol";
import type { ContinuousDomainSnapshot } from "./continuous-domain.js";
import type { EpistemicEventRecord, VerifiedMemoryProjection } from "./epistemic-firewall.js";

export type CoordinatorEventRecord = EpistemicEventRecord;
export type MemoryProjectionMutation = VerifiedMemoryProjection;
export type DomainRevisions = Record<WellKnownStateDomain, number> & Record<string, number>;

export interface WorkingOpportunityItem {
  id: string;
  lifecycle: "candidate" | "eligible" | "selected" | "consumed" | "expired" | "withdrawn";
  expires_virtual_ts: number;
  topic_key?: string;
  payload?: unknown;
}

export interface WorkingTurnState {
  active_focus_channel_id: string;
  recent_turns: Array<{ role: "user" | "assistant"; text: string; event_id: string }>;
  unsaid_remainder: string | null;
  pending_opportunities: WorkingOpportunityItem[];
}

export interface ActiveTask {
  task_id: string;
  goal: string;
  current_step: number;
  current_step_summary: string;
  status:
    | "running"
    | "waiting_owner_approval"
    | "premise_invalidated_needs_review"
    | "execution_result_needs_review"
    | "interrupted_recoverable"
    | "completed"
    | "cancelled";
  rev: number;
  taint_level: TaintLevel;
  based_on_memory_ids?: string[];
  source_event_id?: string;
  principal?: string;
  audience_scope?: AudienceScope;
  capability_risk?: string;
  executed_side_effects_count?: number;
  steps?: Array<{ step_title: string; actuator_or_tool_id?: string }>;
}

export interface PendingApproval {
  approval_id: string;
  tier: "tier1_identity" | "tier2_narrative_high_impact" | "w2_tool_auth";
  summary: string;
  diff_payload: Record<string, unknown>;
  source_event_ids: string[];
  based_on_memory_ids?: string[];
  tx_id?: string;
  premise_invalidated?: boolean;
  created_virtual_ts: number;
  status: "pending" | "approved" | "rejected";
}

export interface ActiveTension {
  id: string;
  reason: string;
  caused_by_event_id: string;
  based_on_memory_ids?: string[];
  premise_invalidated?: boolean;
  intensity: number;
  half_life_h: number;
  created_ts: number;
  resolved?: boolean;
}

export interface ReadOnlyCognitiveSnapshot {
  readonly state_rev: number;
  readonly last_committed_tx_id?: string | null;
  readonly domain_revs: Readonly<DomainRevisions>;
  readonly D1_WORKING_TURN: Readonly<WorkingTurnState>;
  readonly D2_CONTINUOUS_STATES: ContinuousDomainSnapshot;
  readonly D3_MEMORY_PROJECTION: { readonly delegated_to_storage: true };
  readonly D4_COMMITMENTS_TASKS: { readonly active_tasks: Readonly<Record<string, ActiveTask>> };
  readonly D5_IDENTITY_NARRATIVE: {
    readonly pending_approvals: ReadonlyArray<PendingApproval>;
    readonly active_tensions: ReadonlyArray<ActiveTension>;
  };
  readonly custom_domains?: Readonly<Record<string, unknown>>;
}

export interface TelemetryFrame {
  virtual_ts_ms: number;
  proposal_id: string;
  domain: StateDomain;
  accepted: boolean;
  track:
    | "track1_protocol_frames"
    | "track2_mvcc_continuous_state"
    | "track3_firewall_pragmatics"
    | "track4_sql_audience_guard";
  detail: string;
}

export interface CoordinatorDecisionTrace {
  trace_id: string;
  tx_id?: string;
  proposal_id: string;
  virtual_ts_ms: number;
  domain: StateDomain;
  base_rev: number;
  resulting_state_rev: number;
  accepted: boolean;
  reason?: string;
  telemetry: TelemetryFrame[];
  source_event_ids: string[];
}

export interface StorageBeliefRevisionBridgeInput {
  readonly target_memory_id: string;
  readonly relation: "supersedes" | "contradicts";
  readonly replacement_memory?: {
    readonly memory_id: string;
    readonly content_text: string;
    readonly memory_tier: string;
    readonly epistemic_type: string;
    readonly visibility_scope: AudienceScope;
    readonly taint_level: TaintLevel;
    readonly attributed_principal?: string;
    readonly source_event_ids: readonly string[];
  };
  readonly virtual_ts_ms: number;
  readonly state_rev: number;
}

export interface CoordinatorStorageMutator {
  getEventById(eventId: string): CoordinatorEventRecord | null | undefined;
  runInTransaction?<T>(operation: () => T): T;
  applyMemoryProjection?(memory: MemoryProjectionMutation): void;
  reviseBeliefLineage?(input: StorageBeliefRevisionBridgeInput): {
    readonly target_updated?: boolean;
    readonly replacement_memory?: { readonly memory_id: string };
    readonly invalidated_memory_ids: readonly string[];
    readonly affected_commitment_ids: readonly string[];
  };
  saveProspectiveCommitment?(commitment: Record<string, unknown>): void;
  applyIdentityNarrativeRevision?(revision: Record<string, unknown>): void;
  saveTurnDecisionTrace(trace: CoordinatorDecisionTrace): void;
  latestStateRevision?(): number;
  loadCoordinatorState?(): ReadOnlyCognitiveSnapshot | undefined;
  checkpointCoordinatorState?(snapshot: ReadOnlyCognitiveSnapshot): void;
}

export interface StateMutationProposal {
  proposal_id: string;
  domain: StateDomain;
  base_rev: number;
  payload: Record<string, unknown>;
  source_event_ids?: string[];
  based_on_memory_ids?: string[];
  tx_id?: string;
  proposer?: string;
  interaction_frame?: string;
  memory_tier?: string;
  epistemic_type?: string;
  taint_level?: TaintLevel;
}

export interface StateMutationResult {
  accepted: boolean;
  reason?: string;
  queued_for_approval?: boolean;
  state_rev: number;
  domain_rev: number;
  trace: CoordinatorDecisionTrace;
}

export interface StateTransactionBundle {
  readonly tx_id: string;
  readonly proposals: readonly StateMutationProposal[];
  readonly proposer_package_id?: string;
  readonly require_committed_events?: boolean;
}

export interface StateTransactionBundleResult {
  readonly accepted: boolean;
  readonly tx_id: string;
  readonly state_rev: number;
  readonly domain_revs: Readonly<DomainRevisions>;
  readonly failed_index?: number;
  readonly failed_domain?: StateDomain;
  readonly reason?: string;
  readonly results: ReadonlyArray<{
    readonly proposal_id: string;
    readonly domain: StateDomain;
    readonly accepted: boolean;
    readonly domain_rev: number;
    readonly queued_for_approval?: boolean;
    readonly reason?: string;
  }>;
}

export interface SerializableTransactionOptions {
  readonly maxRetries?: number;
  readonly proposerPackageId?: string;
  readonly requireCommittedEvents?: boolean;
  readonly onConflictRetry?: (
    attempt: number,
    snapshot: ReadOnlyCognitiveSnapshot,
    failedResult: StateTransactionBundleResult
  ) => void;
}

export type SerializableTransactionResult = StateTransactionBundleResult & {
  readonly attempts: number;
};

export interface BeliefRevisionRequest {
  readonly target_memory_id: string;
  readonly relation: "supersedes" | "contradicts";
  readonly reason?: string;
  readonly source_event_ids?: readonly string[];
  readonly interaction_frame?: string;
  readonly taint_level?: TaintLevel;
  /** @deprecated Revision effects come from storage and provider outcomes. */
  readonly extra_invalidated_memory_ids?: readonly string[];
  readonly replacement_memory?: {
    readonly memoryId: string;
    readonly content: string;
    readonly memoryTier: CognitionMemoryTier;
    readonly audienceScope: AudienceScope;
  };
}

export interface BeliefRevisionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly tx_id: string;
  readonly state_rev: number;
  readonly invalidated_memory_ids: readonly string[];
  readonly paused_task_ids: readonly string[];
  readonly flagged_approval_ids: readonly string[];
  readonly affected_commitment_ids: readonly string[];
  readonly replacement_memory_id?: string;
}
