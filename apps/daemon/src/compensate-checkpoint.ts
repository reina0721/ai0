import { agentToolProviderFacet } from "@kernelbrand/agent-core";
import type { AgentRound, AgentStepManifest, AgentToolScope } from "@kernelbrand/protocol";
import { sameAgentToolScope } from "@kernelbrand/protocol";
import { readSessionDialogue } from "@kernelbrand/storage";
import { type DaemonAdminHandler, bodyOf, targetMode } from "./admin-handler-context.js";

/** Reverse only effects whose recorded binding and generation are still available in the Owner's scope. */
export const compensateCheckpoint: DaemonAdminHandler = async (runtime, request, context) => {
  const body = bodyOf(request.body);
  if (body.confirm !== true || typeof body.sessionId !== "string") return { status: 400, body: { error: "EXPLICIT_CONFIRMATION_REQUIRED" } };
  const mode = targetMode(context.target_instance);
  const { agent, storage, extensions: host } = runtime.selectTarget(mode);
  const cp = context.params.checkpointId ?? "";
  const scope = agent.createToolScope({ sessionId: body.sessionId, principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner" });
  const checkpoint = storage.getSessionCheckpointRecord(cp);
  const replay = checkpoint?.metadata_json && JSON.parse(checkpoint.metadata_json).replay as { executionRunId?: string; scope?: AgentToolScope };
  if (!replay || !replay.executionRunId || !replay.scope || !sameAgentToolScope(replay.scope,scope)) return { status:404, body:{ error:"CHECKPOINT_UNAVAILABLE" } };
  try { readSessionDialogue(storage.sqlite,scope,cp); } catch { return { status:404, body:{ error:"CHECKPOINT_UNAVAILABLE" } }; }
  const signal = request.signal ?? new AbortController().signal;
  const outcomes = [];
  for (const step of storage.listStepJournalRecords(replay.executionRunId).reverse()) {
    const manifest = JSON.parse(step.manifest_json) as AgentStepManifest;
    const round = JSON.parse(step.canonical_round_json) as AgentRound;
    for (const {call,result} of [...round.receipts].reverse()) {
      signal.throwIfAborted();
      const identity = manifest.tools.find(t => t.name === call.name);
      const entry = identity && host.listFacets(agentToolProviderFacet).find(f => f.packageId === identity.packageId && f.generation === identity.generation &&
        host.allowsAudienceScope(f.packageId,scope.audience,f.facetId));
      const tool = entry?.implementation.tools.find(t => t.name === call.name);
      const key = [cp,step.step_index,call.id] as const;
      const existing = storage.sqlite.prepare("SELECT status,detail FROM tool_compensation_receipts WHERE checkpoint_id=? AND step=? AND call_id=?").get(...key);
      if (existing?.status === "claimed") return {status:409,body:{error:"COMPENSATION_PENDING_RECONCILIATION",callId:call.id,outcomes}};
      if (existing) { outcomes.push({callId:call.id, ...existing}); continue; }
      const status = result.status === "failed" ? "recorded_failure" : result.status !== "verified" ? "unknown" : !tool?.compensate ? "unsupported" : "claimed";
      const claim = storage.sqlite.prepare("INSERT OR IGNORE INTO tool_compensation_receipts VALUES(?,?,?,?,NULL)").run(...key,status);
      if (!claim.changes) return {status:409,body:{error:"COMPENSATION_CLAIM_CONFLICT",callId:call.id,outcomes}};
      if (status !== "claimed" || !entry || result.status !== "verified") { outcomes.push({callId:call.id,status}); continue; }
      const lease = host.leaseFacet(entry);
      let finished = "unknown", detail: string | null = null;
      try {
        const revoke = AbortSignal.any([signal,lease.signal]);
        revoke.throwIfAborted();
        const executed = await host.invokeFacetAsync(entry, async () => {
          await tool!.compensate!({call,value:result.value,audience:scope.audience,scope},revoke);
          return true;
        });
        if (executed !== true) throw new Error("Compensation binding unavailable");
        revoke.throwIfAborted();
        finished = "compensated";
      } catch (error) { detail = (error instanceof Error ? error.message : String(error)).slice(0,1024); }
      finally { lease.dispose(); }
      storage.sqlite.prepare("UPDATE tool_compensation_receipts SET status=?,detail=? WHERE checkpoint_id=? AND step=? AND call_id=?").run(finished,detail,...key);
      outcomes.push({callId:call.id,status:finished,detail});
    }
  }
  return { outcomes };
};
