import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { WorkspaceInstructions } from "./workspace-instructions.js";
import { createMediaTool } from "./read-media.js";
import type { AgentToolScope } from "@kernelbrand/protocol";
const scope: AgentToolScope = { instanceId:"i",target:"local",sessionId:"s",principalId:"owner",principalTrust:"owner_verified",audience:"only_owner" };
it("requires entry of scoped nested instructions before the first mutation and invalidates an edited file", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"kernelbrand-instructions-")));
  try {
    mkdirSync(join(root,"lib")); writeFileSync(join(root,"AGENTS.md"),"root"); writeFileSync(join(root,"CLAUDE.md"),"lower priority");
    writeFileSync(join(root,"lib","AGENTS.md"),"nested");
    const instructions = new WorkspaceInstructions(root);
    const step = {scope,runId:"r",step:0,audience:scope.audience,signal:new AbortController().signal};
    const [first] = instructions.contribute(step);
    expect(first?.content).toBe("root"); instructions.onIncluded(first!,scope,"r");
    let writes = 0;
    const schema = {jsonSchema:{},parse:(v:unknown)=>v};
    const tool=instructions.wrap({name:"workspace.write_file",description:"",capabilityRisk:"low_read_and_scoped_write",
      inputSchema:schema,resultSchema:schema,project:v=>v,execute:()=>{writes++;return {status:"verified",value:{}};}});
    const call={kind:"tool" as const,id:"w",name:tool.name,input:{path:"lib/new.ts"}};
    expect((await tool.execute(call,step.signal,step)).status).toBe("failed");
    expect(writes).toBe(0);
    const items=instructions.contribute(step); expect(items.map(x=>x.content)).toEqual(["root","nested"]);
    items.forEach(x=>instructions.onIncluded(x,scope,"r")); expect((await tool.execute(call,step.signal,step)).status).toBe("verified");
    writeFileSync(join(root,"AGENTS.md"),"edited"); expect(instructions.isCurrent(first!,scope,"r")).toBe(false);
    expect((await tool.execute(call,step.signal,step)).status).toBe("failed");
  } finally { rmSync(root,{recursive:true,force:true}); }
});
it("validates file format, size and scope before writing binary content to the media vault", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"kernelbrand-media-")));
  try {
    const bytes=Buffer.from("%PDF-1.4\n%%EOF");writeFileSync(join(root,"x.pdf"),bytes);writeFileSync(join(root,"fake.png"),bytes);
    const tool=createMediaTool(root);const signal=new AbortController().signal;
    const call=(path:string)=>({kind:"tool" as const,id:"m",name:tool.name,input:{path}});
    const ctx={scope,audience:scope.audience,media:{save:(mimeType:string,data:Uint8Array)=>({artifactId:"media_test",mimeType,byteLength:data.length})}};
    expect(await tool.execute(call("x.pdf"),signal,ctx)).toMatchObject({status:"verified",value:{type:"media_ref",mimeType:"application/pdf",byteLength:bytes.length}});
    writeFileSync(join(root,"header-only.png"),Buffer.from("89504e470d0a1a0a","hex"));
    writeFileSync(join(root,"unfinished.pdf"),"%PDF-1.7\nmissing trailer");
    for (const path of ["fake.png","header-only.png","unfinished.pdf","../outside.png",".env"]) expect((await tool.execute(call(path),signal,ctx)).status).toBe("failed");
    expect((await tool.execute(call("x.pdf"),signal)).status).toBe("failed");
  } finally { rmSync(root,{recursive:true,force:true}); }
});
