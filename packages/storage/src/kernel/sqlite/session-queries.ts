import type { DatabaseSync } from "node:sqlite";
import type { PendingApprovalSummary } from "@ai0/protocol";
import type { StoredSessionRecord, StoredSessionCheckpointRecord, StoredStepJournalRecord, StoredToolExecutionIdempotency } from "./database-driver.js";
import { plainRow, plainRows } from "./sqlite-values.js";

export function saveToolExecutionIdempotency(db: DatabaseSync, entry: StoredToolExecutionIdempotency): void {
  db
    .prepare(
      `INSERT INTO tool_execution_idempotency (
        idempotency_key, scope_id, tool_name, input_hash,
        result_json, recorded_at_step, created_virtual_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(idempotency_key) DO UPDATE SET
        result_json = excluded.result_json,
        recorded_at_step = excluded.recorded_at_step`
    )
    .run(
      entry.idempotency_key,
      entry.scope_id,
      entry.tool_name,
      entry.input_hash,
      entry.result_json,
      entry.recorded_at_step,
      entry.created_virtual_ts
    );
}

export function getToolExecutionIdempotency(
  db: DatabaseSync,
  idempotencyKey: string
): StoredToolExecutionIdempotency | undefined {
  const row = db
    .prepare(
      `SELECT * FROM tool_execution_idempotency WHERE idempotency_key = ?`
    )
    .get(idempotencyKey);
  return row === undefined
    ? undefined
    : plainRow<StoredToolExecutionIdempotency>(row);
}

export function listToolExecutionIdempotencyByScope(
  db: DatabaseSync,
  scopeId: string
): StoredToolExecutionIdempotency[] {
  const rows = db
    .prepare(
      `SELECT * FROM tool_execution_idempotency
       WHERE scope_id = ?
       ORDER BY recorded_at_step ASC`
    )
    .all(scopeId);
  return plainRows<StoredToolExecutionIdempotency>(rows);
}

export function saveSessionRecord(db: DatabaseSync, record: StoredSessionRecord): void {
  db
    .prepare(
      `INSERT INTO sessions (
        session_id, title, channel_id, audience_scope,
        parent_session_id, forked_from_checkpoint, head_checkpoint_id,
        created_at_ms, updated_at_ms, status, preempted_goals_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title = excluded.title,
        channel_id = excluded.channel_id,
        audience_scope = excluded.audience_scope,
        parent_session_id = excluded.parent_session_id,
        forked_from_checkpoint = excluded.forked_from_checkpoint,
        head_checkpoint_id = excluded.head_checkpoint_id,
        updated_at_ms = excluded.updated_at_ms,
        status = excluded.status,
        preempted_goals_json = excluded.preempted_goals_json`
    )
    .run(
      record.session_id,
      record.title,
      record.channel_id,
      record.audience_scope,
      record.parent_session_id,
      record.forked_from_checkpoint,
      record.head_checkpoint_id,
      record.created_at_ms,
      record.updated_at_ms,
      record.status,
      record.preempted_goals_json
    );
}

export function getSessionRecord(db: DatabaseSync, sessionId: string): StoredSessionRecord | undefined {
  const row = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
  return row ? plainRow<StoredSessionRecord>(row) : undefined;
}

export function listSessionRecords(db: DatabaseSync): StoredSessionRecord[] {
  return plainRows<StoredSessionRecord>(
    db.prepare("SELECT * FROM sessions ORDER BY updated_at_ms DESC, session_id ASC").all()
  );
}

