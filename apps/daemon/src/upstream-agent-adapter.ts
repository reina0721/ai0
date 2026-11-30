import type {
  LlmProviderConfig,
  ModelMessageContent,
  ModelTraceField,
  ModelTraceLease,
  UpstreamModelClient,
  UpstreamStreamMessage,
  UpstreamStreamObserver,
  UpstreamStreamRequest
} from "@kernelbrand/model-providers";
import {
  upstreamTokenUsage,
  extractMessageText,
  serializeMessageContentForFingerprint,
  type AgentMessageContent,
  type AgentModelAdapter,
  type AgentRequestMessage,
  type AgentStepManifest,
  type AgentTokenUsage,
  type PreparedAgentRequest
} from "@kernelbrand/protocol";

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
        ...(message.authoredReference ? { authoredReference: true } : {}),
        calls: message.calls.map(({ id, name, input }) => ({ id, name, input }))
      };
    case "tool":
      return { role: "tool", callId: message.callId, name: message.name, result: JSON.stringify(
        message.result.status === "failed" ? message.result : {
          status: message.result.status,
          value: message.result.value,
          ...(message.result.executionNotice ? { executionNotice: message.result.executionNotice } : {})
        }
      ) };
  }
}

export function structuredTextMessages(messages: readonly AgentRequestMessage[]) {
  const result: Array<{ role: "system" | "assistant" | "user"; content: string; authoredReference?: true }> = [];
  for (const message of messages) {
    const wire = toStreamMessage(message);
    if (wire.role === "tool" || typeof wire.content !== "string" || (wire.role === "assistant" && wire.calls?.length)) return;
    result.push({ role: wire.role, content: wire.content,
      ...(wire.role === "assistant" && wire.authoredReference ? { authoredReference: true } : {}) });
  }
  return result;
}

/** Attach observations after every tool call in the assistant batch has a corresponding receipt. */
function messagesWithMedia(
  request: Pick<PreparedAgentRequest, "messages" | "resolveMedia">,
  capabilities: { image: boolean; pdf: boolean; nativeToolMedia?: boolean },
  estimateOnly = false
): UpstreamStreamMessage[] {
  const outgoing: UpstreamStreamMessage[] = [];
  let pending: Exclude<ModelMessageContent, string>[number][] = [];
  const flush = () => {
    if (pending.length) outgoing.push({ role: "user", content: pending });
    pending = [];
  };
  for (const message of request.messages) {
    if (message.role !== "tool") flush();
    const wire = toStreamMessage(message);
    outgoing.push(wire);
    if (message.role !== "tool" || wire.role !== "tool" || message.result.status !== "verified") continue;
    const ref = message.result.value;
    if (!ref || typeof ref !== "object" || !("type" in ref) || ref.type !== "media_ref" ||
        !("artifactId" in ref) || typeof ref.artifactId !== "string") continue;
    const media = estimateOnly
      ? ("mimeType" in ref && typeof ref.mimeType === "string" ? { mimeType: ref.mimeType, data: "" } : undefined)
      : request.resolveMedia?.(message.callId, ref.artifactId);
    const supported = media && (media.mimeType === "application/pdf" ? capabilities.pdf : capabilities.image);
    if (!supported || !media) {
      wire.result = JSON.stringify({ status: "verified", value: ref, mediaStatus: media ? "unsupported" : "unavailable" });
      continue;
    }
    if (capabilities.nativeToolMedia) {
      wire.media = media;
      continue;
    }
    pending.push({ type: "text", text: wrapObservation("Workspace media returned for tool call " + message.callId) },
      { type: media.mimeType === "application/pdf" ? "file" : "image", data: "data:" + media.mimeType + ";base64," + media.data, mediaType: media.mimeType });
  }
  flush();
  return outgoing;
}

export function createUpstreamAgentAdapter(
  client: Pick<UpstreamModelClient, "stream"> & Partial<Pick<UpstreamModelClient, "inputMediaCapabilities" | "measureStreamInput">>,
  model: string,
  options: {
    trace?: AgentModelTraceLease;
    providerConfig?: LlmProviderConfig;
    observer?: UpstreamStreamObserver;
  } = {}
): AgentModelAdapter {
  const { trace, providerConfig, observer } = options;
  const mediaCapabilities = () => client.inputMediaCapabilities?.(providerConfig, model) ?? {
    image: providerConfig?.discoveredModel?.capabilities?.vision === true,
    pdf: providerConfig?.discoveredModel?.capabilities?.pdf === true
  };
  return {
    capabilities: { tools: true, structuredOutput: true, vision: true, audio: true, reasoning: true },
    measureInput(request) {
      return client.measureStreamInput?.({
        model, providerConfig, messages: messagesWithMedia(request, mediaCapabilities(), true),
        tools: request.tools, outputSchema: request.output?.schema
      });
    },
    async *model(request) {
      let usage: AgentTokenUsage | undefined;
      const hostTransport = request.wrapFetch;
      const wrapFetch: UpstreamStreamRequest["wrapFetch"] = (provider, actualModel, send) => {
        const transport = trace && !request.transportTraced ? tracePreparedRequest(trace, request, provider, send, actualModel) : send;
        return hostTransport?.(provider, transport) ?? transport;
      };
      const events = client.stream({
        model,
        messages: messagesWithMedia(request, mediaCapabilities()),
        tools: request.tools,
        outputSchema: request.output?.schema,
        traceStepId: request.manifest.stepId,
        signal: request.signal,
        providerConfig,
        observer: { ...observer, onFinish(provider, model, counts) {
          usage = upstreamTokenUsage(counts);
          observer?.onFinish?.(provider, model, counts);
        } },
        wrapFetch
      });
      for await (const event of events) yield event.kind === "finish" && usage ? { ...event, usage } : event;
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
