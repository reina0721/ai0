import type { DatabaseSync } from "node:sqlite";
import type { AgentToolScope } from "@kernelbrand/protocol";

/** Only dialogue visible to its source audience is indexed. Tool JSON and media bodies never enter FTS. */
export const SESSION_SEARCH_DDL = `
CREATE TABLE IF NOT EXISTS tool_compensation_receipts (
  checkpoint_id TEXT NOT NULL, step INTEGER NOT NULL, call_id TEXT NOT NULL, status TEXT NOT NULL, detail TEXT,
  PRIMARY KEY(checkpoint_id,step,call_id)
);
CREATE TABLE IF NOT EXISTS background_job_records (
  job_id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS background_job_tails (job_id TEXT PRIMARY KEY REFERENCES background_job_records(job_id) ON DELETE CASCADE, tail_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS background_job_producers (
  job_id TEXT PRIMARY KEY REFERENCES background_job_records(job_id) ON DELETE CASCADE,
  host TEXT NOT NULL, pid INTEGER NOT NULL, incarnation TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS background_job_notices (
  job_id TEXT PRIMARY KEY REFERENCES background_job_records(job_id) ON DELETE CASCADE, taint TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS job_records_by_scope ON background_job_records(scope_key);
CREATE VIEW IF NOT EXISTS session_search_documents AS
SELECT c.rowid AS docid, c.checkpoint_id, c.session_id, c.created_at_ms,
       json_extract(c.metadata_json,'$.replay.scope.instanceId') instance_id,
       json_extract(c.metadata_json,'$.replay.scope.target') target,
       json_extract(c.metadata_json,'$.replay.scope.principalId') principal_id,
       json_extract(c.metadata_json,'$.replay.scope.principalTrust') principal_trust,
       s.audience_scope audience,
       CASE WHEN json_type(c.metadata_json,'$.replay.turn.user')='text' THEN json_extract(c.metadata_json,'$.replay.turn.user') ELSE '' END user_text,
       CASE WHEN e.event_id GLOB 'evt_channel_*' THEN
           CASE WHEN coalesce(json_extract(e.payload_json,'$.knowledge_consulted'),0)=0 THEN
             substr(coalesce(json_extract(t.step7_emitted_intent_json,'$.fallback_text'),''),1,
                    max(0,coalesce(json_extract(t.step8_delivery_receipt_json,'$.spoken_char_offset'),0))) ELSE '' END
         ELSE coalesce(json_extract(c.metadata_json,'$.replay.turn.rounds[#-1].text'),'') END assistant_text
FROM session_checkpoints c
JOIN sessions s ON s.session_id=c.session_id
JOIN event_log e ON e.event_id=json_extract(c.metadata_json,'$.replay.sourceEventId')
LEFT JOIN turn_decision_traces t ON t.rowid=(SELECT MAX(latest.rowid) FROM turn_decision_traces latest WHERE latest.turn_event_id=e.event_id)
WHERE json_extract(c.metadata_json,'$.replay.version')=1
  AND json_extract(c.metadata_json,'$.replay.turn.sourceEventId')=e.event_id
  AND json_extract(c.metadata_json,'$.replay.scope.sessionId')=s.session_id
  AND e.source_channel_id=s.channel_id
  AND e.principal_id=json_extract(c.metadata_json,'$.replay.scope.principalId')
  AND e.principal_trust=json_extract(c.metadata_json,'$.replay.scope.principalTrust')
  AND e.audience_scope=s.audience_scope AND s.audience_scope=json_extract(c.metadata_json,'$.replay.scope.audience')
  AND (s.audience_scope!='only_owner' OR e.principal_trust='owner_verified')
  AND e.redacted_at_ts_ms IS NULL AND coalesce(json_extract(e.payload_json,'$.channel_process_redacted'),0)=0
  AND NOT EXISTS (SELECT 1 FROM tool_result_revocations r WHERE
    (r.source_type='event' AND (r.source_id=e.event_id OR r.source_id IN (SELECT value FROM json_each(c.provenance_json,'$.sourceEventIds')))) OR
    (r.source_type='memory' AND r.source_id IN (SELECT value FROM json_each(c.provenance_json,'$.memoryIds'))));
CREATE VIRTUAL TABLE IF NOT EXISTS session_dialogue_fts USING fts5(user_text,assistant_text,tokenize='trigram');
`;

