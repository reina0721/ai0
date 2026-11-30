import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentToolProviderFacet } from "@kernelbrand/agent-core";
import { defineExtensionPackage } from "@kernelbrand/sdk";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

const token = "settlement-fixture";
const owner = {sessionId:"test-session",principalId:"owner:local",principalTrust:"owner_verified",audience:"only_owner"} as const;

it("persists bounded job tails, observer offsets, and interrupted status across a fresh daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(),"kernelbrand-job-restart-"));
  const create = () => createDefaultDaemonRuntime({instanceDir:join(dir,"owner.agent"),ownerMasterToken:token});
  let runtime = create();
  try {
    const scope = runtime.liveAgent.createToolScope(owner);
    const jobs = runtime.liveAgent.backgroundJobs;
    const {jobId} = jobs.start(scope,{name:"fixture",async run({write}) {
      write("stdout",Buffer.from("status: "));
      for (const byte of Buffer.from("完成")) write("stdout",Buffer.from([byte]));
      return {exitCode:0};
    }});
    await new Promise(done=>setImmediate(done));
    expect(jobs.readAt(scope,jobId,0).chunks.map(x=>x.text).join("")).toBe("status: 完成");
    const key = JSON.stringify([scope.instanceId,scope.target,scope.sessionId,scope.principalId,scope.principalTrust,scope.audience]);
    runtime.storage.sqlite.prepare("INSERT INTO background_job_records VALUES('abandoned',?,'test','running')").run(key);
    runtime.close();
    runtime = create();
    const restored=runtime.liveAgent.backgroundJobs;
    expect(restored.read(scope,jobId)).toMatchObject({status:"completed",outcome:{exitCode:0}});
    expect(restored.read(scope,jobId).chunks).toHaveLength(0);
    expect(restored.readAt(scope,jobId,8).chunks.map(x=>x.text).join("")).toBe("完成");
    expect(restored.read(scope,"abandoned")).toMatchObject({status:"interrupted",lossy:true});
    expect(runtime.storage.sqlite.prepare("SELECT status FROM background_job_records WHERE job_id='abandoned'").get()?.status).toBe("interrupted");
    expect(()=>restored.read({...scope,sessionId:"other"},jobId)).toThrow();
    let stopped = false;
    const active = restored.start(scope,{name:"sleep",async run({signal}) {
      await new Promise<void>(done=>signal.addEventListener("abort",()=>{ stopped = true; done(); },{once:true}));
    }});
    await new Promise(done=>setImmediate(done));
    const app = createUnifiedDaemonHttpApp(runtime);
    const closeSession = (sessionId: string) => app.request("/api/admin/v1/runtime/sessions/"+sessionId+"/close",{method:"POST",headers:{"x-kernelbrand-owner-token":token}});
    expect((await closeSession("other")).status).toBe(200);
    expect(restored.readAt(scope,active.jobId,0).status).toBe("running");
    expect((await closeSession(scope.sessionId)).status).toBe(200);
    expect(stopped).toBe(true);
    expect(restored.readAt(scope,active.jobId,0).status).toBe("cancelled");
  } finally {runtime.close();rmSync(dir,{recursive:true,force:true});}
});

it("requires Owner confirmation and compensates settled bindings in reverse order once", async () => {
  const dir = mkdtempSync(join(tmpdir(),"kernelbrand-compensation-"));
  const runtime = createDefaultDaemonRuntime({instanceDir:join(dir,"owner.agent"),ownerMasterToken:token});
  const effects: string[] = [];
  try {
    runtime.extensionHost.mountPackage(defineExtensionPackage({
      manifest:{extension_id:"fixture.effects",version:"1",author:"test",display_name:"Fixture",carrier_kind:"native_code_plugin",facets:[agentToolProviderFacet.id],
        permissions:{read_blackboard_domains:[],propose_mutation_domains:[],max_audience_scope:"only_owner",network_access:false}},
      activate(scope) {scope.contributeFacet(agentToolProviderFacet,{tools:[{
        name:"fixture.edit",description:"Test edit",inputSchema:{jsonSchema:{},parse:x=>x},resultSchema:{jsonSchema:{},parse:x=>x},
        project:x=>x,execute:()=>({status:"verified",value:{}}),compensate:({call})=>{effects.push(call.id);}
      }]});}
    }));
    const entry=runtime.extensionHost.listFacets(agentToolProviderFacet).find(f=>f.packageId==="fixture.effects")!;
    const scope=runtime.liveAgent.createToolScope(owner);
    const db=runtime.storage.sqlite;
    db.prepare("INSERT INTO sessions(session_id,title,channel_id,audience_scope,head_checkpoint_id,created_at_ms,updated_at_ms,status) VALUES(?,'test','test','only_owner','cp',1,1,'active')").run(owner.sessionId);
    db.prepare(`INSERT INTO event_log(event_id,wall_ts_ms,virtual_ts_ms,source_channel_id,principal_id,principal_trust,venue_type,audience_scope,event_category,modality,summary_text,payload_json,state_rev_after,active_modules_mask)
      VALUES('event',1,1,'test','owner:local','owner_verified','private_1on1','only_owner','perception_committed','text','test','{}',1,0)`).run();
    const replay={version:1,executionRunId:"run",sourceEventId:"event",scope,turn:{sourceEventId:"event",user:"edit",rounds:[]}};
    db.prepare("INSERT INTO session_checkpoints(checkpoint_id,session_id,turn_index,state_rev,created_at_ms,metadata_json) VALUES('cp',?,0,1,1,?)").run(owner.sessionId,JSON.stringify({replay}));
    const receipts=["a","b","uncertain"].map(id=>({call:{kind:"tool",id,name:"fixture.edit",input:{}},result:{status:id==="uncertain"?"unverified":"verified",value:{}}}));
    runtime.storage.appendStepJournalRecord({run_id:"run",step_index:0,canonical_round_json:JSON.stringify({text:"",receipts}),
      projected_round_json:"{}",manifest_json:JSON.stringify({tools:[{name:"fixture.edit",packageId:entry.packageId,generation:entry.generation}]}),created_virtual_ts:1});
    const app=createUnifiedDaemonHttpApp(runtime);
    const submit = (confirm:boolean,sessionId:string) => app.request("/api/admin/v1/runtime/compensations/cp",{
      method:"POST",headers:{"x-kernelbrand-owner-token":token,"content-type":"application/json"},body:JSON.stringify({confirm,sessionId})});
    expect((await submit(false,owner.sessionId)).status).toBe(400);
    expect((await submit(true,"other")).status).toBe(404);
    for (let i=0;i<2;i++) expect(await (await submit(true,owner.sessionId)).json()).toMatchObject({
      outcomes:[{callId:"uncertain",status:"unknown"},{callId:"b",status:"compensated"},{callId:"a",status:"compensated"}]});
    expect(effects).toEqual(["b","a"]);
  } finally {runtime.close();rmSync(dir,{recursive:true,force:true});}
});

