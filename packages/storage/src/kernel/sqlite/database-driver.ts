import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue
} from "node:sqlite";

import {
  type AgentToolScope,
  type ArtifactOffloadEntry,
  type AudienceScope,
  type ChannelRunProcess,
  type EpistemicType,
  type GroundingStatus,
  type LineageRelationType,
  type MemoryTier,
  type MilestoneCategory,
  type PrincipalTrust,
  type TaintLevel,
  type VerifiableTurnTrace
} from "@kernelbrand/protocol";

import {
  type EventListQuery,
  type EventLogEntry,
  type StoredEventLogEntry
} from "../event-log/index.js";
import { applyStorageSchema } from "./schema-ddl.js";
import * as events from "./event-queries.js";
import * as memories from "./memory-queries.js";
import * as sessions from "./session-queries.js";
import * as archive from "./contract-archive-queries.js";
import { createScheduleStore } from "./schedule-queries.js";
import * as artifacts from "./artifact-queries.js";
import { clampLimit, buildFts5MatchExpression, plainRow, plainRows, embeddingJson, registerVectorFunction, assertFiniteTimestamp } from "./sqlite-values.js";

export { vecCosineSimilarity, computeDeterministicEmbedding } from "./sqlite-values.js";

export type LineageParentType = "event" | "memory" | "knowledge_chunk";
export type CommitmentKind =
  | "agent_promise"
  | "user_upcoming_event"
  | "curiosity_agenda";
export type CommitmentTriggerType =
  | "at_virtual_ts"
  | "on_next_interaction_after_ts"
  | "on_idle_window";
export type CommitmentStatus =
  | "pending"
  | "due"
  | "fulfilled"
  | "missed"
  | "cancelled";

export interface MemoryInput {
  memory_id: string;
  memory_tier: MemoryTier;
  epistemic_type: EpistemicType;
  attributed_principal: string;
  visibility_scope: AudienceScope;
  taint_level: TaintLevel;
  content_text: string;
  salience_valence?: number;
  salience_arousal?: number;
  base_importance?: number;
  stability_half_life?: number;
  recall_count?: number;
  created_virtual_ts: number;
  last_recalled_ts: number;
  valid_from_virtual_ts: number;
  valid_until_virtual_ts?: number | null;
  expires_virtual_ts?: number | null;
  grounding_status?: GroundingStatus;
  invalidated_at_ts?: number | null;
  created_at_rev: number;
  premise_quantifier?: "all_of" | "any_of";
  min_premise_count?: number;
}

export interface StoredMemory extends MemoryInput {
  salience_valence: number;
  salience_arousal: number;
  base_importance: number;
  stability_half_life: number;
  recall_count: number;
  valid_until_virtual_ts: number | null;
  expires_virtual_ts: number | null;
  grounding_status: GroundingStatus;
  invalidated_at_ts: number | null;
}

export interface MemoryLineageEdgeInput {
  child_memory_id?: string;
  parent_type: LineageParentType;
  parent_id: string;
  relation_type?: LineageRelationType;
}

export interface MemoryLineageEdge {
  child_memory_id: string;
  parent_type: LineageParentType;
  parent_id: string;
  relation_type: LineageRelationType;
}

export interface MemoryAudienceQuery {
  audience_scope: AudienceScope;
  principal_trust: PrincipalTrust;
  query_text?: string;
  embedding?: ReadonlyArray<number>;
  memory_tier?: MemoryTier;
  memory_ids?: readonly string[];
  current_virtual_ts?: number;
  limit?: number;
}

export interface MemorySearchResult extends StoredMemory {
  similarity: number;
}

export interface ProspectiveCommitmentInput {
  commitment_id: string;
  commitment_kind: CommitmentKind;
  visibility_scope: AudienceScope;
  taint_level?: TaintLevel;
  description: string;
  trigger_type: CommitmentTriggerType;
  trigger_virtual_ts: number;
  deadline_virtual_ts?: number | null;
  status: CommitmentStatus;
  source_event_id: string;
  resolved_event_id?: string | null;
}

export interface ProspectiveCommitment extends ProspectiveCommitmentInput {
  taint_level: TaintLevel;
  deadline_virtual_ts: number | null;
  resolved_event_id: string | null;
}

export interface CommitmentListQuery {
  status?: CommitmentStatus;
  due_at_or_before_virtual_ts?: number;
  limit?: number;
}

export interface CognitiveStateCheckpoint {
  state_rev: number;
  virtual_ts_ms: number;
  caused_by_event_id: string;
  continuous_states_json: string;
  state_attributions_json: string;
  relationship_json: string;
  user_model_json: string;
  working_memory_json: string;
  hibernation_intervals_json: string;
  next_wakeup_ts_ms?: number | null;
}

