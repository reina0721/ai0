import { expect, it, vi } from "vitest";
import { probeUpstreamModelInstance } from "./index.js";

const baseUrl = "https://local-model.test/v1";
const config = { adapterType: "openai_compatible", baseUrl, modelId: "model", apiKeys: ["fixture"] } as const;

it.each([
  ["embedding", "/embeddings", () => Response.json({ data: [{ embedding: [0, 1] }] })],
  ["rerank", "/rerank", () => Response.json({ results: [{ index: 0, relevance_score: 0.2 }] })],
  ["tts", "/audio/speech", () => new Response(Uint8Array.of(1), { headers: { "content-type": "audio/mpeg" } })],
  ["stt", "/audio/transcriptions", () => Response.json({ text: "" })],
  ["image", "/images/generations", () => Response.json({ data: [{ b64_json: "dGVzdA==" }] })],
  ["moderation", "/moderations", () => Response.json({ results: [{ flagged: false }] })]
] as const)("verifies a %s capability using a minimal inference request", async (capabilityKind, path, reply) => {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(reply());
  await expect(probeUpstreamModelInstance({ ...config, capabilityKind, fetch: fetchMock }))
    .resolves.toMatchObject({ ok: true, status: "ready", httpStatus: 200 });
  const [url, request] = fetchMock.mock.calls[0]!;
  expect(url).toBe(baseUrl + path);
  expect(request?.method).toBe("POST");
  expect(new Headers(request?.headers).get("authorization")).toBe("Bearer fixture");
  if (capabilityKind === "stt") {
    const form = request?.body as FormData;
    expect(form.get("model")).toBe("model");
    const audio = form.get("file") as Blob;
    expect(audio.type).toBe("audio/wav");
    expect(await audio.slice(0, 4).text()).toBe("RIFF");
    expect(audio.size).toBeGreaterThan(44);
  } else {
    expect(JSON.parse(request?.body as string)).toMatchObject({ model: "model" });
  }
});

it.each(["chat", "embedding", "rerank", "tts", "stt", "image", "moderation"] as const)(
  "treats HTTP success without a %s output as an unsuccessful probe",
  async (capabilityKind) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({}));
    await expect(probeUpstreamModelInstance({ ...config, capabilityKind, fetch: fetchMock }))
      .resolves.toMatchObject({ ok: false, status: "error", httpStatus: 200 });
  }
);

it("reports custom audio probe support honestly and uses an explicitly known wire protocol", async () => {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 404 }));
  const input = { ...config, adapterType: "custom_http", capabilityKind: "tts", fetch: fetchMock } as const;
  await expect(probeUpstreamModelInstance(input)).resolves.toMatchObject({ ok: false, status: "configured" });
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(probeUpstreamModelInstance({ ...input, mediaProtocol: "openai_compatible" }))
    .resolves.toMatchObject({ ok: false, status: "error", httpStatus: 404 });
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("stops a probe before key failover when a request is canceled", async () => {
  const controller = new AbortController();
  const reason = new Error("probe canceled");
  const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async (_url, request) => {
    controller.abort(reason);
    expect(request?.signal?.reason).toBe(reason);
    return new Response(null, { status: 429 });
  });
  await expect(probeUpstreamModelInstance({
    ...config, apiKeys: ["first", "second"], capabilityKind: "embedding", fetch: fetchMock, signal: controller.signal
  })).rejects.toBe(reason);
  expect(fetchMock).toHaveBeenCalledOnce();
});