export function installSessionSearch(db: DatabaseSync) {
  db.exec(SESSION_SEARCH_DDL);
  const refresh = (name: string, on: string, predicate: string) => {
    const ids = "SELECT rowid FROM session_checkpoints WHERE " + predicate;
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${on} BEGIN
      DELETE FROM session_dialogue_fts WHERE rowid IN (${ids});
      INSERT INTO session_dialogue_fts(rowid,user_text,assistant_text)
        SELECT docid,user_text,assistant_text FROM session_search_documents WHERE docid IN (${ids}); END;`);
  };
  refresh("session_dialogue_insert", "INSERT ON session_checkpoints", "checkpoint_id=NEW.checkpoint_id");
  refresh("session_dialogue_update", "UPDATE ON session_checkpoints", "checkpoint_id=NEW.checkpoint_id");
  db.exec(`CREATE TRIGGER IF NOT EXISTS session_dialogue_before_replace BEFORE INSERT ON session_checkpoints BEGIN
    DELETE FROM session_dialogue_fts WHERE rowid IN (SELECT rowid FROM session_checkpoints WHERE checkpoint_id=NEW.checkpoint_id); END;
    CREATE TRIGGER IF NOT EXISTS session_dialogue_delete AFTER DELETE ON session_checkpoints BEGIN
    DELETE FROM session_dialogue_fts WHERE rowid=OLD.rowid; END;
    CREATE INDEX IF NOT EXISTS replay_source_event ON session_checkpoints(json_extract(metadata_json,'$.replay.sourceEventId'));`);
  refresh("session_dialogue_event_insert", "INSERT ON event_log", "json_extract(metadata_json,'$.replay.sourceEventId')=NEW.event_id");
  refresh("session_dialogue_visibility", "UPDATE OF redacted_at_ts_ms,payload_json,principal_id,principal_trust,source_channel_id,audience_scope ON event_log", "json_extract(metadata_json,'$.replay.sourceEventId')=NEW.event_id");
  refresh("session_dialogue_receipt_insert", "INSERT ON turn_decision_traces", "json_extract(metadata_json,'$.replay.sourceEventId')=NEW.turn_event_id");
  refresh("session_dialogue_receipt_update", "UPDATE OF step8_delivery_receipt_json,step7_emitted_intent_json ON turn_decision_traces", "json_extract(metadata_json,'$.replay.sourceEventId')=NEW.turn_event_id");
  refresh("session_dialogue_receipt_delete", "DELETE ON turn_decision_traces", "json_extract(metadata_json,'$.replay.sourceEventId')=OLD.turn_event_id");
  refresh("session_dialogue_scope", "UPDATE OF audience_scope,channel_id ON sessions", "session_id=NEW.session_id");
  refresh("session_dialogue_forget", "INSERT ON tool_result_revocations",
    "json_extract(metadata_json,'$.replay.sourceEventId')=NEW.source_id OR NEW.source_id IN (SELECT value FROM json_each(provenance_json,'$.sourceEventIds')) OR NEW.source_id IN (SELECT value FROM json_each(provenance_json,'$.memoryIds'))");
  if (!db.prepare("SELECT 1 FROM kernel_runtime_meta WHERE meta_key='session_search_v1'").get()) {
    db.exec(`INSERT INTO session_dialogue_fts(rowid,user_text,assistant_text)
      SELECT docid,user_text,assistant_text FROM session_search_documents;
      INSERT INTO kernel_runtime_meta VALUES('session_search_v1','1');`);
  }
}

const visible = `WITH RECURSIVE permitted AS (
  SELECT * FROM session_search_documents WHERE instance_id=? AND target=? AND principal_id=? AND principal_trust=? AND audience=?
), lineage(id) AS (
  SELECT s.head_checkpoint_id FROM sessions s JOIN permitted d ON d.checkpoint_id=s.head_checkpoint_id WHERE s.audience_scope=d.audience
  UNION SELECT p.checkpoint_id FROM lineage l JOIN session_checkpoints c ON c.checkpoint_id=l.id
    JOIN permitted p ON p.checkpoint_id=c.parent_checkpoint_id
)
SELECT d.checkpoint_id AS checkpointId,d.session_id AS sessionId,d.user_text AS userText,d.assistant_text AS assistantText
FROM permitted d JOIN lineage ON lineage.id=d.checkpoint_id`;
const args = (scope: AgentToolScope) => [scope.instanceId,scope.target,scope.principalId,scope.principalTrust,scope.audience];

export function searchSessionDialogue(db: DatabaseSync, scope: AgentToolScope, query: string, limit: number, after = "") {
  const term = query.trim();
  if (!term || term.length > 256 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid session search");
  const search = [...term].length < 3 ? "instr(lower(d.user_text || char(10) || d.assistant_text),lower(?))>0"
    : "d.docid IN (SELECT rowid FROM session_dialogue_fts WHERE session_dialogue_fts MATCH ?)";
  const expression = [...term].length < 3 ? term : '"' + term.replaceAll('"','""') + '"';
  const matchesQuery = visible + " WHERE " + search;
  const total = Number(db.prepare("SELECT count(*) AS total FROM (" + matchesQuery + ")").get(...args(scope),expression)?.total ?? 0);
  const rows = db.prepare(matchesQuery + " AND d.checkpoint_id>? ORDER BY d.checkpoint_id LIMIT ?")
    .all(...args(scope),expression,after,limit + 1);
  const matches = rows.slice(0,limit).map(row => {
    const content = String(row.userText) + "\n" + String(row.assistantText);
    const start = Math.max(0,content.toLowerCase().indexOf(term.toLowerCase()) - 64);
    return { checkpointId: String(row.checkpointId), sessionId: String(row.sessionId), excerpt: content.slice(start,start + 320) };
  });
  return { matches, total, nextCursor: rows.length > limit ? matches.at(-1)!.checkpointId : null };
}

export function readSessionDialogue(db: DatabaseSync, scope: AgentToolScope, checkpointId: string) {
  const row = db.prepare(visible + " WHERE d.checkpoint_id=? LIMIT 1")
    .get(...args(scope),checkpointId);
  if (!row) throw new Error("Session checkpoint unavailable in this scope");
  return row;
}
