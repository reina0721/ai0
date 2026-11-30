import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyStorageSchema } from "./kernel/sqlite/schema-ddl.js";
import { searchSessionDialogue, readSessionDialogue } from "./kernel/sqlite/session-search.js";
import type { AgentToolScope } from "@kernelbrand/protocol";

describe("authorized session search", () => {
  it("filters source scope, delivered prefix, branch heads and revoked sources on both access paths", () => {
    const db = new DatabaseSync(":memory:");
    const scope: AgentToolScope = { instanceId:"i", target:"live", sessionId:"new", principalId:"owner:local", principalTrust:"owner_verified", audience:"only_owner" };
    try {
      applyStorageSchema(db);
      db.prepare("INSERT INTO sessions(session_id,title,channel_id,audience_scope,head_checkpoint_id,created_at_ms,updated_at_ms,status) VALUES('first','one','x','only_owner','cp',1,1,'active')").run();
      db.prepare(`INSERT INTO event_log(event_id,wall_ts_ms,virtual_ts_ms,source_channel_id,principal_id,principal_trust,venue_type,audience_scope,event_category,modality,summary_text,payload_json,state_rev_after,active_modules_mask)
        VALUES('evt_channel_test',1,1,'x','owner:local','owner_verified','private_1on1','only_owner','perception_committed','text','test','{}',1,0)`).run();
      const replay = { version:1, sourceEventId:"evt_channel_test", scope:{...scope,sessionId:"first"},turn:{sourceEventId:"evt_channel_test",user:"历史调试文档",rounds:[]} };
      db.prepare(`INSERT INTO session_checkpoints(checkpoint_id,session_id,turn_index,state_rev,created_at_ms,assistant_text,metadata_json) VALUES('cp','first',0,0,1,'secret generation',?)`).run(JSON.stringify({replay}));
      expect(searchSessionDialogue(db,scope,"调试",10).matches).toHaveLength(1);
      expect(searchSessionDialogue(db,scope,"调试文档",10).matches).toHaveLength(1);
      expect(searchSessionDialogue(db,scope,"secret",10).matches).toHaveLength(0);
      for (const other of [{...scope,audience:"public_all" as const},{...scope,audience:"group:other" as const},{...scope,target:"sandbox" as const},{...scope,principalId:"another"}]) {
        expect(searchSessionDialogue(db,other,"调试",5).matches).toEqual([]);
        expect(() => readSessionDialogue(db,other,"cp")).toThrow();
      }
      db.prepare(`INSERT INTO turn_decision_traces(trace_id,turn_event_id,virtual_ts_ms,state_rev_before,state_rev_after,step1_perception_json,step2_gate_safety_json,step3_memory_recall_json,step4_continuous_state_json,step5_strategy_proposal_json,step6_tool_auth_json,step7_emitted_intent_json,step8_delivery_receipt_json)
        VALUES('t','evt_channel_test',1,0,1,'{}','{}','{}','{}','{}','{}','{"fallback_text":"visible-hidden"}','{"spoken_char_offset":7}')`).run();
      expect(readSessionDialogue(db,scope,"cp").assistantText).toBe("visible");
      expect(searchSessionDialogue(db,scope,"visible",5).matches).toHaveLength(1);
      db.exec("UPDATE sessions SET head_checkpoint_id=NULL");
      expect(searchSessionDialogue(db,scope,"visible",5).matches).toHaveLength(0);
      db.exec("UPDATE sessions SET head_checkpoint_id='cp'; UPDATE event_log SET redacted_at_ts_ms=2");
      expect(db.prepare("SELECT count(*) AS n FROM session_dialogue_fts").get()?.n).toBe(0);
      expect(() => readSessionDialogue(db,scope,"cp")).toThrow();
    } finally { db.close(); }
  });
});