export function saveSessionCheckpointRecord(db: DatabaseSync, record: StoredSessionCheckpointRecord): void {
  db
    .prepare(
      `INSERT OR REPLACE INTO session_checkpoints (
        checkpoint_id, session_id, parent_checkpoint_id, turn_index,
        state_rev, created_at_ms, user_text, assistant_text,
        rounds_json, provenance_json, taint_watermark, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      record.checkpoint_id,
      record.session_id,
      record.parent_checkpoint_id,
      record.turn_index,
      record.state_rev,
      record.created_at_ms,
      record.user_text,
      record.assistant_text,
      record.rounds_json,
      record.provenance_json,
      record.taint_watermark,
      record.metadata_json
    );
}

export function getSessionCheckpointRecord(db: DatabaseSync, checkpointId: string): StoredSessionCheckpointRecord | undefined {
  const row = db.prepare("SELECT * FROM session_checkpoints WHERE checkpoint_id = ?").get(checkpointId);
  return row ? plainRow<StoredSessionCheckpointRecord>(row) : undefined;
}

export function listSessionCheckpointRecords(db: DatabaseSync, sessionId: string): StoredSessionCheckpointRecord[] {
  return plainRows<StoredSessionCheckpointRecord>(
    db
      .prepare("SELECT * FROM session_checkpoints WHERE session_id = ? ORDER BY turn_index ASC")
      .all(sessionId)
  );
}

export function appendStepJournalRecord(db: DatabaseSync, record: StoredStepJournalRecord): void {
  db
    .prepare(
      `INSERT OR REPLACE INTO step_execution_journal (
        run_id, step_index, canonical_round_json, projected_round_json,
        manifest_json, created_virtual_ts
      ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      record.run_id,
      record.step_index,
      record.canonical_round_json,
      record.projected_round_json,
      record.manifest_json,
      record.created_virtual_ts
    );
}

export function listStepJournalRecords(db: DatabaseSync, runId: string): StoredStepJournalRecord[] {
  return plainRows<StoredStepJournalRecord>(
    db
      .prepare("SELECT * FROM step_execution_journal WHERE run_id = ? ORDER BY step_index ASC")
      .all(runId)
  );
}

export function saveSuspendedTurnCheckpointJson(db: DatabaseSync, checkpointId: string, runId: string, payloadJson: string, createdVirtualTs: number): void {
  db
    .prepare(
      `INSERT OR REPLACE INTO suspended_turn_checkpoints (checkpoint_id, run_id, payload_json, created_virtual_ts)
       VALUES (?, ?, ?, ?)`
    )
    .run(checkpointId, runId, payloadJson, createdVirtualTs);
}

export function getSuspendedTurnCheckpointJson(db: DatabaseSync, checkpointId: string): string | undefined {
  const row = db
    .prepare("SELECT payload_json FROM suspended_turn_checkpoints WHERE checkpoint_id = ?")
    .get(checkpointId);
  return typeof row?.payload_json === "string" ? row.payload_json : undefined;
}

export function deleteSuspendedTurnCheckpointJson(db: DatabaseSync, checkpointId: string): void {
  db.prepare("DELETE FROM suspended_turn_checkpoints WHERE checkpoint_id = ?").run(checkpointId);
}

export function listPendingApprovalSummaries(
  db: DatabaseSync,
  options: {
    readonly sessionId?: string;
    readonly limit: number;
    readonly before?: Pick<PendingApprovalSummary, "checkpointId" | "createdAtMs">;
  }
): { approvals: PendingApprovalSummary[]; total: number } {
  const filters = [
    "payloadId = checkpointId",
    "version = 1",
    "typeof(sessionId) = 'text'",
    "sessionId <> ''",
    "typeof(toolName) = 'text'",
    "toolName <> ''"
  ];
  const params: (number | string)[] = [];
  if (options.sessionId !== undefined) {
    filters.push("sessionId = ?");
    params.push(options.sessionId);
  }
  if (options.before) {
    params.push(options.before.createdAtMs, options.before.checkpointId);
  }
  params.push(options.limit);
  type EmptyPage = Record<keyof PendingApprovalSummary, null>;
  type CountedApproval = (PendingApprovalSummary | EmptyPage) & { total: number };
  const rows = plainRows<CountedApproval>(db.prepare(`
    WITH valid AS (
      SELECT checkpoint_id, created_virtual_ts,
        CASE WHEN json_valid(payload_json) THEN payload_json END AS payload
      FROM suspended_turn_checkpoints
    ), summaries AS (
      SELECT checkpoint_id AS checkpointId, created_virtual_ts AS createdAtMs,
        json_extract(payload, '$.recoveryContext.sessionId') AS sessionId,
        json_extract(payload, '$.blockedCall.name') AS toolName,
        json_extract(payload, '$.checkpointId') AS payloadId,
        json_extract(payload, '$.recoveryContext.version') AS version
      FROM valid
    ), matching AS (
      SELECT checkpointId, sessionId, toolName, createdAtMs
      FROM summaries WHERE ${filters.join(" AND ")}
    ), page AS (
      SELECT * FROM matching
      ${options.before ? "WHERE (createdAtMs, checkpointId) < (?, ?)" : ""}
      ORDER BY createdAtMs DESC, checkpointId DESC
      LIMIT ?
    )
    SELECT page.*, totals.total
    FROM (SELECT COUNT(*) AS total FROM matching) AS totals
    LEFT JOIN page ON TRUE
    ORDER BY createdAtMs DESC, checkpointId DESC
  `).all(...params));
  return {
    total: rows[0]!.total,
    approvals: rows.flatMap(({ total: _total, ...row }) => row.checkpointId === null ? [] : [row])
  };
}
