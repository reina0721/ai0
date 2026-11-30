import { it } from "vitest";
import { runWorkspaceMediaCli, workspaceMediaFixture } from "./test-support/workspace-media.js";

it("asks a real upstream model to read a workspace PNG and PDF through the CLI", async () => {
  const apiKey = process.env.KERNELBRAND_LIVE_MEDIA_API_KEY?.trim();
  const model = process.env.KERNELBRAND_LIVE_MEDIA_MODEL?.trim();
  if (!apiKey || !model) throw new Error("Set KERNELBRAND_LIVE_MEDIA_API_KEY and KERNELBRAND_LIVE_MEDIA_MODEL to run the live media acceptance test");
  const provider = process.env.KERNELBRAND_LIVE_MEDIA_PROVIDER?.trim() || "anthropic";
  if (provider !== "anthropic" && provider !== "openai-compatible") {
    throw new Error("KERNELBRAND_LIVE_MEDIA_PROVIDER must be anthropic or openai-compatible");
  }
  const baseUrl = process.env.KERNELBRAND_LIVE_MEDIA_BASE_URL?.trim();
  if (baseUrl) {
    const endpoint = URL.parse(baseUrl);
    if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("KERNELBRAND_LIVE_MEDIA_BASE_URL must be an HTTPS API root without credentials, query or fragment");
    }
  }
  await runWorkspaceMediaCli({ apiKey, model, provider, baseUrl }, workspaceMediaFixture());
}, 120_000);
