import {
  VirtualClock,
  type CoordinatorDecisionTrace as KernelTurnTrace,
  type CoordinatorStorageMutator as KernelCoordinatorStorageMutator,
  type KernelReadOnlyStorageView,
  type ReadOnlyCognitiveSnapshot,
  type SessionBranchRecord,
  type SessionCheckpointNode,
  type SessionGraphStoragePort
} from "@ai0/cognition-core";
import { type ArtifactOffloadStorePort, type ExecutionIdempotencyStorePort, type StepJournalEntry, type StepJournalPort } from "@ai0/agent-core";
import { type AgentToolResult, type SuspendedTurnCheckpoint } from "@ai0/protocol";
import { CoordinatorStorageMutator } from "@ai0/storage";
import {
  computeDynamicSchemaFingerprint,
  DynamicContractConflictError,
  type ArchivedDynamicContractRecord,
  type ContractArchiveLedgerPort
} from "@ai0/extension-core";

export function createCoordinatorStorage(
  getStorage: () => CoordinatorStorageMutator,
  traces: KernelTurnTrace[]
): KernelCoordinatorStorageMutator {
  return {
    runInTransaction(operation) {
      return getStorage().runInTransaction(() => operation());
    },
    reviseBeliefLineage(input) {
      return getStorage().reviseBeliefLineage(input);
    },
    latestStateRevision() {
      const db = getStorage().sqlite;
      return Number(
        db
          .prepare(
            "SELECT MAX(rev) AS n FROM (SELECT MAX(state_rev_after) AS rev FROM event_log UNION ALL SELECT MAX(state_rev) FROM cognitive_state_checkpoints)"
          )
          .get()?.n ?? 0
      );
    },
    loadCoordinatorState() {
      const cp = getStorage().getLatestCheckpoint();
      if (!cp) return undefined;
      const data = JSON.parse(cp.working_memory_json);
      if (data.format !== "ai0.coordinator.v1" && data.format !== "ai0.coordinator.v2") return undefined;
      return data.snapshot as ReadOnlyCognitiveSnapshot;
    },
    checkpointCoordinatorState(snapshot) {
      const eventId = snapshot.D1_WORKING_TURN.recent_turns.at(-1)?.event_id.replace(/:w1$/, "") ?? "";
      getStorage().saveCheckpoint({
        state_rev: snapshot.state_rev,
        virtual_ts_ms: getStorage().getEventById(eventId)?.virtual_ts_ms ?? 0,
        caused_by_event_id: eventId,
        continuous_states_json: JSON.stringify(snapshot.D2_CONTINUOUS_STATES.values),
        state_attributions_json: JSON.stringify(snapshot.D2_CONTINUOUS_STATES.attributions),
        relationship_json: "{}",
        user_model_json: "{}",
        working_memory_json: JSON.stringify({ format: "ai0.coordinator.v2", snapshot }),
        hibernation_intervals_json: "[]"
      });
    },
    applyMemoryProjection(proposal) {
      if (!proposal.source_event_ids.length || typeof proposal.content_text !== "string") return;
      const event = getStorage().getEventById(proposal.source_event_ids[0]!);
      if (!event || event.redacted_at_ts_ms !== null) return;
      const firsthand = proposal.epistemic_type === "observed_firsthand";
      const id = (firsthand ? "mem_consolidated_" : "mem_reported_") + event.event_id;
      if (getStorage().sqlite.prepare("SELECT 1 FROM memories WHERE memory_id=?").get(id)) return;
      getStorage().insertMemoryWithLineage(
        {
          memory_id: id,
          memory_tier: "episodic_experience",
          epistemic_type: firsthand ? "observed_firsthand" : "reported_hearsay",
          attributed_principal: event.principal_id,
          visibility_scope: event.audience_scope,
          taint_level: firsthand && event.principal_trust === "owner_verified" ? "trusted_owner" : "untrusted_external",
          content_text: proposal.content_text,
          created_virtual_ts: event.virtual_ts_ms,
          last_recalled_ts: event.virtual_ts_ms,
          valid_from_virtual_ts: event.virtual_ts_ms,
          created_at_rev: event.state_rev_after
        },
        proposal.source_event_ids.map((parent_id) => ({
          parent_type: "event",
          parent_id,
          relation_type: "derived_from"
        }))
      );
    },
    getEventById(eventId) {
      const event = getStorage().getEventById(eventId);
      return (
        event && {
          event_id: event.event_id,
          redacted_at_ts_ms: event.redacted_at_ts_ms,
          principal_trust: event.principal_trust,
          event_type: event.event_category,
          virtual_ts_ms: event.virtual_ts_ms,
          payload: { summary_text: event.summary_text }
        }
      );
    },
    saveTurnDecisionTrace(trace) {
      traces.push(trace);
    }
  };
}

