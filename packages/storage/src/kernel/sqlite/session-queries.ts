import type { DatabaseSync } from "node:sqlite";
import { AgentUserQuestionsSchema, type PendingApprovalSummary } from "@kernelbrand/protocol";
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
        created_at_ms, updated_at_ms, status, preempted_goals_json, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title = excluded.title,
        channel_id = excluded.channel_id,
        audience_scope = excluded.audience_scope,
        parent_session_id = excluded.parent_session_id,
        forked_from_checkpoint = excluded.forked_from_checkpoint,
        head_checkpoint_id = excluded.head_checkpoint_id,
        updated_at_ms = excluded.updated_at_ms,
        status = excluded.status,
        preempted_goals_json = excluded.preempted_goals_json,
        metadata_json = excluded.metadata_json`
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
      record.preempted_goals_json,
      record.metadata_json ?? null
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

/** Distinguish old D1 events from versioned events that may belong to an abandoned branch. */
export function checkpointedSessionSources(db: DatabaseSync, eventIds: readonly string[]): ReadonlySet<string> {
  if (!eventIds.length) return new Set();
  const rows = db.prepare(`
    SELECT DISTINCT json_extract(metadata_json, '$.replay.sourceEventId') AS event_id
    FROM session_checkpoints
    WHERE json_extract(metadata_json, '$.replay.sourceEventId') IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(eventIds));
  return new Set(rows.map(row => String(row.event_id)));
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
      `INSERT INTO suspended_turn_checkpoints (checkpoint_id, run_id, payload_json, created_virtual_ts)
       VALUES (?, ?, ?, ?) ON CONFLICT(checkpoint_id) DO UPDATE SET payload_json = excluded.payload_json`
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

export function claimSuspendedTurnCheckpoint(db: DatabaseSync, id: string, decisionJson: string, token: string, pid: number): boolean {
  const previous = db.prepare("SELECT resume_claim_token, resume_claim_pid FROM suspended_turn_checkpoints WHERE checkpoint_id = ?").get(id);
  if (!previous) return false;
  if (typeof previous.resume_claim_pid === "number") {
    try {
      process.kill(previous.resume_claim_pid, 0);
      return false;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ESRCH") return false;
    }
  }
  const claimed = db.prepare(`UPDATE suspended_turn_checkpoints
    SET resume_decision_json = ?, resume_claim_token = ?, resume_claim_pid = ?
    WHERE checkpoint_id = ? AND resume_claim_token IS ?
      AND (resume_decision_json IS NULL OR resume_decision_json = ?)`)
    .run(decisionJson, token, pid, id, previous.resume_claim_token ?? null, decisionJson);
  return claimed.changes === 1;
}

export function releaseSuspendedTurnCheckpoint(db: DatabaseSync, id: string, token: string): void {
  db.prepare(`UPDATE suspended_turn_checkpoints SET resume_claim_token = NULL, resume_claim_pid = NULL
    WHERE checkpoint_id = ? AND resume_claim_token = ?`).run(id, token);
}

export function cancelSuspendedTurnCheckpoint(db: DatabaseSync, id: string): boolean {
  return db.prepare("DELETE FROM suspended_turn_checkpoints WHERE checkpoint_id = ? AND resume_claim_token IS NULL").run(id).changes === 1;
}

export function saveSuspendedTurnResultJson(db: DatabaseSync, id: string, token: string, resultJson: string): void {
  const result = db.prepare(`UPDATE suspended_turn_checkpoints SET resume_result_json = ?
    WHERE checkpoint_id = ? AND resume_claim_token = ?`).run(resultJson, id, token);
  if (result.changes !== 1) throw new Error("Suspended turn lost its storage claim");
}

export function getSuspendedTurnResultJson(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT resume_result_json FROM suspended_turn_checkpoints WHERE checkpoint_id = ?").get(id);
  return typeof row?.resume_result_json === "string" ? row.resume_result_json : undefined;
}

export function getSuspendedTurnDecisionJson(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT resume_decision_json FROM suspended_turn_checkpoints WHERE checkpoint_id = ?").get(id);
  return typeof row?.resume_decision_json === "string" ? row.resume_decision_json : undefined;
}

export interface StoredSuspendedDecisionReceipt {
  checkpoint_id: string;
  instance_id: string;
  target_mode: string;
  responder_id: string;
  response_audience: string;
  source_event_id: string;
  source_channel_id: string;
  source_principal: string;
  source_audience: string;
  decision_json: string;
  result_json: string;
}

export function saveSuspendedDecisionReceipt(db: DatabaseSync, receipt: StoredSuspendedDecisionReceipt): void {
  db.prepare(`INSERT INTO suspended_turn_decision_receipts(checkpoint_id, instance_id, target_mode, responder_id,
    response_audience, source_event_id, source_channel_id, source_principal, source_audience, decision_json, result_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(checkpoint_id) DO NOTHING`)
    .run(receipt.checkpoint_id, receipt.instance_id, receipt.target_mode, receipt.responder_id, receipt.response_audience,
      receipt.source_event_id, receipt.source_channel_id, receipt.source_principal, receipt.source_audience,
      receipt.decision_json, receipt.result_json);
}

export function getSuspendedDecisionReceipt(db: DatabaseSync, id: string, instance: string, mode: string, responder: string, audience: string): StoredSuspendedDecisionReceipt | undefined {
  const row = db.prepare(`SELECT * FROM suspended_turn_decision_receipts WHERE checkpoint_id = ? AND instance_id = ?
    AND target_mode = ? AND responder_id = ? AND response_audience = ?`).get(id, instance, mode, responder, audience);
  return row ? plainRow<StoredSuspendedDecisionReceipt>(row) : undefined;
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
  type SummaryRow = Pick<PendingApprovalSummary, "checkpointId" | "sessionId" | "toolName" | "createdAtMs"> & {
    suspensionKind: string | null;
    questionsJson: string | null;
  };
  type EmptyPage = Record<keyof SummaryRow, null>;
  type CountedApproval = (SummaryRow | EmptyPage) & { total: number };
  const rows = plainRows<CountedApproval>(db.prepare(`
    WITH valid AS (
      SELECT checkpoint_id, created_virtual_ts,
        CASE WHEN json_valid(payload_json) THEN payload_json END AS payload
      FROM suspended_turn_checkpoints
    ), summaries AS (
      SELECT checkpoint_id AS checkpointId, created_virtual_ts AS createdAtMs,
        json_extract(payload, '$.recoveryContext.sessionId') AS sessionId,
        json_extract(payload, '$.blockedCall.name') AS toolName,
        json_extract(payload, '$.suspensionKind') AS suspensionKind,
        json_extract(payload, '$.questions') AS questionsJson,
        json_extract(payload, '$.checkpointId') AS payloadId,
        json_extract(payload, '$.recoveryContext.version') AS version
      FROM valid
    ), matching AS (
      SELECT checkpointId, sessionId, toolName, createdAtMs, suspensionKind, questionsJson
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
    approvals: rows.flatMap(({ total: _total, questionsJson, suspensionKind, ...row }): PendingApprovalSummary[] => {
      if (row.checkpointId === null) return [];
      if (suspensionKind !== "user_question") return [row];
      if (!questionsJson || !questionsJson.startsWith("[")) return [];
      const questions = AgentUserQuestionsSchema.safeParse(JSON.parse(questionsJson));
      return questions.success ? [{ ...row, suspensionKind, questions: questions.data }] : [];
    })
  };
}
