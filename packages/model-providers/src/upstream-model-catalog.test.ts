import { expect, it, vi } from "vitest";
import { fetchUpstreamProviderModels, type ProviderCatalogSourceAdapters } from "./index.js";

const geminiBase = "https://generativelanguage.googleapis.com/v1beta";
const compatibleBase = geminiBase + "/openai";

it("injects an adapter for one catalog source type and keeps other defaults", async () => {
  const replacementEndpoint = compatibleBase + "/injected-models";
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: "injected-gemini" }] }))
    .mockResolvedValueOnce(Response.json({ models: [{ name: "local-model" }] }));
  const injectedAdapters: ProviderCatalogSourceAdapters = {
    gemini: (_base, endpoint) => ({
      endpoints: [{ ...endpoint, url: replacementEndpoint }]
    })
  };

  expect(await fetchUpstreamProviderModels({
    adapterType: "gemini", baseUrl: compatibleBase, fetch: fetchMock
  }, injectedAdapters)).toMatchObject({ ok: true, models: [{ modelId: "injected-gemini" }] });
  expect(await fetchUpstreamProviderModels({
    adapterType: "ollama", baseUrl: "http://127.0.0.1:11434/v1", fetch: fetchMock
  }, injectedAdapters)).toMatchObject({ ok: true, models: [{ modelId: "local-model" }] });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    replacementEndpoint, "http://127.0.0.1:11434/api/tags"
  ]);
});

it("loads all native Gemini catalog pages with source-specific authentication and limits", async () => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      models: [{
        name: "models/gemini-chat",
        supportedGenerationMethods: ["generateContent"],
        inputTokenLimit: 65536,
        outputTokenLimit: 4096
      }],
      nextPageToken: "page two"
    }))
    .mockResolvedValueOnce(Response.json({
      models: [{
        name: "models/gemini-embedding",
        supportedGenerationMethods: ["embedContent"]
      }]
    }));

  const catalog = await fetchUpstreamProviderModels({
    adapterType: "gemini", baseUrl: compatibleBase, apiKeys: ["test-gemini-key"], fetch: fetchMock
  });
  expect(catalog).toMatchObject({
    ok: true,
    catalogSource: "upstream",
    models: [
      {
        modelId: "gemini-chat", inferredCapability: "chat",
        contextWindow: 65536, contextWindowIsInputLimit: true, maxOutputTokens: 4096
      },
      { modelId: "gemini-embedding", inferredCapability: "embedding" }
    ]
  });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    geminiBase + "/models",
    geminiBase + "/models?pageToken=page+two"
  ]);
  for (const [, request] of fetchMock.mock.calls) {
    const headers = new Headers(request?.headers);
    expect(headers.get("x-goog-api-key")).toBe("test-gemini-key");
    expect(headers.has("authorization")).toBe(false);
    expect(request?.redirect).toBe("error");
  }
});

it("uses compatible catalog authentication when the native Gemini endpoint is unavailable", async () => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: "gemini-compat" }] }));

  const catalog = await fetchUpstreamProviderModels({
    adapterType: "gemini", baseUrl: compatibleBase, apiKeys: ["test-gemini-key"], fetch: fetchMock
  });
  expect(catalog).toMatchObject({ ok: true, models: [{ modelId: "gemini-compat", inferredCapability: "chat" }] });
  const [url, request] = fetchMock.mock.calls[1]!;
  expect(url).toBe(compatibleBase + "/models");
  const headers = new Headers(request?.headers);
  expect(headers.get("authorization")).toBe("Bearer test-gemini-key");
  expect(headers.has("x-goog-api-key")).toBe(false);
});

it("cancels paginated discovery before trying the compatibility endpoint or another key", async () => {
  const controller = new AbortController();
  const reason = new Error("catalog canceled");
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ models: [], nextPageToken: "next" }))
    .mockImplementationOnce(async (_url, request) => {
      controller.abort(reason);
      expect(request?.signal?.reason).toBe(reason);
      return Response.json({ models: [] });
    });
  await expect(fetchUpstreamProviderModels({
    adapterType: "gemini",
    baseUrl: compatibleBase,
    apiKeys: ["first", "second"],
    fetch: fetchMock,
    signal: controller.signal
  })).rejects.toBe(reason);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    geminiBase + "/models", geminiBase + "/models?pageToken=next"
  ]);
});

it("uses injected fetch for the documented catalog fallback", async () => {
  const definition = (model: string) => ({ properties: { model: { enum: [model] } } });
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 405 }))
    .mockResolvedValueOnce(Response.json({ components: { schemas: {
      ChatCompletionTextRequest: definition("chat"),
      ChatCompletionVisionRequest: definition("vision")
    } } }));

  const result = await fetchUpstreamProviderModels({
    adapterType: "zhipu", baseUrl: "https://open.bigmodel.cn/api/paas/v4", fetch: fetchMock
  });
  expect(fetchMock.mock.calls[1]?.[0]).toBe("https://docs.bigmodel.cn/openapi/openapi.json");
  expect(result).toMatchObject({
    ok: true, catalogSource: "official_docs",
    models: [{ modelId: "chat", capabilities: { vision: false } }, { modelId: "vision", capabilities: { vision: true } }]
  });
});