export type TurnTraceDeliveryReceipt = NonNullable<
  VerifiableTurnTrace["steps"]["step8_delivery_receipt"]
>;

export interface KnowledgeChunkInput {
  chunk_id: string;
  collection_id: string;
  document_name: string;
  chunk_index: number;
  content_text: string;
  metadata_json?: string;
  taint_level?: "untrusted_external";
  citation_count?: number;
  last_cited_ts_ms?: number | null;
  created_at_ts_ms: number;
}

export interface KnowledgeChunk extends KnowledgeChunkInput {
  metadata_json: string;
  taint_level: "untrusted_external";
  citation_count: number;
  last_cited_ts_ms: number | null;
}

export interface KnowledgeChunkQuery {
  query_text?: string;
  embedding?: ReadonlyArray<number>;
  collection_id?: string;
  limit?: number;
}

export interface KnowledgeChunkSearchResult extends KnowledgeChunk {
  similarity: number;
}

export interface KnowledgeChunkFtsQuery {
  query_text: string;
  collection_id?: string;
  limit?: number;
}

export interface KnowledgeChunkFtsSearchResult extends KnowledgeChunk {
  /** Raw SQLite FTS5 BM25 rank. Lower values are more relevant. */
  bm25_score: number;
}

export interface InstanceMilestoneInput {
  milestone_id: string;
  title: string;
  category: MilestoneCategory;
  unlocked_virtual_ts: number;
  trigger_event_id: string;
  unlocked_rewards_json?: string;
  state_rev_unlocked: number;
}

export interface InstanceMilestone extends InstanceMilestoneInput {
  unlocked_rewards_json: string;
}

export interface PolicyAuditMetric {
  year_month: string;
  policy_intervention_count: number;
}

export interface StoredSessionRecord {
  session_id: string;
  title: string;
  channel_id: string;
  audience_scope: AudienceScope;
  parent_session_id: string | null;
  forked_from_checkpoint: string | null;
  head_checkpoint_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  status: "active" | "suspended" | "archived";
  preempted_goals_json: string;
  metadata_json?: string | null;
}

export interface StoredSessionCheckpointRecord {
  checkpoint_id: string;
  session_id: string;
  parent_checkpoint_id: string | null;
  turn_index: number;
  state_rev: number;
  created_at_ms: number;
  user_text: string | null;
  assistant_text: string | null;
  rounds_json: string;
  provenance_json: string | null;
  taint_watermark: TaintLevel;
  metadata_json: string | null;
}

export interface StoredStepJournalRecord {
  run_id: string;
  step_index: number;
  canonical_round_json: string;
  projected_round_json: string;
  manifest_json: string;
  created_virtual_ts: number;
}

export interface StoredDynamicContractLedgerRecord {
  contract_key: string;
  plane: string;
  contract_id: string;
  version: number;
  origin_package_id: string;
  description: string | null;
  json_schema: string;
  archived_at_ms: number;
  tier: string | null;
  schema_fingerprint: string | null;
}

export interface TablePragmaStatus {
  journal_mode: string;
  foreign_keys: number;
  secure_delete: number;
}

/**
 * The capability handed to workers and cognitive organs. It intentionally has
 * no write operation, no database handle, and no raw-SQL escape hatch.
 */
export interface ReadOnlyStorageView {
  getLatestCheckpoint(): CognitiveStateCheckpoint | undefined;
  listEvents(query?: EventListQuery): StoredEventLogEntry[];
  getEventById(eventId: string): StoredEventLogEntry | undefined;
  queryMemoriesWithAudienceGuard(
    query: MemoryAudienceQuery
  ): MemorySearchResult[];
  getMemoryLineage(memoryId: string): MemoryLineageEdge[];
  listCommitments(
    query?: CommitmentListQuery | CommitmentStatus
  ): ProspectiveCommitment[];
  listDecisionTraces(limit?: number): VerifiableTurnTrace[];
  getDecisionTraceByEvent(eventId: string): VerifiableTurnTrace | undefined;
  queryKnowledgeChunks(
    query: KnowledgeChunkQuery | string
  ): KnowledgeChunkSearchResult[];
  queryKnowledgeChunksByFts(
    query: KnowledgeChunkFtsQuery
  ): KnowledgeChunkFtsSearchResult[];
  listCitedKnowledgeChunks(collectionId: string): KnowledgeChunk[];
  listMilestones(limit?: number): InstanceMilestone[];
  getPolicyAuditMetrics(): PolicyAuditMetric[];
  getPolicyAuditMetrics(yearMonth: string): PolicyAuditMetric | undefined;
  getLastAliveHeartbeat(): number | null;
  getTablePragmaStatus(): TablePragmaStatus;
}

export interface StorageBeliefRevisionInput {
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
  readonly cancel_dependent_commitments?: boolean;
}