export function createReadOnlyView(getStorage: () => CoordinatorStorageMutator): KernelReadOnlyStorageView {
  const record = (value: object): Readonly<Record<string, unknown>> => Object.fromEntries(Object.entries(value));
  return {
    listEvents: (query) =>
      query?.archived === false
        ? getStorage()
            .sqlite.prepare(
              "SELECT e.* FROM event_log e WHERE event_category='perception_committed' AND redacted_at_ts_ms IS NULL AND NOT EXISTS (SELECT 1 FROM memories WHERE memory_id='mem_consolidated_' || e.event_id) ORDER BY event_seq"
            )
            .all()
        : getStorage()
            .listEvents()
            .filter((event) => event.redacted_at_ts_ms === null)
            .map(record),
    getEventById: (eventId) => {
      const event = getStorage().getEventById(eventId);
      return event ? record(event) : undefined;
    }
  };
}

export function createContractArchiveLedger(
  getStorage: () => CoordinatorStorageMutator,
  clock: VirtualClock
): ContractArchiveLedgerPort {
  const initialized = new WeakSet<CoordinatorStorageMutator>();
  const archiveStorage = () => {
    const storage = getStorage();
    if (!initialized.has(storage)) {
      storage.backfillArchivedDynamicContractFingerprints(raw =>
        computeDynamicSchemaFingerprint(JSON.parse(raw) as Record<string, unknown>)
      );
      initialized.add(storage);
    }
    return storage;
  };
  archiveStorage();
  const rowToRecord = (
    row: NonNullable<ReturnType<CoordinatorStorageMutator["getArchivedDynamicContractRecord"]>>
  ): ArchivedDynamicContractRecord => {
    const dotIdx = row.contract_id.lastIndexOf(".");
    const namespace = dotIdx > 0 ? row.contract_id.slice(0, dotIdx) : "default";
    const name = dotIdx > 0 ? row.contract_id.slice(dotIdx + 1) : row.contract_id;
    const jsonSchema = JSON.parse(row.json_schema) as Record<string, unknown>;
    return {
      id: row.contract_key,
      kind: row.plane as ArchivedDynamicContractRecord["kind"],
      namespace,
      name,
      version: row.version,
      tier: row.tier as ArchivedDynamicContractRecord["tier"],
      ...(row.description ? { description: row.description } : {}),
      jsonSchema,
      schemaFingerprint: row.schema_fingerprint ?? computeDynamicSchemaFingerprint(jsonSchema),
      originPackageId: row.origin_package_id
    };
  };
  return {
    saveContracts(records) {
      archiveStorage().runInTransaction(storage => {
        for (const record of records) {
          const existing = storage.getArchivedDynamicContractRecord(record.id);
          if (existing && rowToRecord(existing).schemaFingerprint !== record.schemaFingerprint) {
            throw new DynamicContractConflictError(record.id, [existing.origin_package_id]);
          }
          storage.archiveDynamicContractRecord({
            contract_key: record.id,
            plane: record.kind,
            contract_id: `${record.namespace}.${record.name}`,
            version: record.version,
            origin_package_id: record.originPackageId,
            description: record.description ?? null,
            json_schema: existing?.json_schema ?? JSON.stringify(record.jsonSchema),
            archived_at_ms: clock.nowMs(),
            tier: record.tier,
            schema_fingerprint: record.schemaFingerprint
          });
        }
      });
    },
    getArchivedContract(id) {
      const row = archiveStorage().getArchivedDynamicContractRecord(id);
      return row ? rowToRecord(row) : undefined;
    },
    listArchivedContracts(kind) {
      const all = archiveStorage().listArchivedDynamicContractRecords().map(rowToRecord);
      return kind ? all.filter((item) => item.kind === kind) : all;
    }
  };
}

