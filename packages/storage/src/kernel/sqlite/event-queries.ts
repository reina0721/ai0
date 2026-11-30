import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { VerifiableTurnTraceSchema, type AudienceScope, type ChannelRunProcess, type VerifiableTurnTrace } from "@kernelbrand/protocol";
import type { EventListQuery, EventLogEntry, StoredEventLogEntry } from "../event-log/index.js";
import type { TurnTraceDeliveryReceipt } from "./database-driver.js";
import { TARGET_INSTANCE_STORAGE_KEY, clampLimit, plainRow, plainRows } from "./sqlite-values.js";

export function appendEvent(db: DatabaseSync, event: EventLogEntry): StoredEventLogEntry {
  db
    .prepare(
      `INSERT INTO event_log (
        event_id, wall_ts_ms, virtual_ts_ms, source_channel_id,
        principal_id, principal_trust, venue_type, audience_scope,
        event_category, modality, summary_text, payload_json,
        state_rev_after, active_modules_mask, redacted_at_ts_ms,
        redacted_by_event
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      event.event_id,
      event.wall_ts_ms,
      event.virtual_ts_ms,
      event.source_channel_id,
      event.principal_id,
      event.principal_trust,
      event.venue_type,
      event.audience_scope,
      event.event_category,
      event.modality,
      event.summary_text,
      event.payload_json,
      event.state_rev_after,
      event.active_modules_mask,
      event.redacted_at_ts_ms ?? null,
      event.redacted_by_event ?? null
    );

  const stored = getEventById(db, event.event_id);
  if (stored === undefined) throw new Error("Appended event could not be read back.");
  return stored;
}

export function bindChannelPrincipal(
  db: DatabaseSync,
  channelId: string,
  externalId: string,
  principalId: string
): void {
  db
    .prepare(
      `INSERT INTO channel_principal_bindings (channel_id, external_id, principal_id)
       VALUES (?, ?, ?)
       ON CONFLICT(channel_id, external_id) DO UPDATE SET principal_id = excluded.principal_id`
    )
    .run(channelId, externalId, principalId);
}

export function resolveChannelPrincipal(
  db: DatabaseSync,
  channelId: string,
  externalId: string
): string | undefined {
  const row = db
    .prepare(
      `SELECT principal_id FROM channel_principal_bindings
       WHERE channel_id = ? AND external_id = ?`
    )
    .get(channelId, externalId);
  return typeof row?.principal_id === "string" ? row.principal_id : undefined;
}

export function saveTurnDecisionTrace(db: DatabaseSync, trace: VerifiableTurnTrace): VerifiableTurnTrace {
  const validatedTrace = VerifiableTurnTraceSchema.parse(trace);
  const storedStepOne = {
    ...validatedTrace.steps.step1_perception,
    [TARGET_INSTANCE_STORAGE_KEY]: validatedTrace.target_instance
  };
  db
    .prepare(
      `INSERT INTO turn_decision_traces (
        trace_id, turn_event_id, virtual_ts_ms, state_rev_before,
        state_rev_after, step1_perception_json, step2_gate_safety_json,
        step3_memory_recall_json, step4_continuous_state_json,
        step5_strategy_proposal_json, step6_tool_auth_json,
        step7_emitted_intent_json, step8_delivery_receipt_json,
        extension_metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(trace_id) DO UPDATE SET
        turn_event_id = excluded.turn_event_id,
        virtual_ts_ms = excluded.virtual_ts_ms,
        state_rev_before = excluded.state_rev_before,
        state_rev_after = excluded.state_rev_after,
        step1_perception_json = excluded.step1_perception_json,
        step2_gate_safety_json = excluded.step2_gate_safety_json,
        step3_memory_recall_json = excluded.step3_memory_recall_json,
        step4_continuous_state_json = excluded.step4_continuous_state_json,
        step5_strategy_proposal_json = excluded.step5_strategy_proposal_json,
        step6_tool_auth_json = excluded.step6_tool_auth_json,
        step7_emitted_intent_json = excluded.step7_emitted_intent_json,
        step8_delivery_receipt_json = excluded.step8_delivery_receipt_json,
        extension_metadata_json = excluded.extension_metadata_json`
    )
    .run(
      validatedTrace.trace_id,
      validatedTrace.turn_event_id,
      validatedTrace.virtual_ts_ms,
      validatedTrace.state_rev_before,
      validatedTrace.state_rev_after,
      JSON.stringify(storedStepOne),
      JSON.stringify(validatedTrace.steps.step2_gate_safety),
      JSON.stringify(validatedTrace.steps.step3_memory_recall),
      JSON.stringify(validatedTrace.steps.step4_continuous_state),
      JSON.stringify(validatedTrace.steps.step5_strategy_proposal),
      JSON.stringify(validatedTrace.steps.step6_tool_auth),
      JSON.stringify(validatedTrace.steps.step7_emitted_intent),
      validatedTrace.steps.step8_delivery_receipt === null
        ? null
        : JSON.stringify(validatedTrace.steps.step8_delivery_receipt),
      JSON.stringify(validatedTrace.steps.step5_strategy_proposal.extension_metadata ?? {})
    );
  return validatedTrace;
}

export function updateTurnTraceDeliveryReceipt(
  db: DatabaseSync,
  turnEventId: string,
  receipt: TurnTraceDeliveryReceipt
): void {
  const result = db
    .prepare(
      `UPDATE turn_decision_traces
       SET step8_delivery_receipt_json = ?
       WHERE turn_event_id = ?`
    )
    .run(JSON.stringify(receipt), turnEventId);
  if (Number(result.changes) === 0) {
    throw new Error(`Cannot update trace for missing event: ${turnEventId}`);
  }
}

export function listEvents(db: DatabaseSync, query: EventListQuery = {}): StoredEventLogEntry[] {
  const conditions: string[] = [];
  const parameters: SQLInputValue[] = [];
  if (query.after_event_seq !== undefined) {
    conditions.push("event_seq > ?");
    parameters.push(query.after_event_seq);
  }
  if (query.audience_scope !== undefined) {
    conditions.push("audience_scope = ?");
    parameters.push(query.audience_scope);
  }
  if (query.event_category !== undefined) {
    conditions.push("event_category = ?");
    parameters.push(query.event_category);
  }
  const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
  parameters.push(clampLimit(query.limit));
  const rows = db
    .prepare(
      `SELECT * FROM event_log ${where}
       ORDER BY event_seq ASC LIMIT ?`
    )
    .all(...parameters);
  return plainRows<StoredEventLogEntry>(rows);
}

export function getEventById(db: DatabaseSync, eventId: string): StoredEventLogEntry | undefined {
  const row = db
    .prepare("SELECT * FROM event_log WHERE event_id = ?")
    .get(eventId);
  return row === undefined ? undefined : plainRow<StoredEventLogEntry>(row);
}

export function listDecisionTraces(db: DatabaseSync, limit?: number): VerifiableTurnTrace[] {
  const rows = db
    .prepare(
      `SELECT * FROM turn_decision_traces
       ORDER BY virtual_ts_ms DESC, trace_id DESC LIMIT ?`
    )
    .all(clampLimit(limit));
  return rows.map((row) => deserializeTurnTrace(row));
}

export function listChannelDecisionTraces(
  db: DatabaseSync,
  channelId: string,
  limit = 50,
  audienceScope: AudienceScope = "only_owner",
  principalId?: string,
  thread?: string
): VerifiableTurnTrace[] {
  const rows = db
    .prepare(
      `SELECT trace.* FROM turn_decision_traces AS trace
       JOIN event_log AS event ON event.event_id = trace.turn_event_id
       WHERE event.source_channel_id = ?
         AND event.audience_scope = ?
         AND event.redacted_at_ts_ms IS NULL
         AND (? IS NULL OR event.principal_id = ?)
         AND (json_extract(event.payload_json,'$.thread') IS ?)
       ORDER BY event.event_seq DESC LIMIT ?`
    )
    .all(channelId, audienceScope, principalId ?? null, principalId ?? null, thread ?? null, clampLimit(limit));
  return rows.map((row) => deserializeTurnTrace(row));
}

export function listChannelRunEvents(db: DatabaseSync, channelId: string, audience: AudienceScope, principal?: string, thread?: string): StoredEventLogEntry[] {
  return plainRows<StoredEventLogEntry>(db.prepare(
    `SELECT e.* FROM event_log e WHERE e.source_channel_id=? AND e.audience_scope=?
     AND (? IS NULL OR e.principal_id=?) AND json_extract(e.payload_json,'$.thread') IS ?
     AND e.redacted_at_ts_ms IS NULL AND (
       EXISTS (SELECT 1 FROM turn_decision_traces t WHERE t.turn_event_id=e.event_id) OR
       json_extract(e.payload_json,'$.channel_run_status') IN ('cancelled','failed','held_pending_compliant_channel','suspended_for_approval'))
     ORDER BY e.event_seq DESC LIMIT 50`
  ).all(channelId, audience, principal ?? null, principal ?? null, thread ?? null));
}

export function getChannelGreeting(db: DatabaseSync, channelId: string, audience: AudienceScope, principal: string, thread?: string) {
  const selected = db.prepare(
    `SELECT json_extract(payload_json,'$.greeting_index') AS greeting_index,
            json_extract(payload_json,'$.greeting_revision') AS greeting_revision
       FROM event_log WHERE source_channel_id=? AND principal_id=? AND audience_scope=?
        AND json_extract(payload_json,'$.thread') IS ?
        AND redacted_at_ts_ms IS NULL
        AND json_extract(payload_json,'$.channel_process_redacted') IS NULL
        AND json_extract(payload_json,'$.greeting_revision') IS NOT NULL
       ORDER BY event_seq DESC LIMIT 1`
  ).get(channelId, principal, audience, thread ?? null);
  const index = selected?.greeting_index;
  const revision = selected?.greeting_revision;
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && typeof revision === "string"
    ? { index, revision }
    : undefined;
}

export function saveChannelRunProcess(db: DatabaseSync, eventId: string, process: ChannelRunProcess): void {
  db.prepare(
    `INSERT OR REPLACE INTO channel_run_process(event_id, snapshot_json)
     SELECT event_id, ? FROM event_log WHERE event_id = ? AND redacted_at_ts_ms IS NULL
     AND json_extract(payload_json,'$.channel_process_redacted') IS NULL`
  ).run(JSON.stringify(process), eventId);
}

export function getChannelRunProcess(db: DatabaseSync, eventId: string): ChannelRunProcess | undefined {
  const row = db.prepare("SELECT snapshot_json FROM channel_run_process WHERE event_id = ?").get(eventId);
  return row ? JSON.parse(String(row.snapshot_json)) as ChannelRunProcess : undefined;
}

export function holdChannelRunIntent(db: DatabaseSync, channelId: string, eventId: string, intent: import("@kernelbrand/protocol").CommunicativeIntentEnvelope): void {
  db.prepare(
    `UPDATE event_log SET payload_json = json_set(payload_json, '$.channel_run_status', 'held_pending_compliant_channel',
       '$.pending_intent', json(?))
     WHERE event_id = ? AND source_channel_id = ? AND redacted_at_ts_ms IS NULL
       AND json_extract(payload_json,'$.channel_process_redacted') IS NULL`
  ).run(JSON.stringify({ id: intent.intentId, kind: intent.intent, correlation: intent.correlationEventId,
    constraints: intent.deliveryConstraints }), eventId, channelId);
}

export function markChannelRunEnded(
  db: DatabaseSync,
  channelId: string,
  eventId: string,
  status: "cancelled" | "failed"
): void {
  db.prepare(
    `UPDATE event_log SET payload_json = json_set(json_remove(payload_json, '$.pending_intent', '$.channel_suspension'), '$.channel_run_status', ?)
     WHERE event_id = ? AND source_channel_id = ?
       AND redacted_at_ts_ms IS NULL`
  ).run(status, eventId, channelId);
}

export function pauseChannelRun(db: DatabaseSync, channelId: string, eventId: string, checkpointId: string, suspensionKind: string): boolean {
  const result = db.prepare(`UPDATE event_log
    SET payload_json = json_set(payload_json, '$.channel_run_status', 'suspended_for_approval', '$.channel_suspension', json(?))
    WHERE event_id = ? AND source_channel_id = ? AND redacted_at_ts_ms IS NULL
      AND json_extract(payload_json, '$.channel_process_redacted') IS NULL
      AND COALESCE(json_extract(payload_json, '$.channel_run_status'), '') <> 'cancelled'`)
    .run(JSON.stringify({ checkpointId, suspensionKind }), eventId, channelId);
  return result.changes === 1;
}

export function clearChannelSuspension(db: DatabaseSync, eventId: string, checkpointId: string): void {
  db.prepare(`UPDATE event_log SET payload_json = json_remove(payload_json, '$.channel_run_status', '$.channel_suspension')
    WHERE event_id = ? AND redacted_at_ts_ms IS NULL AND json_extract(payload_json, '$.channel_suspension.checkpointId') = ?`)
    .run(eventId, checkpointId);
}

export function getDecisionTraceByEvent(db: DatabaseSync, eventId: string): VerifiableTurnTrace | undefined {
  const row = db
    .prepare(
      `SELECT * FROM turn_decision_traces
       WHERE turn_event_id = ?
       ORDER BY virtual_ts_ms DESC LIMIT 1`
    )
    .get(eventId);
  return row === undefined ? undefined : deserializeTurnTrace(row);
}

function deserializeTurnTrace(
  row: Record<string, SQLOutputValue>
): VerifiableTurnTrace {
  const storedStepOne: unknown = JSON.parse(String(row.step1_perception_json));
  if (
    storedStepOne === null ||
    typeof storedStepOne !== "object" ||
    Array.isArray(storedStepOne)
  ) {
    throw new Error("Stored turn trace step 1 is not a JSON object.");
  }
  const stepOneRecord = { ...storedStepOne } as Record<string, unknown>;
  const targetInstance =
    typeof stepOneRecord[TARGET_INSTANCE_STORAGE_KEY] === "string"
      ? stepOneRecord[TARGET_INSTANCE_STORAGE_KEY]
      : "live";
  delete stepOneRecord[TARGET_INSTANCE_STORAGE_KEY];

  return VerifiableTurnTraceSchema.parse({
    trace_id: String(row.trace_id),
    target_instance: targetInstance,
    turn_event_id: String(row.turn_event_id),
    virtual_ts_ms: Number(row.virtual_ts_ms),
    state_rev_before: Number(row.state_rev_before),
    state_rev_after: Number(row.state_rev_after),
    steps: {
      step1_perception: stepOneRecord,
      step2_gate_safety: JSON.parse(String(row.step2_gate_safety_json)),
      step3_memory_recall: JSON.parse(String(row.step3_memory_recall_json)),
      step4_continuous_state: JSON.parse(String(row.step4_continuous_state_json)),
      step5_strategy_proposal: JSON.parse(
        String(row.step5_strategy_proposal_json)
      ),
      step6_tool_auth: JSON.parse(String(row.step6_tool_auth_json)),
      step7_emitted_intent: JSON.parse(
        String(row.step7_emitted_intent_json)
      ),
      step8_delivery_receipt:
        row.step8_delivery_receipt_json === null
          ? null
          : JSON.parse(String(row.step8_delivery_receipt_json))
    }
  });
}
