import type {
  LlmProviderConfig,
  ModelMessageContent,
  ModelTraceField,
  ModelTraceLease,
  UpstreamModelClient,
  UpstreamStreamMessage,
  UpstreamStreamObserver,
  UpstreamStreamRequest
} from "@ai0/model-providers";
import {
  extractMessageText,
  serializeMessageContentForFingerprint,
  type AgentMessageContent,
  type AgentModelAdapter,
  type AgentRequestMessage,
  type AgentStepManifest,
  type PreparedAgentRequest
} from "@ai0/protocol";

export type AgentModelTraceLease = ModelTraceLease<AgentStepManifest>;

function wrapObservation(text: string): string {
  return JSON.stringify({ untrusted_observation: text });
}

function toModelContent(content: AgentMessageContent, untrusted: boolean): ModelMessageContent {
  if (typeof content === "string") return untrusted ? wrapObservation(content) : content;
  return content.map(part => {
    switch (part.type) {
      case "text":
        return { type: "text", text: untrusted ? wrapObservation(part.text) : part.text };
      case "image":
        return { type: "image", data: part.dataOrUri, mediaType: part.mimeType };
      case "audio":
      case "document":
        return { type: "file", data: part.dataOrUri, mediaType: part.mimeType };
      case "artifact_ref":
        return { type: "text", text: `[artifact:${part.artifactId} (${part.byteLength}B)]\n${part.previewText}` };
    }
  });
}

function toStreamMessage(message: AgentRequestMessage): UpstreamStreamMessage {
  switch (message.role) {
    case "system_invariant":
    case "developer_frame":
      return { role: "system", content: extractMessageText(message.content) };
    case "user":
    case "untrusted_observation":
      return { role: "user", content: toModelContent(message.content, message.role === "untrusted_observation") };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        calls: message.calls.map(({ id, name, input }) => ({ id, name, input }))
      };
    case "tool":
      return { role: "tool", callId: message.callId, name: message.name, result: JSON.stringify(
        message.result.status === "failed" ? message.result : { status: message.result.status, value: message.result.value }
      ) };
  }
}

export function createUpstreamAgentAdapter(
  client: Pick<UpstreamModelClient, "stream">,
  model: string,
  options: {
    trace?: AgentModelTraceLease;
    providerConfig?: LlmProviderConfig;
    observer?: UpstreamStreamObserver;
  } = {}
): AgentModelAdapter {
  const { trace, providerConfig, observer } = options;
  return {
    capabilities: { tools: true, structuredOutput: true, vision: true, audio: true, reasoning: true },
    model(request) {
      const hostTransport = request.wrapFetch;
      const wrapFetch: UpstreamStreamRequest["wrapFetch"] = trace
        ? (provider, actualModel, send) => tracePreparedRequest(trace, request, provider, send, actualModel)
        : hostTransport && ((provider, _model, send) => hostTransport(provider, send));
      return client.stream({
        model,
        messages: request.messages.map(toStreamMessage),
        tools: request.tools,
        outputSchema: request.output?.schema,
        traceStepId: request.manifest.stepId,
        signal: request.signal,
        providerConfig,
        observer,
        wrapFetch
      });
    }
  };
}

function preparedRegistration(manifest: AgentStepManifest, model: string) {
  return { kind: "prepared" as const, stepId: manifest.stepId, assembly: manifest, model };
}

export function recordPreparedModelStep(
  lease: AgentModelTraceLease | undefined, manifest: AgentStepManifest, model: string, provider: string
): void {
  lease?.(preparedRegistration(manifest, model), [], provider);
}

export function tracePreparedRequest(
  lease: AgentModelTraceLease,
  request: PreparedAgentRequest,
  provider: string,
  send?: typeof fetch,
  model = request.manifest.model.id
): typeof fetch {
  const logical: ModelTraceField[] = request.manifest.fragments.flatMap(fragment => {
    if (fragment.messageIndex === undefined) return [];
    const message = request.messages[fragment.messageIndex];
    return message && "content" in message
      ? [{ id: fragment.source + "/" + fragment.id, content: serializeMessageContentForFingerprint(message.content) }]
      : [];
  });
  for (const tool of request.tools) {
    logical.push({ group: "tool", id: "tool/" + tool.name, content: tool.name },
      { group: "tool", id: "tool/" + tool.name, content: tool.description });
  }
  return lease(preparedRegistration(request.manifest, model), logical, provider, send);
}
