import { createHash } from "node:crypto";
import { AudienceScopeSchema, PrincipalTrustSchema, TaintLevelSchema, type AgentReplayTurn, type AgentToolScope } from "@kernelbrand/protocol";
import type { CoordinatorStorageMutator } from "@kernelbrand/storage";

interface LegacyReplayIdentity {
  archiveInstanceId: string;
  scopeInstanceId: string;
  target: "live" | "sandbox";
  traceTarget: string;
}

/** Recover old WebChat rows only when the originating turn can still be proved. */
export function migrateLegacySessionReplay(storage: CoordinatorStorageMutator, identity: LegacyReplayIdentity) {
  storage.runInTransaction(() => backfillLegacySessionReplay(storage, identity));
}

function backfillLegacySessionReplay(storage: CoordinatorStorageMutator, identity: LegacyReplayIdentity) {
  const db = storage.sqlite;
  const migrationKey = "legacy_session_replay_v1:" + identity.archiveInstanceId + ":" + identity.traceTarget;
  if (db.prepare("SELECT 1 FROM kernel_runtime_meta WHERE meta_key=?").get(migrationKey)) return;

  const unmatched = db.prepare(`SELECT c.checkpoint_id,c.session_id,c.created_at_ms,c.user_text,c.rounds_json,c.taint_watermark,
      s.channel_id,s.audience_scope
    FROM session_checkpoints c JOIN sessions s ON s.session_id=c.session_id
    WHERE json_extract(c.metadata_json,'$.replay.version') IS NULL AND c.user_text IS NOT NULL AND c.rounds_json!='[]'`).all();
  const guardedEvents = db.prepare(`SELECT e.event_id,e.virtual_ts_ms,e.principal_id,e.principal_trust,e.payload_json,
       t.step7_emitted_intent_json,t.step8_delivery_receipt_json
    FROM event_log e JOIN turn_decision_traces t ON t.turn_event_id=e.event_id
    WHERE e.source_channel_id=? AND e.audience_scope=? AND e.summary_text=? AND e.virtual_ts_ms<=?
      AND e.event_category='perception_committed' AND e.event_id GLOB 'evt_channel_*'
      AND e.redacted_at_ts_ms IS NULL AND coalesce(json_extract(e.payload_json,'$.channel_process_redacted'),0)=0
      AND json_extract(t.extension_metadata_json,'$.__kernelbrand_target_instance')=?
      AND json_valid(t.step7_emitted_intent_json) AND json_valid(t.step8_delivery_receipt_json)
      AND NOT EXISTS (SELECT 1 FROM session_checkpoints known WHERE
        json_extract(known.metadata_json,'$.replay.sourceEventId')=e.event_id)`);
  const journal = db.prepare("SELECT canonical_round_json,created_virtual_ts FROM step_execution_journal WHERE run_id=? ORDER BY step_index");

  const matches = new Map<string, { checkpointId: string; sourceEventId: string; scope: AgentToolScope; turn: AgentReplayTurn }[]>();
  for (const checkpoint of unmatched) {
    const audience = AudienceScopeSchema.safeParse(checkpoint.audience_scope);
    const taint = TaintLevelSchema.safeParse(checkpoint.taint_watermark);
    if (!audience.success || !taint.success || typeof checkpoint.channel_id !== "string" ||
        typeof checkpoint.user_text !== "string" || typeof checkpoint.created_at_ms !== "number") continue;
    const possible = guardedEvents.all(checkpoint.channel_id, audience.data, checkpoint.user_text, checkpoint.created_at_ms, identity.traceTarget)
      .flatMap(event => {
        const principalTrust = PrincipalTrustSchema.safeParse(event.principal_trust);
        if (!principalTrust.success || typeof event.principal_id !== "string" ||
          (audience.data === "only_owner" && principalTrust.data !== "owner_verified")) return [];
        const metadata = JSON.parse(String(event.payload_json));
        if (typeof metadata?.session_key !== "string" || !metadata.session_key) return [];
        const sessionId = createHash("sha256")
          .update(JSON.stringify([identity.archiveInstanceId, identity.traceTarget, checkpoint.channel_id, metadata.session_key]))
          .digest("hex");
        if (checkpoint.session_id !== sessionId) return [];
        const sourceEventId = String(event.event_id);
        const steps = journal.all(sourceEventId);
        if (!steps.length || Number(steps.at(-1)?.created_virtual_ts) > Number(checkpoint.created_at_ms) ||
          "[" + steps.map(step => step.canonical_round_json).join(",") + "]" !== checkpoint.rounds_json) return [];
        const receipt = JSON.parse(String(event.step8_delivery_receipt_json));
        if ((receipt?.status !== "completed" && receipt?.status !== "interrupted") ||
          !Number.isSafeInteger(receipt.spoken_char_offset) || receipt.spoken_char_offset < 0) return [];
        const delivered = JSON.parse(String(event.step7_emitted_intent_json))?.fallback_text;
        const assistant = typeof delivered === "string" && !metadata.knowledge_consulted
          ? Array.from(delivered).slice(0, receipt.spoken_char_offset).join("") : "";
        const scope: AgentToolScope = {
          instanceId: identity.scopeInstanceId, target: identity.target, sessionId,
          principalId: event.principal_id, principalTrust: principalTrust.data, audience: audience.data
        };
        const turn: AgentReplayTurn = {
          sourceEventId, user: String(checkpoint.user_text), userRole: "untrusted_observation", taint: taint.data,
          rounds: assistant ? [{ text: assistant, receipts: [] }] : []
        };
        return [{ checkpointId: String(checkpoint.checkpoint_id), sourceEventId, scope, turn }];
      });
    if (possible.length !== 1) continue;
    const match = possible[0]!;
    const claims = matches.get(match.sourceEventId) ?? [];
    claims.push(match);
    matches.set(match.sourceEventId, claims);
  }

  const update = db.prepare(`UPDATE session_checkpoints
    SET metadata_json=json_set(coalesce(metadata_json,'{}'),'$.replay',json(?))
    WHERE checkpoint_id=? AND json_extract(metadata_json,'$.replay.version') IS NULL`);
  for (const claims of matches.values()) {
    if (claims.length !== 1) continue;
    const { checkpointId, ...replay } = claims[0]!;
    update.run(JSON.stringify({ version: 1, ...replay }), checkpointId);
  }
  db.prepare("INSERT OR IGNORE INTO kernel_runtime_meta(meta_key,meta_value) VALUES(?,'1')").run(migrationKey);
}