export function createSessionGraphStorage(getStorage: () => CoordinatorStorageMutator): SessionGraphStoragePort {
  return {
    saveSession(session: SessionBranchRecord) {
      getStorage().saveSessionRecord({
        session_id: session.sessionId,
        title: session.title,
        channel_id: session.channelId,
        audience_scope: session.audienceScope,
        parent_session_id: session.parentSessionId,
        forked_from_checkpoint: session.forkedFromCheckpointId,
        head_checkpoint_id: session.headCheckpointId,
        created_at_ms: session.createdAtMs,
        updated_at_ms: session.updatedAtMs,
        status: session.status,
        preempted_goals_json: JSON.stringify(session.preemptedGoalStack)
      });
    },
    getSession(sessionId: string) {
      const row = getStorage().getSessionRecord(sessionId);
      if (!row) return undefined;
      return {
        sessionId: row.session_id,
        title: row.title,
        channelId: row.channel_id,
        audienceScope: row.audience_scope,
        parentSessionId: row.parent_session_id ?? null,
        forkedFromCheckpointId: row.forked_from_checkpoint ?? null,
        headCheckpointId: row.head_checkpoint_id ?? null,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
        status: row.status,
        preemptedGoalStack: JSON.parse(row.preempted_goals_json)
      };
    },
    listSessions() {
      return getStorage()
        .listSessionRecords()
        .map((row) => ({
          sessionId: row.session_id,
          title: row.title,
          channelId: row.channel_id,
          audienceScope: row.audience_scope,
          parentSessionId: row.parent_session_id ?? null,
          forkedFromCheckpointId: row.forked_from_checkpoint ?? null,
          headCheckpointId: row.head_checkpoint_id ?? null,
          createdAtMs: row.created_at_ms,
          updatedAtMs: row.updated_at_ms,
          status: row.status,
          preemptedGoalStack: JSON.parse(row.preempted_goals_json)
        }));
    },
    saveCheckpoint(node: SessionCheckpointNode) {
      getStorage().saveSessionCheckpointRecord({
        checkpoint_id: node.checkpointId,
        session_id: node.sessionId,
        parent_checkpoint_id: node.parentCheckpointId,
        turn_index: node.turnIndex,
        state_rev: node.stateRev,
        created_at_ms: node.createdAtMs,
        user_text: node.userText ?? null,
        assistant_text: node.assistantText ?? null,
        rounds_json: JSON.stringify(node.rounds),
        provenance_json: JSON.stringify(node.contextProvenance ?? null),
        taint_watermark: node.taintWatermark,
        metadata_json: JSON.stringify(node.metadata ?? {})
      });
    },
    getCheckpoint(checkpointId: string) {
      const row = getStorage().getSessionCheckpointRecord(checkpointId);
      if (!row) return undefined;
      return {
        checkpointId: row.checkpoint_id,
        sessionId: row.session_id,
        parentCheckpointId: row.parent_checkpoint_id ?? null,
        turnIndex: row.turn_index,
        stateRev: row.state_rev,
        createdAtMs: row.created_at_ms,
        ...(row.user_text !== null ? { userText: row.user_text } : {}),
        ...(row.assistant_text !== null ? { assistantText: row.assistant_text } : {}),
        rounds: JSON.parse(row.rounds_json),
        ...(row.provenance_json ? { contextProvenance: JSON.parse(row.provenance_json) ?? undefined } : {}),
        taintWatermark: row.taint_watermark,
        ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) } : {})
      };
    },
    listCheckpointsForSession(sessionId: string) {
      return getStorage()
        .listSessionCheckpointRecords(sessionId)
        .map((row) => ({
          checkpointId: row.checkpoint_id,
          sessionId: row.session_id,
          parentCheckpointId: row.parent_checkpoint_id ?? null,
          turnIndex: row.turn_index,
          stateRev: row.state_rev,
          createdAtMs: row.created_at_ms,
          ...(row.user_text !== null ? { userText: row.user_text } : {}),
          ...(row.assistant_text !== null ? { assistantText: row.assistant_text } : {}),
          rounds: JSON.parse(row.rounds_json),
          ...(row.provenance_json ? { contextProvenance: JSON.parse(row.provenance_json) ?? undefined } : {}),
          taintWatermark: row.taint_watermark,
          ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) } : {})
        }));
    }
  };
}

