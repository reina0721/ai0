import { expect, it } from "vitest";
import { UpstreamModelClient, ModelRequestJournal, type LlmProviderConfig } from "@kernelbrand/model-providers";
import type { AgentStepManifest, PreparedAgentRequest } from "@kernelbrand/protocol";
import { createUpstreamAgentAdapter } from "./upstream-agent-adapter.js";

const manifest: AgentStepManifest = { step:1,stepId:"media/1",model:{id:"vision"},tools:[],fragments:[],prefixFingerprint:"prefix",fingerprint:"media" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJxkAAAAASUVORK5CYII=","base64");
const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<</Type/Catalog>>\nendobj\n%%EOF");
it.each([["openai-compatible",true],["openai-compatible",false],["anthropic",true]] as const)(
  "sends scoped media according to the %s wire protocol and capabilities (%s)", async (provider, supported) => {
  let wire = "";
  const trace = new ModelRequestJournal<AgentStepManifest>({ captureBodies:true });
  const config: LlmProviderConfig = { provider,baseUrl:"https://fixture.example/v1",apiKey:"fixture",model:"vision",
    discoveredModel:{modelId:"vision",inferredCapability:"chat",capabilities:{vision:supported,pdf:supported,streaming:true,tools:true,reasoning:false}},
    fetch: async (_url, init) => {
      wire = String(init?.body);
      if (provider === "anthropic") {
        const frames = [
          {type:"message_start",message:{id:"test",model:"vision",role:"assistant",content:[],usage:{input_tokens:3,output_tokens:0}}},
          {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
          {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"ok"}},
          {type:"content_block_stop",index:0},
          {type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:1}},
          {type:"message_stop"}
        ];
        return new Response(frames.map(frame => "event: "+frame.type+"\ndata: "+JSON.stringify(frame)+"\n\n").join(""),
          {headers:{"content-type":"text/event-stream"}});
      }
      const delta = { id:"response",object:"chat.completion.chunk",created:1,model:"vision",choices:[{index:0,delta:{content:"ok"},finish_reason:null}] };
      return new Response("data: "+JSON.stringify(delta)+"\n\ndata: "+JSON.stringify({...delta,choices:[{index:0,delta:{},finish_reason:"stop"}]})+"\n\ndata: [DONE]\n\n",
        { headers:{"content-type":"text/event-stream"} });
    } };
  const media = [{id:"img",mimeType:"image/png",data:png.toString("base64")},{id:"pdf",mimeType:"application/pdf",data:pdf.toString("base64")}];
  const adapter = createUpstreamAgentAdapter(new UpstreamModelClient(config),"vision",{trace:trace.lease(),providerConfig:config});
  const request: PreparedAgentRequest = { signal:new AbortController().signal,step:1,tools:[],rounds:[],manifest,prompt:{system:[],developer:[],users:[],observations:[]},
    messages:[{role:"user",content:"inspect fixtures"},{role:"assistant",content:"",calls:media.map(m=>({kind:"tool",id:m.id,name:"workspace.read_media",input:{}}))},
      ...media.map(m=>({role:"tool" as const,name:"workspace.read_media",callId:m.id,result:{status:"verified" as const,value:{type:"media_ref",artifactId:m.id,mimeType:m.mimeType}}}))],
    resolveMedia:(id,ref)=>id===ref ? media.find(m=>m.id===id) : undefined };
  for await (const _ of adapter.model(request)) { /* consume the model stream */ }
  const messages = JSON.parse(wire).messages;
  if (provider === "anthropic") {
    expect(messages.at(-1)).toMatchObject({role:"user",content:[
      {type:"tool_result",tool_use_id:"img",content:[{type:"text"},{type:"image",source:{media_type:"image/png"}}]},
      {type:"tool_result",tool_use_id:"pdf",content:[{type:"text"},{type:"document",source:{media_type:"application/pdf"}}]}
    ]});
  } else expect(messages.map((m:{role:string})=>m.role)).toEqual(supported?["user","assistant","tool","tool","user"]:["user","assistant","tool","tool"]);
  if (supported) { expect(wire).toContain(media[0]!.data); expect(wire).toContain(media[1]!.data); }
  else expect(wire).toContain("unsupported");
  const journal = JSON.stringify(trace.read("media/1"));
  for (const value of media) expect(journal).not.toContain(value.data);
});
