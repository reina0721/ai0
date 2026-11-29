import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startStudioTaskModel() {
  const modelId = "studio-task-fixture";
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: modelId }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    const completion = JSON.parse(body) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function: { name: string } }>;
    };
    if (completion.model !== modelId) {
      response.writeHead(404).end();
      return;
    }

    const queryWithoutReceipt = body.includes("缺少回执的检索");
    const hasToolResult = completion.messages.some((message) => message.role === "tool");
    const search = completion.tools?.find((tool) => tool.function.name === "rag.search_docs");
    const callTool = search && !queryWithoutReceipt && !hasToolResult;
    const delta = callTool ? {
      tool_calls: [{
        index: 0,
        id: "browser-knowledge-call",
        type: "function",
        function: { name: search.function.name, arguments: "{}" }
      }]
    } : {
      content: queryWithoutReceipt ? "检索已完成。" : hasToolResult ? "已收到知识库检索结果。" : "已生成研究草稿。"
    };
    const frame = (change: object, reason: string | null) => "data: " + JSON.stringify({
      id: "studio-task-completion",
      model: modelId,
      created: 1,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: change, finish_reason: reason }]
    }) + "\n\n";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(frame(delta, null) + frame({}, callTool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    modelId,
    baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1",
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
