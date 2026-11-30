import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readHostInfrastructureConfig, readInstanceProfileConfig, writeInstanceProfileConfig } from "@kernelbrand/storage";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-model-bindings-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const instanceDir = join(root, "fixture.agent");
  const ownerMasterToken = "binding-test-token";
  const runtime = createDefaultDaemonRuntime({ instanceDir, ownerMasterToken, builtinPluginsDir: join(root, "plugins") });
  cleanups.push(() => runtime.close());
  const app = createUnifiedDaemonHttpApp(runtime);
  const write = (path: string, body: object, method = "PATCH") => app.request(`/api/admin/v1/${path}`, {
    method,
    headers: { "content-type": "application/json", "x-kernelbrand-owner-token": ownerMasterToken },
    body: JSON.stringify(body)
  });
  return { instanceDir, hostDir: runtime.hostDir, write };
}

it("checks model instance IDs before persisting profile and capability bindings", async () => {
  const { instanceDir, hostDir, write } = fixture();
  const before = readInstanceProfileConfig(instanceDir);
  const missing = { modelInstanceId: "missing-model-instance" };

  const rejects = async (resource: string, body: object, paths: (string | number)[][]) => {
    const response = await write(resource, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "UNKNOWN_MODEL_INSTANCE_BINDING",
      issues: paths.map((path) => ({ path, ...missing }))
    });
  };
  await rejects("config/profiles", {
    profiles: before.profiles.map((profile) => ({
      ...profile,
      primaryChat: missing,
      computeRegionOverrides: { ...profile.computeRegionOverrides, W2_agency_planner: missing }
    }))
  }, [
    ["profiles", 0, "primaryChat", "modelInstanceId"],
    ["profiles", 0, "computeRegionOverrides", "W2_agency_planner", "modelInstanceId"]
  ]);
  await rejects("capabilities/knowledge", { embeddingBinding: missing, rerankBinding: missing }, [
    ["capabilities", "knowledge", "embeddingBinding", "modelInstanceId"],
    ["capabilities", "knowledge", "rerankBinding", "modelInstanceId"]
  ]);
  await rejects("capabilities/multimodal", { ttsBinding: missing, sttBinding: missing }, [
    ["capabilities", "multimodal", "ttsBinding", "modelInstanceId"],
    ["capabilities", "multimodal", "sttBinding", "modelInstanceId"]
  ]);
  expect(readInstanceProfileConfig(instanceDir)).toEqual(before);

  const models = readHostInfrastructureConfig(hostDir).modelInstances;
  const realChat = { modelInstanceId: models.find((model) => model.capabilityKind === "chat")!.id };
  const response = await write("config/profiles", {
    profiles: before.profiles.map((profile) => ({ ...profile, primaryChat: realChat }))
  }, "PUT");
  expect(response.status).toBe(200);
  expect(readInstanceProfileConfig(instanceDir).profiles[0]?.primaryChat).toEqual(realChat);
});

it("allows clearing removed model bindings one slot at a time", async () => {
  const { instanceDir, write } = fixture();
  const before = readInstanceProfileConfig(instanceDir);
  const removed = { modelInstanceId: "force-removed-model-instance" };
  const existing = writeInstanceProfileConfig(instanceDir, {
    ...before,
    profiles: before.profiles.map((profile) => ({
      ...profile,
      primaryChat: removed,
      computeRegionOverrides: { ...profile.computeRegionOverrides, fallbackChat: removed }
    })),
    capabilities: {
      knowledge: { ...before.capabilities.knowledge, embeddingBinding: removed, rerankBinding: removed },
      multimodal: { ...before.capabilities.multimodal, ttsBinding: removed, sttBinding: removed }
    }
  });

  expect((await write("config/profiles", {
    profiles: existing.profiles.map((profile) => ({ ...profile, primaryChat: undefined }))
  }, "PUT")).status).toBe(200);
  expect((await write("capabilities/knowledge", { embeddingBinding: null })).status).toBe(200);
  expect((await write("capabilities/multimodal", { sttBinding: null })).status).toBe(200);

  const saved = readInstanceProfileConfig(instanceDir);
  const profile = saved.profiles[0]!;
  expect(profile.primaryChat).toBeUndefined();
  expect(profile.computeRegionOverrides.fallbackChat).toEqual(removed);
  expect(saved.capabilities.knowledge.embeddingBinding).toBeUndefined();
  expect(saved.capabilities.knowledge.rerankBinding).toEqual(removed);
  expect(saved.capabilities.multimodal.sttBinding).toBeUndefined();
  expect(saved.capabilities.multimodal.ttsBinding).toEqual(removed);
});
