import { expect, it, vi } from "vitest";
import { ModelRequestJournal } from "./model-request-trace.js";
import { UpstreamModelClient } from "./upstream-model-client.js";
import type { ModelStreamEvent } from "./upstream-model-contracts.js";

const baseUrl = "https://fixture.example/v1";

function completion(content: string) {
  const frame = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
    id: "fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "model-a",
    choices: [{ index: 0, delta, finish_reason }]
  }) + "\n\n";
  return new Response(frame({ content }, null) + frame({}, "stop") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" }
  });
}

async function collect(events: AsyncIterable<ModelStreamEvent>) {
  const result: ModelStreamEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

it("uses the configured fetch for streaming and the per-request fetch for structured inference", async () => {
  const journal = new ModelRequestJournal({ captureBodies: true });
  const defaultFetch = vi.fn<typeof fetch>().mockImplementation(async () => completion("hello"));
  const overrideFetch = vi.fn<typeof fetch>().mockImplementation(async () => completion('{"answer":42}'));
  const client = new UpstreamModelClient({
    baseUrl,
    apiKey: "fixture-credential",
    model: "client-default",
    fetch: defaultFetch,
    traceLease: journal.lease(),
    useCatalogContextWindow: true,
    discoveredModel: { modelId: "model-b", inferredCapability: "chat", contextWindow: 1 }
  });
  try {
    const events = await collect(client.stream({
      model: "model-a",
      traceStepId: "stream",
      messages: [{ role: "user", content: "hello" }],
      wrapFetch(provider, model, send) {
        expect(provider).toBe("openai-compatible");
        expect(model).toBe("model-a");
        expect(send).toBe(defaultFetch);
        return send;
      }
    }));
    expect(events).toEqual([{ kind: "delta", text: "hello" }, { kind: "finish" }]);
    expect(defaultFetch).toHaveBeenCalledOnce();
    const structured = await client.generateStructured({
      model: "model-a",
      system: "",
      observation: "calculate",
      trace: { stepId: "structured" },
      dynamicLlmConfig: { fetch: overrideFetch, model: "connection-default" },
      validate: value => typeof value.answer === "number" ? value.answer : undefined
    });
    expect(structured.value).toBe(42);
    expect(overrideFetch).toHaveBeenCalledOnce();
    expect(overrideFetch.mock.calls[0]?.[0]).toBe(baseUrl + "/chat/completions");
    expect(journal.read("structured")?.attempts[0]?.modelFields?.model).toBe("model-a");
    expect(JSON.stringify(journal.read("structured"))).not.toContain("fixture-credential");
  } finally {
    journal.clear();
  }
});

it.each(["stream", "structured"] as const)("passes cancellation into %s fetch and avoids retrying another key", async (mode) => {
  const caller = new AbortController();
  const reason = new Error("cancelled at caller");
  let started!: (signal: AbortSignal) => void;
  const pending = new Promise<AbortSignal>(resolve => { started = resolve; });
  const transport = vi.fn<typeof fetch>().mockImplementation((input, init) => new Promise((_resolve, reject) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (!signal) {
      started(caller.signal);
      reject(new Error("No request signal"));
      return;
    }
    started(signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const client = new UpstreamModelClient({ baseUrl, apiKeys: ["first", "second"], fetch: transport });
  const action = mode === "stream"
    ? collect(client.stream({ model: "model-a", messages: [{ role: "user", content: "test" }], signal: caller.signal }))
    : client.generateStructured({ model: "model-a", system: "", observation: "test", validate: value => value }, caller.signal);
  const result = expect(action).rejects.toBe(reason);
  try {
    const remoteSignal = await pending;
    expect(remoteSignal).not.toBe(caller.signal);
    caller.abort(reason);
    await result;
    expect(remoteSignal.aborted).toBe(true);
    expect(transport).toHaveBeenCalledOnce();
  } finally {
    caller.abort(reason);
  }
});
