import type { DatabaseSync } from "node:sqlite";
import type { AgentToolScope, ArtifactOffloadEntry } from "@kernelbrand/protocol";

const scopeKey = (scope: AgentToolScope) => JSON.stringify([
  scope.instanceId, scope.target, scope.sessionId, scope.principalId, scope.principalTrust, scope.audience
]);

export function saveArtifact(db: DatabaseSync, entry: ArtifactOffloadEntry): boolean {
  const eventIds = JSON.stringify(entry.provenanceRefs?.eventIds ?? []);
  const memoryIds = JSON.stringify(entry.provenanceRefs?.memoryIds ?? []);
  const result = db.prepare(`
    INSERT INTO tool_result_artifacts (artifact_id, scope_key, payload_json, event_ids_json, memory_ids_json)
    SELECT ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM tool_result_revocations AS revoked
      WHERE (revoked.source_type = 'event' AND revoked.source_id IN (SELECT value FROM json_each(?)))
         OR (revoked.source_type = 'memory' AND revoked.source_id IN (SELECT value FROM json_each(?)))
    )
  `).run(entry.artifactId, entry.scope ? scopeKey(entry.scope) : null, JSON.stringify(entry), eventIds, memoryIds, eventIds, memoryIds);
  return result.changes > 0;
}

export function getArtifact(db: DatabaseSync, artifactId: string): ArtifactOffloadEntry | undefined {
  const row = db.prepare("SELECT payload_json FROM tool_result_artifacts WHERE artifact_id = ?").get(artifactId);
  return row ? JSON.parse(String(row.payload_json)) as ArtifactOffloadEntry : undefined;
}

export function hasArtifact(db: DatabaseSync, artifactId: string, scope?: AgentToolScope): boolean {
  return db.prepare("SELECT 1 FROM tool_result_artifacts WHERE artifact_id = ? AND scope_key IS ?")
    .get(artifactId, scope ? scopeKey(scope) : null) !== undefined;
}

export function listArtifacts(db: DatabaseSync): ArtifactOffloadEntry[] {
  return db.prepare("SELECT payload_json FROM tool_result_artifacts").all()
    .map(row => JSON.parse(String(row.payload_json)) as ArtifactOffloadEntry);
}

export function hasArtifactsForScope(db: DatabaseSync, scope: AgentToolScope): boolean {
  return db.prepare("SELECT 1 FROM tool_result_artifacts WHERE scope_key = ? LIMIT 1").get(scopeKey(scope)) !== undefined;
}
