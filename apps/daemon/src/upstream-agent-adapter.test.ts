import { ModelRequestJournal, type UpstreamStreamRequest } from "@kernelbrand/model-providers";
import type { AgentStepManifest, PreparedAgentRequest } from "@kernelbrand/protocol";
import { expect, it, vi } from "vitest";
import { createUpstreamAgentAdapter, recordPreparedModelStep } from "./upstream-agent-adapter.js";

it("projects agent authority and multimodal content and records the SDK request under the prepared step", async () => {
  const journal = new ModelRequestJournal<AgentStepManifest>({ captureBodies: true });
  const signal = new AbortController().signal;
  const manifest: AgentStepManifest = {
    stepId: "fixture-step",
    step: 0,
    model: { id: "requested" },
    fingerprint: "prepared-fingerprint",
    fragments: [{
      id: "retrieved",
      source: "fixture",
      version: "1",
      role: "untrusted_observation",
      reason: "included",
      chars: 9,
      fingerprint: "observation-fingerprint",
      messageIndex: 2
    }],
    tools: []
  };
  const outputSchema = { type: "object", required: ["answer"] };
  const request: PreparedAgentRequest = {
    step: 0,
    manifest,
    signal,
    messages: [
      { role: "system_invariant", content: "immutable policy" },
      { role: "developer_frame", content: [{ type: "text", text: "developer format" }] },
      { role: "untrusted_observation", content: "quoted evidence" },
      { role: "untrusted_observation", content: [
        { type: "text", text: "untrusted text" },
        { type: "image", mimeType: "image/png", dataOrUri: "data:image/png;base64,aW1hZ2U=" },
        { type: "audio", mimeType: "audio/mpeg", dataOrUri: "data:audio/mpeg;base64,YXVkaW8=" },
        { type: "document", mimeType: "application/pdf", dataOrUri: "data:application/pdf;base64,cGRm" },
        { type: "artifact_ref", artifactId: "fixture", byteLength: 3, previewText: "doc" }
      ] },
      { role: "user", content: "user prompt" },
      { role: "assistant", content: "checking", calls: [{ kind: "tool", id: "lookup-42", name: "lookup", input: { id: 42 } }] },
      { role: "tool", callId: "lookup-42", name: "lookup", result: { status: "verified", value: 42 } }
    ],
    tools: [{ name: "lookup", description: "Look up a value", inputSchema: { type: "object" } }],
    output: { id: "out", version: "1", schema: outputSchema },
    prompt: { system: [], developer: [], users: [], observations: [] },
    rounds: []
  };
  const lease = journal.lease();
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const client = {
    async *stream(input: UpstreamStreamRequest) {
      expect(input).toMatchObject({ model: "transport-model", tools: request.tools, outputSchema, signal, traceStepId: manifest.stepId });
      expect(input.messages).toEqual([
        { role: "system", content: "immutable policy" },
        { role: "system", content: "developer format" },
        { role: "user", content: '{"untrusted_observation":"quoted evidence"}' },
        { role: "user", content: [
          { type: "text", text: '{"untrusted_observation":"untrusted text"}' },
          { type: "image", data: "data:image/png;base64,aW1hZ2U=", mediaType: "image/png" },
          { type: "file", data: "data:audio/mpeg;base64,YXVkaW8=", mediaType: "audio/mpeg" },
          { type: "file", data: "data:application/pdf;base64,cGRm", mediaType: "application/pdf" },
          { type: "text", text: "[artifact:fixture (3B)]\ndoc" }
        ] },
        { role: "user", content: "user prompt" },
        { role: "assistant", content: "checking", calls: [{ id: "lookup-42", name: "lookup", input: { id: 42 } }] },
        { role: "tool", callId: "lookup-42", name: "lookup", result: '{"status":"verified","value":42}' }
      ]);
      const rawRequest = input.wrapFetch!("fixture-provider", "selected-model", send);
      await rawRequest("https://fixture.example", {
        method: "POST",
        headers: { authorization: "fixture-secret" },
        body: JSON.stringify({
          model: "selected-model",
          messages: [{ role: "user", content: '{"untrusted_observation":"quoted evidence"}' }]
        })
      });
      yield { kind: "finish" } as const;
    }
  };
  try {
    recordPreparedModelStep(lease, manifest, "requested", "fixture-provider");
    const adapter = createUpstreamAgentAdapter(client, "transport-model", { trace: lease });
    for await (const event of adapter.model(request)) expect(event.kind).toBe("finish");
    expect(send).toHaveBeenCalledOnce();
    const captured = journal.read(manifest.stepId);
    expect(captured).toMatchObject({
      model: "selected-model",
      assembly: manifest,
      attempts: [{
        number: 1,
        provider: "fixture-provider",
        fields: expect.arrayContaining([
          expect.objectContaining({ pointer: "/messages/0/content", sourceIds: ["fixture/retrieved"] })
        ])
      }]
    });
    expect(JSON.stringify(captured)).not.toContain("fixture-secret");
  } finally {
    journal.clear();
  }
});
