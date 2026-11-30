import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { UpstreamModelClient } from "@kernelbrand/model-providers";
import type { HostWebhookSource } from "@kernelbrand/protocol";
import { readConsoleStudioConfig, readHostInfrastructureConfig, readHostVaultKey, readInstanceArchiveConfig } from "@kernelbrand/storage";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";
import { resolveHostChatProvider } from "./runtime-provider.js";
import { createUpstreamAgentAdapter } from "./upstream-agent-adapter.js";

export const webhookVaultBucket = (sourceId: string) => `webhook:${sourceId}`;
const MAX_BYTES = 128 * 1024;

async function readPayload(request: Request): Promise<Buffer | undefined> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) > MAX_BYTES)) return undefined;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > MAX_BYTES) { await reader.cancel(); return undefined; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

function matches(payload: unknown, source: HostWebhookSource): boolean {
  return source.matches.every(({ path, equals }) => {
    let value = payload;
    for (const key of path) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return false;
      value = (value as Record<string, unknown>)[key];
    }
    return value === equals;
  });
}

export function registerWebhookIngress(app: Hono, runtime: KernelBrandDaemonRuntime): void {
  app.post("/protocol/v0/webhooks/:sourceId", async c => {
    const sourceId = c.req.param("sourceId");
    const infrastructure = readHostInfrastructureConfig(runtime.hostDir);
    const source = infrastructure.webhooks.find(entry => entry.id === sourceId && entry.enabled);
    if (!source || !runtime.hasActiveInstance || readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id !== source.instanceId) {
      return c.json({ error: "WEBHOOK_UNAVAILABLE" }, 404);
    }
    const secret = readHostVaultKey(runtime.hostDir, webhookVaultBucket(sourceId), source.keyId);
    const signature = c.req.header("x-kernelbrand-signature-256") ?? c.req.header("x-hub-signature-256");
    if (!secret || !signature || !/^sha256=[0-9a-f]{64}$/iu.test(signature)) return c.json({ error: "WEBHOOK_SIGNATURE_INVALID" }, 401);
    const raw = await readPayload(c.req.raw);
    if (!raw) return c.json({ error: "WEBHOOK_BODY_TOO_LARGE" }, 413);
    const hmac = createHmac("sha256", secret).update(raw).digest();
    if (!timingSafeEqual(hmac, Buffer.from(signature.slice(7), "hex"))) return c.json({ error: "WEBHOOK_SIGNATURE_INVALID" }, 401);

    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
    catch { return c.json({ error: "WEBHOOK_JSON_INVALID" }, 400); }
    if (!matches(payload, source)) return c.json({ status: "ignored" }, 202);
    if (readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id !== source.instanceId) return c.json({ error: "WEBHOOK_UNAVAILABLE" }, 404);

    const current = readHostInfrastructureConfig(runtime.hostDir).webhooks.find(entry => entry.id === sourceId && entry.enabled);
    if (!current || JSON.stringify(current) !== JSON.stringify(source) ||
      readHostVaultKey(runtime.hostDir, webhookVaultBucket(sourceId), source.keyId) !== secret) {
      return c.json({ error: "WEBHOOK_UNAVAILABLE" }, 404);
    }
    const { agent, storage } = runtime.selectTarget(source.mode);
    const digest = createHash("sha256").update(raw).digest("hex");
    const sessionId = `session:webhook:${sourceId}:${digest}`;
    if (!storage.claimWebhookDelivery(sourceId, digest, sessionId, Date.now())) return c.json({ status: "duplicate", sessionId }, 202);
    const config = resolveHostChatProvider(infrastructure, runtime.hostDir)?.config;
    const adapter = source.modelPackageId ? undefined : createUpstreamAgentAdapter(
      config ? new UpstreamModelClient(config) : runtime.channelUpstream, config?.model ?? runtime.channelFallbackModel ?? ""
    );
    try {
      await agent.runScopedTurn({ runId: `webhook_${sourceId}_${digest.slice(0, 24)}`, sessionId, channelId: `webhook:${sourceId}`,
        principalId: `webhook:${sourceId}`, principalTrust: "stranger", audienceScope: "only_owner", taintLevel: "untrusted_external",
        userText: `[Webhook: ${sourceId}]`, signal: runtime.targetSignal(source.mode), modelPackageId: source.modelPackageId, adapter,
        inputs: [
          { source: "host.webhook.rule", role: "developer_frame", content: source.prompt },
          { source: `webhook:${sourceId}`, role: "untrusted_observation", taint: "untrusted_external", content: JSON.stringify(payload) }
        ],
        allowsTool: (packageId, name, meta) => meta.capabilityRisk === "read_only_safe" &&
          source.allowedTools.some(tool => tool.packageId === packageId && tool.name === name),
        maxRunTokens: readConsoleStudioConfig(runtime.instanceDir).agentStudio.maxRunTokens,
        maxSteps: 4
      });
    } catch { return c.json({ error: "WEBHOOK_SESSION_FAILED", sessionId }, 503); }
    return c.json({ status: "accepted", sessionId }, 202);
  });
}