export interface StorageBeliefRevisionResult {
  readonly target_updated: boolean;
  readonly replacement_memory?: StoredMemory;
  readonly invalidated_memory_ids: readonly string[];
  readonly affected_commitment_ids: readonly string[];
}

export interface StoredToolExecutionIdempotency {
  readonly idempotency_key: string;
  readonly scope_id: string;
  readonly tool_name: string;
  readonly input_hash: string;
  readonly result_json: string;
  readonly recorded_at_step: number;
  readonly created_virtual_ts: number;
}

export interface CoordinatorStorageOptions {
  initializeSchema?: boolean;
}

/** A stable local fallback for archives that have no external embedder. */

/**
 * The sole authoritative write capability. Only the kernel's
 * AuthoritativeStateCoordinator should retain this class.
 */
export class CoordinatorStorageMutator implements ReadOnlyStorageView {
  scheduleStore(): ReturnType<typeof createScheduleStore> { return createScheduleStore(this.#database); }

  claimWebhookDelivery(sourceId: string, digest: string, sessionId: string, receivedAt: number): boolean {
    return Number(this.#database.prepare(`INSERT OR IGNORE INTO webhook_deliveries(source_id, body_digest, received_ms, session_id) VALUES (?, ?, ?, ?)`)
      .run(sourceId, digest, receivedAt, sessionId).changes) === 1;
  }
  get sqlite(): DatabaseSync {
    return this.#database;
  }

  saveToolResultArtifact(entry: ArtifactOffloadEntry): boolean {
    return artifacts.saveArtifact(this.#database, entry);
  }

  getToolResultArtifact(artifactId: string): ArtifactOffloadEntry | undefined {
    return artifacts.getArtifact(this.#database, artifactId);
  }

  hasToolResultArtifact(artifactId: string, scope?: AgentToolScope): boolean {
    return artifacts.hasArtifact(this.#database, artifactId, scope);
  }

  listToolResultArtifacts(): ArtifactOffloadEntry[] {
    return artifacts.listArtifacts(this.#database);
  }

  hasToolResultArtifactsForScope(scope: AgentToolScope): boolean {
    return artifacts.hasArtifactsForScope(this.#database, scope);
  }

  readonly #database: DatabaseSync;
  #closed = false;

  constructor(databasePath: string, options: CoordinatorStorageOptions = {}) {
    if (databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.#database = new DatabaseSync(databasePath);
    registerVectorFunction(this.#database);
    if (options.initializeSchema !== false) {
      applyStorageSchema(this.#database);
    } else {
      this.#database.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
    }
  }

  /** Narrows the capability at the type boundary used by workers and organs. */
  asReadOnlyView(): ReadOnlyStorageView {
    return this;
  }

  close(): void {
    if (this.#closed) return;
    this.#database.close();
    this.#closed = true;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  runInTransaction<T>(
    operation: (storage: CoordinatorStorageMutator) => T
  ): T {
    if (this.#database.isTransaction) return operation(this);

    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation(this);
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  appendEvent(event: EventLogEntry): StoredEventLogEntry {
    return events.appendEvent(this.#database, event);
  }

  insertMemoryWithLineage(
    memory: MemoryInput,
    edges: ReadonlyArray<MemoryLineageEdgeInput>,
    embedding?: ReadonlyArray<number>
  ): StoredMemory {
    return memories.insertMemoryWithLineage(this.#database, (operation) => this.runInTransaction(operation), memory, edges, embedding);
  }

  supersedeMemory(
    oldMemoryId: string,
    newMemory: MemoryInput,
    edges: ReadonlyArray<MemoryLineageEdgeInput>,
    validUntilVirtualTs: number
  ): StoredMemory {
    return memories.supersedeMemory(this.#database, (operation) => this.runInTransaction(operation), oldMemoryId, newMemory, edges, validUntilVirtualTs);
  }

  updateMemoryGroundingStatus(
    memoryId: string,
    status: GroundingStatus
  ): void {
    memories.updateMemoryGroundingStatus(this.#database, memoryId, status);
  }

  getMemoryRecord(memoryId: string): StoredMemory | undefined {
    return memories.getMemoryRecord(this.#database, memoryId);
  }

  bindChannelPrincipal(
    channelId: string,
    externalId: string,
    principalId: string
  ): void {
    events.bindChannelPrincipal(this.#database, channelId, externalId, principalId);
  }

  resolveChannelPrincipal(
    channelId: string,
    externalId: string
  ): string | undefined {
    return events.resolveChannelPrincipal(this.#database, channelId, externalId);
  }

  setMemoryPremisePolicy(
    memoryId: string,
    quantifier: "all_of" | "any_of",
    minPremiseCount = 1
  ): void {
    memories.setMemoryPremisePolicy(this.#database, memoryId, quantifier, minPremiseCount);
  }

  getMemoryPremisePolicy(memoryId: string): {
    quantifier: "all_of" | "any_of";
    min_premise_count: number;
  } {
    return memories.getMemoryPremisePolicy(this.#database, memoryId);
  }

  saveToolExecutionIdempotency(entry: StoredToolExecutionIdempotency): void {
    sessions.saveToolExecutionIdempotency(this.#database, entry);
  }

  getToolExecutionIdempotency(
    idempotencyKey: string
  ): StoredToolExecutionIdempotency | undefined {
    return sessions.getToolExecutionIdempotency(this.#database, idempotencyKey);
  }

  listToolExecutionIdempotencyByScope(
    scopeId: string
  ): StoredToolExecutionIdempotency[] {
    return sessions.listToolExecutionIdempotencyByScope(this.#database, scopeId);
  }

  /**
   * Epistemic Belief Revision (distinct from privacy HardForget):
   * Retains historical falsified/superseded memory text for audit, marks `grounding_status = 'disputed_retired'`
   * and `invalidated_at_ts` / `valid_until_virtual_ts`, inserts any replacement memory with `supersedes` or
   * `contradicts` lineage edge, cascades invalidation across derived child memories (`derived_from` /
   * `crystallized_from`), and flags/cancels pending commitments sharing refuted source events.
   */
  reviseBeliefLineage(
    input: StorageBeliefRevisionInput
  ): StorageBeliefRevisionResult {
    return memories.reviseBeliefLineage(this.#database, (operation) => this.runInTransaction(operation), input);
  }

  upsertCommitment(
    commitment: ProspectiveCommitmentInput
  ): ProspectiveCommitment {
    this.#database
      .prepare(
        `INSERT INTO prospective_commitments (
          commitment_id, commitment_kind, visibility_scope, taint_level,
          description, trigger_type, trigger_virtual_ts, deadline_virtual_ts,
          status, source_event_id, resolved_event_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(commitment_id) DO UPDATE SET
          commitment_kind = excluded.commitment_kind,
          visibility_scope = excluded.visibility_scope,
          taint_level = excluded.taint_level,
          description = excluded.description,
          trigger_type = excluded.trigger_type,
          trigger_virtual_ts = excluded.trigger_virtual_ts,
          deadline_virtual_ts = excluded.deadline_virtual_ts,
          status = excluded.status,
          source_event_id = excluded.source_event_id,
          resolved_event_id = excluded.resolved_event_id`
      )
      .run(
        commitment.commitment_id,
        commitment.commitment_kind,
        commitment.visibility_scope,
        commitment.taint_level ?? "trusted_owner",
        commitment.description,
        commitment.trigger_type,
        commitment.trigger_virtual_ts,
        commitment.deadline_virtual_ts ?? null,
        commitment.status,
        commitment.source_event_id,
        commitment.resolved_event_id ?? null
      );

    const stored = this.#database
      .prepare(
        "SELECT * FROM prospective_commitments WHERE commitment_id = ?"
      )
      .get(commitment.commitment_id);
    if (stored === undefined) throw new Error("Commitment could not be read back.");
    return plainRow<ProspectiveCommitment>(stored);
  }

  saveCheckpoint(
    checkpoint: CognitiveStateCheckpoint
  ): CognitiveStateCheckpoint {
    this.#database
      .prepare(
        `INSERT INTO cognitive_state_checkpoints (
          state_rev,
          virtual_ts_ms,
          caused_by_event_id,
          continuous_states_json,
          state_attributions_json,
          relationship_json,
          user_model_json,
          working_memory_json,
          hibernation_intervals_json,
          next_wakeup_ts_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(state_rev) DO UPDATE SET
          virtual_ts_ms = excluded.virtual_ts_ms,
          caused_by_event_id = excluded.caused_by_event_id,
          continuous_states_json = excluded.continuous_states_json,
          state_attributions_json = excluded.state_attributions_json,
          relationship_json = excluded.relationship_json,
          user_model_json = excluded.user_model_json,
          working_memory_json = excluded.working_memory_json,
          hibernation_intervals_json = excluded.hibernation_intervals_json,
          next_wakeup_ts_ms = excluded.next_wakeup_ts_ms`
      )
      .run(
        checkpoint.state_rev,
        checkpoint.virtual_ts_ms,
        checkpoint.caused_by_event_id,
        checkpoint.continuous_states_json,
        checkpoint.state_attributions_json,
        checkpoint.relationship_json,
        checkpoint.user_model_json,
        checkpoint.working_memory_json,
        checkpoint.hibernation_intervals_json,
        checkpoint.next_wakeup_ts_ms ?? null
      );
    return this.getCheckpointByRevision(checkpoint.state_rev) ?? checkpoint;
  }

  saveTurnDecisionTrace(trace: VerifiableTurnTrace): VerifiableTurnTrace {
    return events.saveTurnDecisionTrace(this.#database, trace);
  }

  updateTurnTraceDeliveryReceipt(
    turnEventId: string,
    receipt: TurnTraceDeliveryReceipt
  ): void {
    events.updateTurnTraceDeliveryReceipt(this.#database, turnEventId, receipt);
  }

  insertKnowledgeChunk(
    chunk: KnowledgeChunkInput,
    embedding?: ReadonlyArray<number>
  ): KnowledgeChunk {
    return this.runInTransaction(() => {
      this.#database
        .prepare(
          `INSERT INTO knowledge_chunks (
            chunk_id, collection_id, document_name, chunk_index,
            content_text, metadata_json, taint_level, citation_count,
            last_cited_ts_ms, created_at_ts_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          chunk.chunk_id,
          chunk.collection_id,
          chunk.document_name,
          chunk.chunk_index,
          chunk.content_text,
          chunk.metadata_json ?? "{}",
          chunk.taint_level ?? "untrusted_external",
          chunk.citation_count ?? 0,
          chunk.last_cited_ts_ms ?? null,
          chunk.created_at_ts_ms
        );
      this.#database
        .prepare(
          `INSERT INTO knowledge_chunks_fts (
            chunk_id, collection_id, content_text
          ) VALUES (?, ?, ?)`
        )
        .run(chunk.chunk_id, chunk.collection_id, chunk.content_text);
      this.#database
        .prepare(
          `INSERT INTO knowledge_chunks_vec (chunk_id, embedding_json)
           VALUES (?, ?)`
        )
        .run(chunk.chunk_id, embeddingJson(embedding, chunk.content_text));

      const stored = this.#database
        .prepare("SELECT * FROM knowledge_chunks WHERE chunk_id = ?")
        .get(chunk.chunk_id);
      if (stored === undefined) throw new Error("Knowledge chunk could not be read back.");
      return plainRow<KnowledgeChunk>(stored);
    });
  }

  incrementKnowledgeCitation(
    chunkId: string,
    citedAtTsMs: number
  ): void {
    const result = this.#database
      .prepare(
        `UPDATE knowledge_chunks
         SET citation_count = citation_count + 1, last_cited_ts_ms = ?
         WHERE chunk_id = ?`
      )
      .run(citedAtTsMs, chunkId);
    if (Number(result.changes) !== 1) {
      throw new Error(`Cannot cite missing knowledge chunk: ${chunkId}`);
    }
  }

  unlockMilestone(milestone: InstanceMilestoneInput): InstanceMilestone {
    this.#database
      .prepare(
        `INSERT OR IGNORE INTO instance_milestones_ledger (
          milestone_id, title, category, unlocked_virtual_ts,
          trigger_event_id, unlocked_rewards_json, state_rev_unlocked
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        milestone.milestone_id,
        milestone.title,
        milestone.category,
        milestone.unlocked_virtual_ts,
        milestone.trigger_event_id,
        milestone.unlocked_rewards_json ?? "{}",
        milestone.state_rev_unlocked
      );
    const stored = this.#database
      .prepare(
        "SELECT * FROM instance_milestones_ledger WHERE milestone_id = ?"
      )
      .get(milestone.milestone_id);
    if (stored === undefined) throw new Error("Milestone could not be read back.");
    return plainRow<InstanceMilestone>(stored);
  }

  incrementPolicyInterventionCount(yearMonth: string): PolicyAuditMetric {
    this.#database
      .prepare(
        `INSERT INTO policy_audit_metrics (
          year_month, policy_intervention_count
        ) VALUES (?, 1)
        ON CONFLICT(year_month) DO UPDATE SET
          policy_intervention_count = policy_intervention_count + 1`
      )
      .run(yearMonth);
    const metric = this.getPolicyAuditMetrics(yearMonth);
    if (metric === undefined) throw new Error("Policy audit metric could not be read back.");
    return metric;
  }

  saveSessionRecord(record: StoredSessionRecord): void {
    sessions.saveSessionRecord(this.#database, record);
  }

  getSessionRecord(sessionId: string): StoredSessionRecord | undefined {
    return sessions.getSessionRecord(this.#database, sessionId);
  }

  listSessionRecords(): StoredSessionRecord[] {
    return sessions.listSessionRecords(this.#database);
  }

  saveSessionCheckpointRecord(record: StoredSessionCheckpointRecord): void {
    sessions.saveSessionCheckpointRecord(this.#database, record);
  }

  getSessionCheckpointRecord(checkpointId: string): StoredSessionCheckpointRecord | undefined {
    return sessions.getSessionCheckpointRecord(this.#database, checkpointId);
  }

  listSessionCheckpointRecords(sessionId: string): StoredSessionCheckpointRecord[] {
    return sessions.listSessionCheckpointRecords(this.#database, sessionId);
  }

  checkpointedSessionSources(eventIds: readonly string[]): ReadonlySet<string> {
    return sessions.checkpointedSessionSources(this.#database, eventIds);
  }

  appendStepJournalRecord(record: StoredStepJournalRecord): void {
    sessions.appendStepJournalRecord(this.#database, record);
  }

  listStepJournalRecords(runId: string): StoredStepJournalRecord[] {
    return sessions.listStepJournalRecords(this.#database, runId);
  }

  saveSuspendedTurnCheckpointJson(checkpointId: string, runId: string, payloadJson: string, createdVirtualTs: number): void {
    sessions.saveSuspendedTurnCheckpointJson(this.#database, checkpointId, runId, payloadJson, createdVirtualTs);
  }

  getSuspendedTurnCheckpointJson(checkpointId: string): string | undefined {
    return sessions.getSuspendedTurnCheckpointJson(this.#database, checkpointId);
  }

  deleteSuspendedTurnCheckpointJson(checkpointId: string): void {
    sessions.deleteSuspendedTurnCheckpointJson(this.#database, checkpointId);
  }

  claimSuspendedTurnCheckpoint(id: string, decisionJson: string, token: string, pid: number): boolean {
    return sessions.claimSuspendedTurnCheckpoint(this.#database, id, decisionJson, token, pid);
  }

  releaseSuspendedTurnCheckpoint(id: string, token: string): void {
    sessions.releaseSuspendedTurnCheckpoint(this.#database, id, token);
  }

  cancelSuspendedTurnCheckpoint(id: string): boolean {
    return sessions.cancelSuspendedTurnCheckpoint(this.#database, id);
  }

  saveSuspendedTurnResultJson(id: string, token: string, resultJson: string): void {
    sessions.saveSuspendedTurnResultJson(this.#database, id, token, resultJson);
  }

  getSuspendedTurnResultJson(id: string): string | undefined {
    return sessions.getSuspendedTurnResultJson(this.#database, id);
  }

  getSuspendedTurnDecisionJson(id: string): string | undefined {
    return sessions.getSuspendedTurnDecisionJson(this.#database, id);
  }

  saveSuspendedDecisionReceipt(receipt: sessions.StoredSuspendedDecisionReceipt): void {
    sessions.saveSuspendedDecisionReceipt(this.#database, receipt);
  }

  getSuspendedDecisionReceipt(id: string, instance: string, mode: string, responder: string, audience: string): sessions.StoredSuspendedDecisionReceipt | undefined {
    return sessions.getSuspendedDecisionReceipt(this.#database, id, instance, mode, responder, audience);
  }

  listPendingApprovalSummaries(options: Parameters<typeof sessions.listPendingApprovalSummaries>[1]) {
    return sessions.listPendingApprovalSummaries(this.#database, options);
  }

  archiveDynamicContractRecord(record: StoredDynamicContractLedgerRecord): void {
    archive.archiveDynamicContractRecord(this.#database, record);
  }

  getArchivedDynamicContractRecord(contractKey: string): StoredDynamicContractLedgerRecord | undefined {
    return archive.getArchivedDynamicContractRecord(this.#database, contractKey);
  }

  listArchivedDynamicContractRecords(): StoredDynamicContractLedgerRecord[] {
    return archive.listArchivedDynamicContractRecords(this.#database);
  }

  backfillArchivedDynamicContractFingerprints(fingerprint: (jsonSchema: string) => string): void {
    this.runInTransaction(() => archive.backfillArchivedDynamicContractFingerprints(this.#database, fingerprint));
  }

  setLastAliveHeartbeat(tsMs: number): void {
    assertFiniteTimestamp(tsMs, "Heartbeat timestamp");
    this.#database
      .prepare(
        `INSERT INTO kernel_runtime_meta (meta_key, meta_value)
         VALUES ('last_alive_heartbeat_ts', ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value`
      )
      .run(String(Math.trunc(tsMs)));
  }

  getLatestCheckpoint(): CognitiveStateCheckpoint | undefined {
    const row = this.#database
      .prepare(
        `SELECT * FROM cognitive_state_checkpoints
         ORDER BY state_rev DESC LIMIT 1`
      )
      .get();
    return row === undefined ? undefined : plainRow<CognitiveStateCheckpoint>(row);
  }

  listEvents(query: EventListQuery = {}): StoredEventLogEntry[] {
    return events.listEvents(this.#database, query);
  }

  getEventById(eventId: string): StoredEventLogEntry | undefined {
    return events.getEventById(this.#database, eventId);
  }

  upsertMemoryEmbedding(memoryId: string, modelId: string, vector: ReadonlyArray<number>): void {
    memories.upsertMemoryEmbedding(this.#database, memoryId, modelId, vector);
  }

  queryMemoriesWithAudienceGuard(
    query: MemoryAudienceQuery
  ): MemorySearchResult[] {
    return memories.queryMemoriesWithAudienceGuard(this.#database, query);
  }

  getMemoryLineage(memoryId: string): MemoryLineageEdge[] {
    return memories.getMemoryLineage(this.#database, memoryId);
  }

  listCommitments(
    query: CommitmentListQuery | CommitmentStatus = {}
  ): ProspectiveCommitment[] {
    const normalizedQuery =
      typeof query === "string" ? { status: query } : query;
    const conditions: string[] = [];
    const parameters: SQLInputValue[] = [];
    if (normalizedQuery.status !== undefined) {
      conditions.push("status = ?");
      parameters.push(normalizedQuery.status);
    }
    if (normalizedQuery.due_at_or_before_virtual_ts !== undefined) {
      conditions.push("trigger_virtual_ts <= ?");
      parameters.push(normalizedQuery.due_at_or_before_virtual_ts);
    }
    const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    parameters.push(clampLimit(normalizedQuery.limit));
    return plainRows<ProspectiveCommitment>(
      this.#database
        .prepare(
          `SELECT * FROM prospective_commitments ${where}
           ORDER BY trigger_virtual_ts ASC LIMIT ?`
        )
        .all(...parameters)
    );
  }

  listDecisionTraces(limit?: number): VerifiableTurnTrace[] {
    return events.listDecisionTraces(this.#database, limit);
  }

  listChannelDecisionTraces(
    channelId: string,
    limit = 50,
    audienceScope: AudienceScope = "only_owner",
    principalId?: string,
    thread?: string
  ): VerifiableTurnTrace[] {
    return events.listChannelDecisionTraces(this.#database, channelId, limit, audienceScope, principalId, thread);
  }

  listChannelRunEvents(channelId: string, audience: AudienceScope, principal?: string, thread?: string): StoredEventLogEntry[] {
    return events.listChannelRunEvents(this.#database, channelId, audience, principal, thread);
  }

  getChannelGreeting(channelId: string, audience: AudienceScope, principal: string, thread?: string) {
    return events.getChannelGreeting(this.#database, channelId, audience, principal, thread);
  }

  saveChannelRunProcess(eventId: string, process: ChannelRunProcess): void {
    events.saveChannelRunProcess(this.#database, eventId, process);
  }

  getChannelRunProcess(eventId: string): ChannelRunProcess | undefined {
    return events.getChannelRunProcess(this.#database, eventId);
  }

  pauseChannelRun(channelId: string, eventId: string, checkpointId: string, suspensionKind: string): boolean {
    return events.pauseChannelRun(this.#database, channelId, eventId, checkpointId, suspensionKind);
  }

  clearChannelSuspension(eventId: string, checkpointId: string): void {
    events.clearChannelSuspension(this.#database, eventId, checkpointId);
  }

  holdChannelRunIntent(channelId: string, eventId: string, intent: import("@kernelbrand/protocol").CommunicativeIntentEnvelope): void {
    events.holdChannelRunIntent(this.#database, channelId, eventId, intent);
  }

  markChannelRunEnded(
    channelId: string,
    eventId: string,
    status: "cancelled" | "failed"
  ): void {
    events.markChannelRunEnded(this.#database, channelId, eventId, status);
  }

  getDecisionTraceByEvent(eventId: string): VerifiableTurnTrace | undefined {
    return events.getDecisionTraceByEvent(this.#database, eventId);
  }

  queryKnowledgeChunks(
    query: KnowledgeChunkQuery | string
  ): KnowledgeChunkSearchResult[] {
    const normalizedQuery =
      typeof query === "string" ? { query_text: query } : query;
    const hasVectorQuery =
      normalizedQuery.embedding !== undefined ||
      normalizedQuery.query_text !== undefined;
    const parameters: SQLInputValue[] = [];
    const selectSimilarity = hasVectorQuery
      ? "vec_cosine_similarity(v.embedding_json, ?) AS similarity"
      : "0.0 AS similarity";
    if (hasVectorQuery) {
      parameters.push(
        embeddingJson(
          normalizedQuery.embedding,
          normalizedQuery.query_text ?? ""
        )
      );
    }
    const join = hasVectorQuery
      ? "INNER JOIN knowledge_chunks_vec v ON v.chunk_id = k.chunk_id"
      : "";
    const conditions = ["k.taint_level = 'untrusted_external'"];
    if (normalizedQuery.collection_id !== undefined) {
      conditions.push("k.collection_id = ?");
      parameters.push(normalizedQuery.collection_id);
    }
    parameters.push(clampLimit(normalizedQuery.limit));
    return plainRows<KnowledgeChunkSearchResult>(
      this.#database
        .prepare(
          `SELECT k.*, ${selectSimilarity}
           FROM knowledge_chunks k
           ${join}
           WHERE ${conditions.join(" AND ")}
           ORDER BY similarity DESC, k.citation_count DESC,
                    k.chunk_index ASC
           LIMIT ?`
        )
        .all(...parameters)
    );
  }

  queryKnowledgeChunksByFts(
    query: KnowledgeChunkFtsQuery
  ): KnowledgeChunkFtsSearchResult[] {
    const matchExpression = buildFts5MatchExpression(query.query_text);
    if (matchExpression === undefined) return [];

    const conditions = [
      "knowledge_chunks_fts MATCH ?",
      "k.taint_level = 'untrusted_external'"
    ];
    const parameters: SQLInputValue[] = [matchExpression];
    if (query.collection_id !== undefined) {
      conditions.push("k.collection_id = ?");
      parameters.push(query.collection_id);
    }
    parameters.push(clampLimit(query.limit));

    return plainRows<KnowledgeChunkFtsSearchResult>(
      this.#database
        .prepare(
          `SELECT k.*, bm25(knowledge_chunks_fts) AS bm25_score
           FROM knowledge_chunks_fts
           INNER JOIN knowledge_chunks k
             ON k.chunk_id = knowledge_chunks_fts.chunk_id
           WHERE ${conditions.join(" AND ")}
           ORDER BY bm25_score ASC, k.citation_count DESC,
                    k.chunk_index ASC, k.chunk_id ASC
           LIMIT ?`
        )
        .all(...parameters)
    );
  }

  listCitedKnowledgeChunks(collectionId: string): KnowledgeChunk[] {
    return plainRows<KnowledgeChunk>(
      this.#database
        .prepare(
          `SELECT * FROM knowledge_chunks
           WHERE collection_id = ?
             AND citation_count > 0
             AND taint_level = 'untrusted_external'
           ORDER BY citation_count DESC, last_cited_ts_ms DESC,
                    chunk_index ASC, chunk_id ASC`
        )
        .all(collectionId)
    );
  }

  listMilestones(limit?: number): InstanceMilestone[] {
    return plainRows<InstanceMilestone>(
      this.#database
        .prepare(
          `SELECT * FROM instance_milestones_ledger
           ORDER BY unlocked_virtual_ts DESC, milestone_id ASC LIMIT ?`
        )
        .all(clampLimit(limit))
    );
  }

  getPolicyAuditMetrics(): PolicyAuditMetric[];
  getPolicyAuditMetrics(yearMonth: string): PolicyAuditMetric | undefined;
  getPolicyAuditMetrics(
    yearMonth?: string
  ): PolicyAuditMetric[] | PolicyAuditMetric | undefined {
    if (yearMonth !== undefined) {
      const row = this.#database
        .prepare(
          "SELECT * FROM policy_audit_metrics WHERE year_month = ?"
        )
        .get(yearMonth);
      return row === undefined ? undefined : plainRow<PolicyAuditMetric>(row);
    }
    return plainRows<PolicyAuditMetric>(
      this.#database
        .prepare(
          `SELECT * FROM policy_audit_metrics
           ORDER BY year_month ASC`
        )
        .all()
    );
  }

  getLastAliveHeartbeat(): number | null {
    const row = this.#database
      .prepare(
        `SELECT meta_value FROM kernel_runtime_meta
         WHERE meta_key = 'last_alive_heartbeat_ts'`
      )
      .get();
    if (row === undefined || typeof row.meta_value !== "string") return null;
    const value = Number(row.meta_value);
    return Number.isFinite(value) ? value : null;
  }

  getTablePragmaStatus(): TablePragmaStatus {
    const journalMode = this.#database.prepare("PRAGMA journal_mode").get();
    const foreignKeys = this.#database.prepare("PRAGMA foreign_keys").get();
    const secureDelete = this.#database.prepare("PRAGMA secure_delete").get();
    return {
      journal_mode:
        typeof journalMode?.journal_mode === "string"
          ? journalMode.journal_mode
          : "",
      foreign_keys: Number(foreignKeys?.foreign_keys ?? 0),
      secure_delete: Number(secureDelete?.secure_delete ?? 0)
    };
  }

  private getCheckpointByRevision(
    stateRevision: number
  ): CognitiveStateCheckpoint | undefined {
    const row = this.#database
      .prepare(
        "SELECT * FROM cognitive_state_checkpoints WHERE state_rev = ?"
      )
      .get(stateRevision);
    return row === undefined ? undefined : plainRow<CognitiveStateCheckpoint>(row);
  }
}
