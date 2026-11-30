import { randomBytes, randomInt } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { UpstreamModelClient, type LlmProviderConfig } from "@kernelbrand/model-providers";
import { runAgentCli } from "../agent-cli.js";
import { createUpstreamAgentAdapter } from "../upstream-agent-adapter.js";
import { pdfFixture } from "./pdf-fixture.js";

const colors = { red: [218, 34, 34], blue: [40, 80, 211], green: [32, 160, 51] } as const;
const shapes = ["circle", "square"] as const;

function pngFixture(color: (typeof colors)[keyof typeof colors], shape: (typeof shapes)[number]) {
  const size = 160;
  const lineBytes = 1 + size * 3;
  const pixels = Buffer.alloc(lineBytes * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - size / 2;
      const dy = y - size / 2;
      const inside = shape === "circle" ? dx * dx + dy * dy <= 52 * 52 : Math.abs(dx) < 49 && Math.abs(dy) < 49;
      pixels.set(inside ? color : [255, 255, 255], y * lineBytes + 1 + x * 3);
    }
  }
  function chunk(name: string, data: Buffer) {
    const typeAndData = Buffer.concat([Buffer.from(name, "ascii"), data]);
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    typeAndData.copy(bytes, 4);
    bytes.writeUInt32BE(crc32(typeAndData), bytes.length - 4);
    return bytes;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))
  ]);
}

export function workspaceMediaFixture() {
  const color = (Object.keys(colors) as (keyof typeof colors)[])[randomInt(3)]!;
  const shape = shapes[randomInt(shapes.length)]!;
  const code = "MEDIA-" + randomBytes(4).toString("hex").toUpperCase();
  return {
    png: pngFixture(colors[color], shape),
    pdf: pdfFixture(["Workspace media verification", "The document code is " + code]),
    answer: { color, shape, code }
  };
}

const prompt = [
  "Open specimen.png and reference.pdf with the registered workspace media reading tool.",
  "Read the image and the PDF themselves, then return one JSON object.",
  'Use the keys "color" (a single English color word), "shape" (a single English shape word), and "code" (the exact document code).',
  "Do not guess or use other tools."
].join(" ");

export async function runWorkspaceMediaCli(
  config: LlmProviderConfig & { model: string },
  fixture: ReturnType<typeof workspaceMediaFixture>
) {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-media-"));
  const png = fixture.png.toString("base64");
  const pdf = fixture.pdf.toString("base64");
  let sentImage = false;
  let sentPdf = false;
  let failedHttp: number | undefined;
  const send = config.fetch ?? globalThis.fetch;
  const providerConfig: LlmProviderConfig = {
    ...config,
    strictToolNames: true,
    timeoutMs: 30_000,
    maxTokens: 1024,
    discoveredModel: {
      modelId: config.model,
      inferredCapability: "chat",
      capabilities: { vision: true, pdf: true, tools: true, streaming: true, reasoning: false }
    },
    fetch: async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
      const response = await send(input, init);
      if (response.ok) {
        sentImage ||= body.includes(png);
        sentPdf ||= body.includes(pdf);
      } else failedHttp = response.status;
      return response;
    }
  };
  try {
    writeFileSync(join(root, "specimen.png"), fixture.png);
    writeFileSync(join(root, "reference.pdf"), fixture.pdf);
    const adapter = createUpstreamAgentAdapter(new UpstreamModelClient(providerConfig), config.model, { providerConfig });
    const output: string[] = [];
    let exitCode: number;
    try {
      exitCode = await runAgentCli(["--workspace", root, "--read-only", "--prompt", prompt], {
        writeOut: text => output.push(text), writeErr() {}
      }, { adapter });
    } catch {
      // Provider errors can include request details. Report only the HTTP status
      // and never include response bodies, headers, or the configured credential.
      throw new Error(failedHttp === undefined ? "The media CLI did not complete" : `Media upstream returned HTTP ${failedHttp}`);
    }
    if (exitCode !== 0 || !sentImage || !sentPdf) throw new Error("The CLI did not send both workspace media results successfully");
    const body = output.join("").match(/\{[^{}]+\}/u)?.[0];
    let response: Partial<typeof fixture.answer> = {};
    try { if (body) response = JSON.parse(body) as typeof response; } catch { /* Model response format below. */ }
    if (typeof response?.color !== "string" || response.color.trim().toLowerCase() !== fixture.answer.color ||
        typeof response?.shape !== "string" || response.shape.trim().toLowerCase() !== fixture.answer.shape ||
        typeof response?.code !== "string" || response.code.trim().toUpperCase() !== fixture.answer.code) {
      throw new Error("The media reply did not identify the image color, shape, and PDF code");
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
