import { join } from "node:path";
import { integratedProviderBaseUrl } from "@kernelbrand/model-providers/metadata";
import { VerifiableTurnTraceSchema, type ExpressionEnvelope, type ModelInstance, type VerifiableTurnTrace } from "@kernelbrand/protocol";
import { readInstanceArchiveConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { lifecycleFixture } from "./test-support/lifecycle.js";

it("probes a configured OpenCode Go model and persists a real turn from a temporary host", async (ctx) => {
  const keyVariable = "KERNELBRAND_LIVE_OPENCODE_GO_API_KEY";
  const modelVariable = "KERNELBRAND_LIVE_OPENCODE_GO_MODEL";
  const hasKey = Boolean(process.env[keyVariable]?.trim());
  const modelId = process.env[modelVariable]?.trim();
  if (!hasKey || !modelId) {
    const missing = [hasKey ? undefined : keyVariable, modelId ? undefined : modelVariable].filter(Boolean);
    throw new Error(`Set ${missing.join(", ")} to run the real OpenCode Go test.`);
  }

  const baseUrl = integratedProviderBaseUrl("opencode_go");
  if (!baseUrl) throw new Error("OpenCode Go provider metadata is missing its default endpoint.");

  const { runtime, instancesRoot, request, readiness, connectChannel } = lifecycleFixture(ctx, { includeErrorBody: false });
  await readiness("L0_UNCLAIMED");
  await request("/api/admin/v1/host/claim", "POST", {});
  await readiness("L1_CLAIMED_NO_PROVIDER");

  const { models } = await request<{ models: ModelInstance[] }>("/api/admin/v1/integrations/sources", "POST", {
    id: "opencode-go-live-test",
    label: "OpenCode Go",
    vendor: "OpenCode Go",
    adapterType: "opencode_go",
    baseUrl,
    supportedCapabilities: ["chat"],
    initialApiKey: `$${keyVariable}`,
    initialModels: [modelId]
  }, 201);
  const model = models.find((entry) => entry.sourceId === "opencode-go-live-test" && entry.modelId === modelId);
  if (!model) throw new Error("The temporary host did not create the OpenCode Go model.");

  const probe = await request<{ ok: boolean; httpStatus?: number }>(
    `/api/admin/v1/integrations/models/${model.id}/test`, "POST", {}
  );
  expect(probe.ok, `OpenCode Go model probe failed (upstream HTTP status: ${probe.httpStatus ?? "unavailable"})`).toBe(true);

  expect((await readiness("L2_PROVIDER_READY_NO_INSTANCE")).checks).toMatchObject({
    defaultChatModel: modelId,
    defaultChatModelInstanceId: model.id,
    providerReady: true,
    instanceReady: false
  });

  const { cardId } = await request<{ cardId: string }>(
    "/api/admin/v1/cards",
    "POST",
    {
      card: {
        spec: "chara_card_v3",
        spec_version: "3.0",
        data: {
          name: "Nagi",
          description: "你是 Nagi，一位安静的天文台管理员。",
          extensions: { "kernelbrand.blueprint.v1": { capability_slot_overrides: { reasoning: { mode: "Inherit" } } } }
        }
      }
    },
    201
  );
  await request("/api/admin/v1/instances/instantiate", "POST", { cardId }, 201);
  expect(runtime.instanceDir).toBe(join(instancesRoot, "nagi.agent"));
  expect(readInstanceArchiveConfig(runtime.instanceDir).manifest.capability_slot_overrides?.reasoning?.mode).toBe("Inherit");
  expect((await readiness("L4_INSTANCE_NO_CHANNEL")).checks.bindingValid).toBe(true);
  const { channelId } = await connectChannel();
  expect((await readiness("L5_LIVE_READY")).missing_prerequisites).toEqual([]);

  const text = "你好，请用一句话简短介绍你自己。";
  const turn = await request<{
    expression: ExpressionEnvelope;
    trace: VerifiableTurnTrace;
    provider: { name: string; model: string };
  }>("/protocol/v0/channel/perception", "POST", {
    text,
    channel_id: channelId,
    venue_type: "private_1on1",
    audience_scope: "only_owner"
  });
  expect(turn.provider).toMatchObject({ name: "opencode_go", model: modelId });
  expect(turn.expression.fallback_text.trim().length).toBeGreaterThan(0);
  const trace = VerifiableTurnTraceSchema.parse(runtime.storage.getDecisionTraceByEvent(turn.trace.turn_event_id));
  expect(trace).toEqual(turn.trace);
  expect(trace.steps.step1_perception.summary_text).toBe(text);
  expect(trace.steps.step7_emitted_intent.fallback_text).toBe(turn.expression.fallback_text);
}, 90_000);
