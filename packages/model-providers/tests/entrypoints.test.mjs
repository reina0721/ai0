import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  ModelContextLimitError, ModelRequestJournal, UpstreamModelClient, fetchUpstreamProviderModels, probeUpstreamModelInstance
} from "@kernelbrand/model-providers";
import { inferDiscoveredCapability } from "@kernelbrand/model-providers/metadata";

test("resolves the package and metadata entry points by name", () => {
  const development = process.execArgv.includes("--conditions=development");
  for (const subpath of ["", "/metadata"]) {
    const name = "@kernelbrand/model-providers" + subpath;
    const relative = development ? `../src${subpath}/index.ts` : `../dist${subpath}/index.js`;
    assert.equal(import.meta.resolve(name), new URL(relative, import.meta.url).href);
  }
  assert.equal(inferDiscoveredCapability("nomic-embed-text"), "embedding");
});

test("discovers, probes, streams and decodes structured output through the public client", async t => {
  const model = "fixture-chat";
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-key") {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      calls.push("catalog");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (body.model !== model) {
      res.writeHead(400).end();
      return;
    }
    if (!body.stream) {
      calls.push("probe");
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ready" } }] }));
      return;
    }
    const structured = body.response_format?.type === "json_object";
    calls.push(structured ? "structured" : "stream");
    const content = structured ? '{"answer":42}' : "hello";
    const frame = (delta, finish_reason) => "data: " + JSON.stringify({
      id: "fixture-call", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason }]
    }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame({ content }, null) + frame({}, "stop") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const connection = {
    adapterType: "openai_compatible", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeys: ["test-key"]
  };
  const catalog = await fetchUpstreamProviderModels(connection);
  assert.equal(catalog.ok, true, catalog.detail);
  assert.equal(catalog.models[0].modelId, model);
  const probe = await probeUpstreamModelInstance({ ...connection, modelId: model, capabilityKind: "chat" });
  assert.equal(probe.status, "ready", probe.detail);

  const journal = new ModelRequestJournal({ captureBodies: true });
  t.after(() => journal.clear());
  const client = new UpstreamModelClient({ ...connection, model: "configured-default", traceLease: journal.lease() });
  const events = await Array.fromAsync(client.stream({ model, traceStepId: "say-hello", messages: [{ role: "user", content: "Say hello" }] }));
  assert.deepEqual(events, [{ kind: "delta", text: "hello" }, { kind: "finish" }]);
  const response = await client.generateStructured({
    model, system: "Return JSON.", observation: "What is 6 times 7?", trace: { stepId: "calculation" },
    validate: value => typeof value.answer === "number" ? value.answer : undefined
  });
  assert.equal(response.value, 42);
  assert.equal(response.model_used, model);
  for (const stepId of ["say-hello", "calculation"]) {
    const record = journal.read(stepId);
    assert.equal(record.attempts[0].modelFields.model, model);
    assert.ok(!JSON.stringify(record).includes(connection.apiKeys[0]));
  }

  const limited = new UpstreamModelClient({
    ...connection, useCatalogContextWindow: true,
    discoveredModel: { modelId: model, inferredCapability: "chat", contextWindow: 128, contextWindowIsInputLimit: true }
  });
  const longInput = "x".repeat(1024);
  await assert.rejects(Array.fromAsync(limited.stream({ model, messages: [{ role: "user", content: longInput }] })), ModelContextLimitError);
  await assert.rejects(limited.generateStructured({ model, system: "", observation: longInput, validate: () => true }), ModelContextLimitError);
  assert.deepEqual(calls, ["catalog", "probe", "stream", "structured"]);
});