export function createArtifactStore(getStorage: () => CoordinatorStorageMutator): ArtifactOffloadStorePort {
  return {
    saveArtifact: entry => getStorage().saveToolResultArtifact(entry),
    getArtifact: id => getStorage().getToolResultArtifact(id),
    hasArtifact: (id, scope) => getStorage().hasToolResultArtifact(id, scope),
    listArtifacts: () => getStorage().listToolResultArtifacts(),
    hasArtifactsForScope: scope => getStorage().hasToolResultArtifactsForScope(scope)
  };
}

export function createStepJournalStorage(
  getStorage: () => CoordinatorStorageMutator,
  clock: VirtualClock
): StepJournalPort {
  return {
    appendStep(entry: StepJournalEntry) {
      getStorage().appendStepJournalRecord({
        run_id: entry.runId,
        step_index: entry.step,
        canonical_round_json: JSON.stringify(entry.canonicalRound),
        projected_round_json: JSON.stringify(entry.projectedRound),
        manifest_json: JSON.stringify(entry.manifest),
        created_virtual_ts: clock.nowMs()
      });
    },
    loadSteps(runId: string) {
      return getStorage()
        .listStepJournalRecords(runId)
        .map((row) => ({
          runId: row.run_id,
          step: row.step_index,
          canonicalRound: JSON.parse(row.canonical_round_json),
          projectedRound: JSON.parse(row.projected_round_json),
          manifest: JSON.parse(row.manifest_json)
        }));
    },
    saveSuspendedCheckpoint(checkpoint) {
      getStorage().saveSuspendedTurnCheckpointJson(
        checkpoint.checkpointId,
        checkpoint.runId,
        JSON.stringify(checkpoint),
        clock.nowMs()
      );
    },
    loadSuspendedCheckpoint(checkpointId: string) {
      const json = getStorage().getSuspendedTurnCheckpointJson(checkpointId);
      return json ? (JSON.parse(json) as SuspendedTurnCheckpoint) : undefined;
    },
    deleteSuspendedCheckpoint(checkpointId: string) {
      getStorage().deleteSuspendedTurnCheckpointJson(checkpointId);
    }
  };
}

export function createIdempotencyStore(
  getStorage: () => CoordinatorStorageMutator,
  clock: VirtualClock
): ExecutionIdempotencyStorePort {
  return {
    get(key) {
      const row = getStorage().getToolExecutionIdempotency(key);
      if (!row) return undefined;
      return {
        idempotencyKey: row.idempotency_key,
        scopeId: row.scope_id,
        stepIndex: row.recorded_at_step,
        callOrdinal: 0,
        toolName: row.tool_name,
        inputHash: row.input_hash,
        result: JSON.parse(row.result_json) as AgentToolResult,
        recordedAtStep: row.recorded_at_step
      };
    },
    set(entry) {
      getStorage().saveToolExecutionIdempotency({
        idempotency_key: entry.idempotencyKey,
        scope_id: entry.scopeId,
        tool_name: entry.toolName,
        input_hash: entry.inputHash,
        result_json: JSON.stringify(entry.result),
        recorded_at_step: entry.recordedAtStep,
        created_virtual_ts: clock.nowMs()
      });
    },
    listByScope(scopeId) {
      return getStorage()
        .listToolExecutionIdempotencyByScope(scopeId)
        .map((row) => ({
          idempotencyKey: row.idempotency_key,
          scopeId: row.scope_id,
          stepIndex: row.recorded_at_step,
          callOrdinal: 0,
          toolName: row.tool_name,
          inputHash: row.input_hash,
          result: JSON.parse(row.result_json) as AgentToolResult,
          recordedAtStep: row.recorded_at_step
        }));
    }
  };
}
