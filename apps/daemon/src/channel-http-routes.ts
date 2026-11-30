import { registerChannelActions } from "./channel-actions.js";
import { Hono, type Context } from "hono";
import { ResponseContractUnavailable } from "./channel-inference.js";
import { ModelContextLimitError, ProviderNotConfiguredError, UpstreamInferenceError } from "@kernelbrand/model-providers";
import { CHANNEL_PROTOCOL_PATH } from "@kernelbrand/gateway";
import { HandshakeManifestSchema, type AudienceScope, type SensorModality, type VenueType } from "@kernelbrand/protocol";
import { readInstanceArchiveConfig } from "@kernelbrand/storage";
import { InstanceNotAwakenedError, type KernelBrandDaemonRuntime } from "./index.js";
import { registerChannelProtocolRunRoutes } from "./channel-runs.js";
import { readJsonObject, isOwnerRequest } from "./http-helpers.js";

export function registerChannelHttpRoutes(app: Hono, runtime: KernelBrandDaemonRuntime): void {
  const verifyOwner = (c: Context) => isOwnerRequest(runtime, c);
  registerChannelActions(app, runtime, verifyOwner);

  app.post(CHANNEL_PROTOCOL_PATH + "/connections", async (c) => {
    const raw = await readJsonObject(c);
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer /i, "");
    const parsed = HandshakeManifestSchema.safeParse({ ...raw, auth_token: token });
    if (!parsed.success) return c.json({ error: "INVALID_HANDSHAKE" }, 400);
    try {
      const claims = runtime.channelGateway.verifyScopedCapabilityToken(token, runtime.ownerMasterToken);
      if (!runtime.hasActiveInstance && (claims.target ?? "live") === "live") {
        return c.json({ error: "INSTANCE_NOT_AWAKENED" }, 503);
      }
      if (claims.instance_id && claims.instance_id !== readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id) {
        return c.json({ error: "INSTANCE_MISMATCH" }, 403);
      }
      if (claims.plugin_id && claims.generation !== runtime.generation(claims.plugin_id, claims.target)) {
        return c.json({ error: "PLUGIN_REMOVED" }, 403);
      }
      return c.json(runtime.channelGateway.handleHandshake(parsed.data, runtime.ownerMasterToken));
    } catch {
      return c.json({ error: "HANDSHAKE_REJECTED" }, 403);
    }
  });

  app.on(["PATCH", "DELETE"], CHANNEL_PROTOCOL_PATH + "/connections/:id", async (c) => {
    const id = c.req.param("id");
    if (!id) return c.json({ error: "CONNECTION_NOT_FOUND" }, 404);
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer /i, "");
    const closing = c.req.method === "DELETE";
    const body = closing ? {} : await readJsonObject(c);
    const capabilities = HandshakeManifestSchema.shape.capabilities.safeParse(body.capabilities);
    if (body.capabilities && !capabilities.success) return c.json({ error: "INVALID_CAPABILITIES" }, 400);
    const ok = runtime.channelGateway.updateConnection(id, token, closing, capabilities.data);
    return c.json({ ok }, ok ? 200 : 404);
  });

  registerChannelProtocolRunRoutes(app, runtime);

  app.post(CHANNEL_PROTOCOL_PATH + "/perception", async (c) => {
    const body = await readJsonObject(c);
    const text = String(body.text ?? body.summary_text ?? "").trim();
    if (!text) return c.json({ error: "EMPTY_PERCEPTION_TEXT" }, 400);
    if (!verifyOwner(c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    try {
      const turn = await runtime.handleChannelTurn(
        {
          principalId: "owner:local",
          thread: typeof body.thread === "string" ? body.thread : undefined,
          channel_id: typeof body.channel_id === "string" ? body.channel_id : undefined,
          text,
          venue_type: (body.venue_type as VenueType | undefined) ?? "private_1on1",
          audience_scope: body.audience_scope as AudienceScope | undefined,
          modality: (body.modality as SensorModality | undefined) ?? "text",
          mode: body.mode === "sandbox" ? "sandbox" : "live"
        },
        { deferDeliveryReceipt: true }
      );
      return c.json(turn);
    } catch (error) {
      if (error instanceof InstanceNotAwakenedError) {
        return c.json({ error: error.code, message: error.message, readiness: runtime.computeReadiness() }, 503);
      }
      if (error instanceof ProviderNotConfiguredError) {
        return c.json({ error: error.code, message: error.message }, 503);
      }
      if (error instanceof ResponseContractUnavailable) {
        return c.json({ error: "RESPONSE_CONTRACT_UNAVAILABLE", message: error.message }, 422);
      }
      if (error instanceof UpstreamInferenceError) {
        return c.json({ error: error.code, message: error.message }, 502);
      }
      if (error instanceof ModelContextLimitError) {
        return c.json({ error: error.code, message: error.message }, 422);
      }
      throw error;
    }
  });

  app.post(CHANNEL_PROTOCOL_PATH + "/receipt", async (c) => {
    const body = await readJsonObject(c);
    if (!verifyOwner(c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const receipt = runtime.handleChannelInterrupt({
      channel_id: typeof body.channel_id === "string" ? body.channel_id : undefined,
      intent_id: String(body.intent_id ?? "int_channel"),
      spoken_char_offset: Number(body.spoken_char_offset ?? 0),
      full_text: String(body.full_text ?? ""),
      mode: body.mode === "sandbox" ? "sandbox" : "live"
    });
    return c.json(receipt);
  });
}
