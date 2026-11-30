import type { DatabaseSync } from "node:sqlite";
import type { AgentScheduleRecord, AgentToolScope } from "@kernelbrand/protocol";

const scopeKey = (scope: AgentToolScope) => JSON.stringify([
  scope.instanceId, scope.target, scope.sessionId, scope.principalId, scope.principalTrust, scope.audience
]);

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH"); }
}

export function createScheduleStore(db: DatabaseSync) {
  const changed = (count: number | bigint) => Number(count) === 1;
  const decode = (row: Record<string, unknown> | undefined) => row ? JSON.parse(String(row.record_json)) as AgentScheduleRecord : undefined;
  return {
    insert(record: AgentScheduleRecord) {
      db.prepare(`INSERT INTO agent_schedules(id, scope_key, source_event_id, revision, status, due_ms, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(record.id, scopeKey(record.scope), record.sourceEventId, record.revision,
        record.status, Date.parse(record.scheduledAt), JSON.stringify(record));
    },
    list(scope: AgentToolScope) {
      return db.prepare(`SELECT record_json FROM agent_schedules WHERE scope_key = ? AND status <> 'cancelled'
        ORDER BY due_ms, id LIMIT 128`).all(scopeKey(scope)).map(row => decode(row)!);
    },
    load(scope: AgentToolScope, id: string) {
      return decode(db.prepare("SELECT record_json FROM agent_schedules WHERE scope_key = ? AND id = ?").get(scopeKey(scope), id));
    },
    update(record: AgentScheduleRecord, resetDue: boolean) {
      const result = db.prepare(`UPDATE agent_schedules SET revision = ?, status = ?, record_json = ?,
        attempts = CASE WHEN ? THEN 0 ELSE attempts END, due_ms = CASE WHEN ? THEN ? ELSE due_ms END
        WHERE id = ? AND scope_key = ? AND revision = ? AND claim_token IS NULL`)
        .run(record.revision, record.status, JSON.stringify(record), Number(resetDue), Number(resetDue),
          Date.parse(record.scheduledAt), record.id, scopeKey(record.scope), record.revision - 1);
      return changed(result.changes);
    },
    upcoming() {
      return db.prepare(`SELECT id, due_ms, revision FROM agent_schedules WHERE status = 'active' ORDER BY due_ms, id`).all()
        .map(row => ({ id: String(row.id), dueMs: Number(row.due_ms), revision: Number(row.revision) }));
    },
    claim(id: string, revision: number, now: number, token: string) {
      const row = db.prepare(`SELECT record_json, claim_token, claim_pid, attempts FROM agent_schedules
        WHERE id = ? AND revision = ? AND status = 'active' AND due_ms <= ?`).get(id, revision, now);
      if (!row || (typeof row.claim_pid === "number" && alive(row.claim_pid))) return undefined;
      const result = db.prepare(`UPDATE agent_schedules SET claim_token = ?, claim_pid = ?
        WHERE id = ? AND revision = ? AND status = 'active' AND claim_token IS ?`).run(token, process.pid, id, revision, row.claim_token ?? null);
      return changed(result.changes) ? { record: decode(row)!, attempts: Number(row.attempts) } : undefined;
    },
    settle(record: AgentScheduleRecord, token: string, dueMs: number, attempts: number) {
      return changed(db.prepare(`UPDATE agent_schedules SET revision = ?, status = ?, due_ms = ?, record_json = ?,
        attempts = ?, claim_token = NULL, claim_pid = NULL WHERE id = ? AND claim_token = ?`)
        .run(record.revision, record.status, dueMs, JSON.stringify(record), attempts, record.id, token).changes);
    },
    release(id: string, token: string) {
      db.prepare(`UPDATE agent_schedules SET claim_token = NULL, claim_pid = NULL WHERE id = ? AND claim_token = ?`).run(id, token);
    }
  };
}
