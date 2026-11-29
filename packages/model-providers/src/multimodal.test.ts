import { expect, it } from "vitest";
import { UpstreamModelClient } from "./index.js";

it("preserves binary speech, transcription timing and image responses at the public adapter boundary", async () => {
  const client = new UpstreamModelClient({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" });
  const signal = new AbortController().signal;
  const audio = Uint8Array.of(0, 255, 1);
  const audioRequest: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/audio/transcriptions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
    const form = init?.body as FormData;
    expect(form.get("language")).toBe("en");
    expect(form.get("model")).toBe("transcriber");
    expect(new Uint8Array(await (form.get("file") as Blob).arrayBuffer())).toEqual(audio);
    return Response.json({ text: "hello", duration: 0.35, segments: [{ start: 0.05, end: 0.35, text: "hello" }] });
  };
  expect(await client.asTranscriptionAdapter("transcriber", audioRequest).transcribe({
    audio, mimeType: "audio/wav", language: "en", signal
  })).toMatchObject({ text: "hello", durationMs: 350, segments: [{ startMs: 50, endMs: 350, text: "hello" }] });

  const voice = client.asSpeechAdapter("voice", async (url, init) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/audio/speech");
    expect(JSON.parse(String(init?.body))).toEqual({ model: "voice", voice: "alto", input: "hello", response_format: "wav" });
    return new Response(audio);
  });
  const chunks = [];
  for await (const packet of voice.synthesize({ text: "hello", voiceId: "alto", format: "wav", signal })) {
    chunks.push(packet);
  }
  expect(chunks).toEqual([{ chunk: audio, mimeType: "audio/wav" }]);

  const image = await client.asImageGenerationAdapter("painter", async (url, init) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/images/generations");
    expect(JSON.parse(String(init?.body))).toMatchObject({ prompt: "tree", size: "1024x1024", response_format: "b64_json", n: 1 });
    return Response.json({ data: [{ b64_json: "YWJj", revised_prompt: "oak tree" }] });
  }).generateImage({ prompt: "tree", signal });
  expect(image).toEqual({ modelId: "painter", images: [{ mimeType: "image/png", dataOrUri: "YWJj", revisedPrompt: "oak tree" }] });
});

it("shares credential ordering across multimodal adapters and stops failover after cancellation", async () => {
  const client = new UpstreamModelClient({ baseUrl: "https://fixture.invalid/v1", apiKeys: ["first", "second"] });
  const controller = new AbortController();
  const canceled = new Error("image request canceled");
  const attempted: Array<string | null> = [];
  const fetchModel: typeof fetch = async (url, init) => {
    const key = new Headers(init?.headers).get("authorization");
    attempted.push(key);
    expect(init?.signal).toBe(controller.signal);
    if (String(url).endsWith("/embeddings")) {
      return key === "Bearer first" ? new Response(null, { status: 503 }) : Response.json({ data: [{ embedding: [1] }] });
    }
    if (String(url).endsWith("/audio/transcriptions")) return Response.json({ text: "hello" });
    expect(String(url)).toBe("https://fixture.invalid/v1/images/generations");
    controller.abort(canceled);
    throw new Error("underlying transport interrupted");
  };
  const signal = controller.signal;

  await expect(client.asEmbeddingAdapter(undefined, fetchModel).embed({ texts: ["hello"], signal }))
    .resolves.toMatchObject({ vectors: [[1]] });
  await expect(client.asTranscriptionAdapter(undefined, fetchModel).transcribe({ audio: "AA==", mimeType: "audio/wav", signal }))
    .resolves.toMatchObject({ text: "hello" });
  await expect(client.asImageGenerationAdapter(undefined, fetchModel).generateImage({ prompt: "image", signal }))
    .rejects.toBe(canceled);
  expect(attempted).toEqual(["Bearer first", "Bearer second", "Bearer second", "Bearer first"]);
});
