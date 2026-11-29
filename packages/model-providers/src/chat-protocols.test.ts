import { expect, it } from "vitest";
import { UpstreamModelClient, type ModelStreamEvent } from "./index.js";

async function collect(stream: AsyncIterable<ModelStreamEvent>) {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

it("encodes system and user messages for Anthropic Messages and decodes its named SSE events", async () => {
  const model = "claude-fixture";
  const client = new UpstreamModelClient({
    adapterType: "anthropic", baseUrl: "https://fixture.invalid/v1", apiKey: "test-token",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      expect(request.url).toBe("https://fixture.invalid/v1/messages");
      expect(request.headers.get("x-api-key")).toBe("test-token");
      const body = await request.json();
      expect(body).toMatchObject({
        model, stream: true, system: [{ type: "text", text: "Be brief" }],
        messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      });
      const frames = [
        { type: "message_start", message: { id: "test", model, role: "assistant", content: [], usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ];
      return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } });
    }
  });
  const events = await collect(client.stream({ model, messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hello" }] }));
  expect(events).toEqual([{ kind: "delta", text: "Hi" }, { kind: "finish" }]);
});

it("decodes OpenAI-compatible streamed tool calls over a keyless Ollama connection", async () => {
  const model = "local-fixture";
  const client = new UpstreamModelClient({
    adapterType: "ollama", baseUrl: "http://127.0.0.1:11434/v1",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      expect(request.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
      expect(request.headers.has("authorization")).toBe(false);
      expect(await request.json()).toMatchObject({ model, stream: true, tools: [{ type: "function", function: { name: "lookup" } }] });
      const frame = (delta: object, finish: string | null) => "data: " + JSON.stringify({
        id: "test", model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }]
      }) + "\n\n";
      const start = { tool_calls: [{ index: 0, type: "function", id: "call1", function: { name: "lookup", arguments: '{"id":' } }] };
      const end = { tool_calls: [{ index: 0, function: { arguments: "42}" } }] };
      return new Response(frame(start, null) + frame(end, null) + frame({}, "tool_calls") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }
  });
  const events = await collect(client.stream({ model, messages: [{ role: "user", content: "Look this up" }],
    tools: [{ name: "lookup", description: "Look up a number", inputSchema: { type: "object", properties: { id: { type: "number" } } } }]
  }));
  expect(events).toEqual([{ kind: "tool", id: "call1", name: "lookup", input: { id: 42 } }, { kind: "finish" }]);
});
