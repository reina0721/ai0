import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { runWorkspaceMediaCli, workspaceMediaFixture } from "./test-support/workspace-media.js";

const calls = [
  { id: "fixture_image", input: { path: "specimen.png" } },
  { id: "fixture_pdf", input: { path: "reference.pdf" } }
];
type Offering = { name: string; description: string };
type Payload = {
  tools?: (Offering | { function: Offering })[];
  messages: Record<string, unknown>[];
};

async function readBody(request: IncomingMessage) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks).toString("utf8");
}

function streamingReply(provider: string, model: string, name: string, text?: string) {
  if (provider === "anthropic") {
    const content = text === undefined ? calls.flatMap((call, index) => [
      { type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name, input: {} } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } },
      { type: "content_block_stop", index }
    ]) : [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 }
    ];
    return [
      { type: "message_start", message: { id: "fixture", model, role: "assistant", content: [], usage: { input_tokens: 30, output_tokens: 0 } } },
      ...content,
      { type: "message_delta", delta: { stop_reason: text === undefined ? "tool_use" : "end_turn" }, usage: { output_tokens: 10 } },
      { type: "message_stop" }
    ].map(frame => "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n").join("");
  }
  const delta = text === undefined ? {
    role: "assistant",
    tool_calls: calls.map((call, index) => ({
      index, id: call.id, type: "function", function: { name, arguments: JSON.stringify(call.input) }
    }))
  } : { role: "assistant", content: text };
  const packets = [
    { index: 0, delta, finish_reason: null },
    { index: 0, delta: {}, finish_reason: text === undefined ? "tool_calls" : "stop" }
  ];
  return packets.map(packet => "data: " + JSON.stringify({
    id: "fixture", object: "chat.completion.chunk", created: 1, model, choices: [packet]
  }) + "\n\n").join("") + "data: [DONE]\n\n";
}

it.each(["anthropic", "openai-compatible"] as const)("reads real workspace PNG and PDF through CLI and %s HTTP", async provider => {
  const model = "workspace-media-fixture";
  const fixture = workspaceMediaFixture();
  const png = fixture.png.toString("base64");
  const pdf = fixture.pdf.toString("base64");
  const key = "media-fixture-key";
  let requests = 0;
  let wireName: string | undefined;
  let failure: unknown;
  const server = createServer((req, res) => {
    void (async () => {
      expect(req.method).toBe("POST");
      expect(req.url).toBe(provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions");
      expect(provider === "anthropic" ? req.headers["x-api-key"] === key : req.headers.authorization === "Bearer " + key).toBe(true);
      const body = await readBody(req);
      const { tools, messages } = JSON.parse(body) as Payload;
      const offered = tools?.map(tool => "function" in tool ? tool.function : tool)
        .find(tool => tool.description.startsWith("workspace.read_media"));
      if (requests++ === 0) {
        expect(offered?.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/u);
        expect(body.includes(png) || body.includes(pdf)).toBe(false);
        wireName = offered!.name;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(streamingReply(provider, model, wireName));
        return;
      }
      expect(offered?.name).toBe(wireName);
      for (const call of calls) expect(body).toContain(call.id);
      if (provider === "anthropic") {
        expect(messages.at(-1)).toMatchObject({ role: "user", content: [
          { type: "tool_result", tool_use_id: calls[0]!.id, content: [{ type: "text" }, { type: "image", source: { media_type: "image/png", data: png } }] },
          { type: "tool_result", tool_use_id: calls[1]!.id, content: [{ type: "text" }, { type: "document", source: { media_type: "application/pdf", data: pdf } }] }
        ] });
      } else {
        expect(messages.slice(-3)).toMatchObject([
          { role: "tool", tool_call_id: calls[0]!.id },
          { role: "tool", tool_call_id: calls[1]!.id },
          { role: "user", content: [
            { type: "text" }, { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
            { type: "text" }, { type: "file", file: { file_data: "data:application/pdf;base64," + pdf } }
          ] }
        ]);
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(streamingReply(provider, model, wireName!, JSON.stringify(fixture.answer)));
    })().catch(error => {
      failure = error;
      res.writeHead(500).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await runWorkspaceMediaCli({
      provider, apiKey: key, model, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    }, fixture).catch(error => { throw failure ?? error; });
    expect(requests).toBe(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);
