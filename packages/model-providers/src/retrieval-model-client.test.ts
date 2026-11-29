import { afterEach, expect, it, vi } from "vitest";
import { fetchEmbeddings, rerankDocuments, UpstreamModelClient } from "./index.js";

const connection = { baseUrl: "http://local-model.test/v1/", modelId: "model-a", apiKeys: [] };

afterEach(() => vi.unstubAllGlobals());

it("sends a keyless embedding request and restores vectors to their input order", async () => {
  const fetchModel = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    data: [{ index: 1, embedding: [3, 4] }, { index: 0, embedding: [1, 2] }]
  }));
  vi.stubGlobal("fetch", fetchModel);

  await expect(fetchEmbeddings(connection, ["first", "second"])).resolves.toEqual([[1, 2], [3, 4]]);
  const [url, request] = fetchModel.mock.calls[0]!;
  expect(url).toBe("http://local-model.test/v1/embeddings");
  expect(request).toMatchObject({ method: "POST", body: '{"model":"model-a","input":["first","second"]}' });
  expect(new Headers(request?.headers).has("authorization")).toBe(false);
});

it.each([
  [{ embedding: [1] }, { index: 1, embedding: [2] }],
  [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }],
  [{ index: 0, embedding: [1] }, { index: 1, embedding: [2, 3] }],
  [{ index: 0, embedding: [1] }, { index: 1, embedding: [null] }]
].map((data) => ({ data })))("rejects invalid indexes or dimensions in knowledge embeddings", async ({ data }) => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data })));
  await expect(fetchEmbeddings(connection, ["first", "second"])).rejects.toThrow("向量格式或维度无效");
});

it("retains public embedding adapter compatibility with unindexed rows and dimensions", async () => {
  const fetchModel = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    model: "reported-model", data: [{ embedding: [1, 2] }, { embedding: [3, 4] }]
  }));
  const adapter = new UpstreamModelClient({
    baseUrl: "https://model.test/embeddings",
    apiKey: "configured-key"
  }).asEmbeddingAdapter("model-a", fetchModel);
  const signal = new AbortController().signal;

  await expect(adapter.embed({ texts: ["first", "second"], dimensions: 2, signal })).resolves.toMatchObject({
    vectors: [[1, 2], [3, 4]], modelId: "reported-model", dimensions: 2
  });
  expect(fetchModel).toHaveBeenCalledWith("https://model.test/embeddings", expect.objectContaining({
    body: '{"model":"model-a","input":["first","second"],"dimensions":2}',
    signal
  }));
});

it("tries distinct keys on retryable HTTP failures and preserves rerank indexes", async () => {
  const fetchModel = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ results: [{ index: 1, relevance_score: 0.91 }] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const configured = { ...connection, apiKeys: ["key-one", "key-two", "key-one"], fetch: fetchModel, customHeaders: { "x-routing": "rerank" } };

  await expect(rerankDocuments(configured, "query", ["first", "second"])).resolves.toEqual([{ index: 1, score: 0.91 }]);
  await expect(rerankDocuments(configured, "query", ["first", "second"])).rejects.toThrow("服务返回 HTTP 503");
  expect(fetchModel).toHaveBeenCalledTimes(3);
  expect(fetchModel.mock.calls.slice(0, 2).map(([, req]) => new Headers(req?.headers).get("authorization")))
    .toEqual(["Bearer key-one", "Bearer key-two"]);
  expect(fetchModel.mock.calls[1]).toEqual(["http://local-model.test/v1/rerank", expect.objectContaining({
    headers: expect.objectContaining({ "x-routing": "rerank" }),
    body: '{"model":"model-a","query":"query","documents":["first","second"]}'
  })]);
});

it("rejects duplicate and out-of-range indexes from rerank providers", async () => {
  const fetchModel = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ results: [{ index: 0, relevance_score: 0.1 }, { index: 0, relevance_score: 0.8 }] }))
    .mockResolvedValueOnce(Response.json({ results: [{ index: 1, relevance_score: 0.8 }] }));
  vi.stubGlobal("fetch", fetchModel);
  for (const response of [1, 2]) {
    await expect(rerankDocuments(connection, "query", ["first"])).rejects.toThrow("精排响应无效");
    expect(fetchModel).toHaveBeenCalledTimes(response);
  }
});

it("propagates cancellation and applies one timeout budget across HTTP key attempts", async () => {
  const fetchModel = vi.fn<typeof fetch>().mockImplementation((_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })
  );
  vi.stubGlobal("fetch", fetchModel);
  const controller = new AbortController();
  const canceled = fetchEmbeddings(connection, ["text"], controller.signal);
  const reason = new Error("cancel embedding");
  controller.abort(reason);
  await expect(canceled).rejects.toBe(reason);

  fetchModel.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(fetchEmbeddings({ ...connection, apiKeys: ["one", "two"], timeoutMs: 50 }, ["text"]))
    .rejects.toMatchObject({ name: "TimeoutError" });
  expect(fetchModel.mock.calls[1]![1]?.signal).toBe(fetchModel.mock.calls[2]![1]?.signal);
});
