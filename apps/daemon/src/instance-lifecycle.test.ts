import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CharacterCardV3Schema } from "@kernelbrand/protocol";
import { readConsoleStudioConfig, readInstanceArchiveConfig, writeConsoleStudioConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

it("exports the selected archive's current role only to Owner and preserves the source card across instances", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-card-http-"));
  const legacy = join(root, "legacy.agent");
  const owner = "fixture-card-export-owner";
  const runtime = createDefaultDaemonRuntime({ instanceDir: legacy, ownerMasterToken: owner });
  const app = createUnifiedDaemonHttpApp(runtime);
  const api = "/api/admin/v1";
  const request = (path: string, method = "GET", body?: unknown, authorized = true) => app.request(api + path, {
    method,
    headers: { "content-type": "application/json", ...(authorized ? { "x-kernelbrand-owner-token": owner } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const raw = {
    spec: "chara_card_v3", spec_version: "3.0", envelope: { kept: true },
    data: { name: "Source Template", description: "Original role.", system_prompt: "Original instruction.", first_mes: "Original welcome.",
      post_history_instructions: "Original post.", unknownAsset: { type: "asset" }, extensions: { "vendor.extra": { revision: 2 } } }
  };
  const edit = (dir: string, displayName: string, coreSystemPrompt: string) => {
    const saved = readConsoleStudioConfig(dir);
    writeConsoleStudioConfig(dir, { ...saved, agentStudio: { ...saved.agentStudio, displayName, coreSystemPrompt } });
  };
  const url = (instanceId: string, suffix = "") => "/instances/" + encodeURIComponent(instanceId) + "/export-card" + suffix;
  const instantiate = async (slug: string) => {
    const response = await request("/instances/instantiate", "POST", { cardId: "shared-card", slug });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    return body as { instanceId: string; instanceDir: string };
  };
  const exported = async (instanceId: string, suffix?: string) => {
    const response = await request(url(instanceId, suffix));
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return CharacterCardV3Schema.parse(body.card);
  };
  try {
    const legacyConfig = readInstanceArchiveConfig(legacy);
    const importResponse = await request("/cards", "POST", { cardId: "shared-card", card: raw });
    expect(importResponse.status).toBe(201);
    const { card } = await importResponse.json();
    const first = await instantiate("first");
    edit(first.instanceDir, "First edited role", "Only the first role's prompt.");
    const second = await instantiate("second");
    edit(second.instanceDir, "Second edited role", "Only the second role's prompt.");
    expect(runtime.instanceDir).toBe(second.instanceDir);

    expect((await request(url(first.instanceId, "?view=current"), "GET", undefined, false)).status).toBe(401);
    expect((await request(url(first.instanceId, "?view=unknown"))).status).toBe(400);
    expect(await exported(first.instanceId)).toEqual(card);
    expect(await exported(second.instanceId, "?view=source")).toEqual(card);
    for (const [id, name, prompt] of [
      [first.instanceId, "First edited role", "Only the first role's prompt."],
      [second.instanceId, "Second edited role", "Only the second role's prompt."]
    ] as const) {
      expect(await exported(id, "?view=current")).toMatchObject({
        envelope: raw.envelope,
        data: { name, system_prompt: prompt, unknownAsset: raw.data.unknownAsset,
          first_mes: raw.data.first_mes, extensions: raw.data.extensions }
      });
    }

    const studio = readConsoleStudioConfig(second.instanceDir);
    const studioPost = (path: string, body: unknown) => app.request("/api/studio/" + path, { method: "POST",
      headers: { "content-type": "application/json", "x-kernelbrand-owner-token": owner }, body: JSON.stringify(body) });
    const newCard = CharacterCardV3Schema.parse({ ...studio.agentStudio.currentCharacterCard,
      data: { name: "Draft", system_prompt: "A new structured draft.", post_history_instructions: "Late field." } });
    const structuredConfig = { ...studio, agentStudio: { ...studio.agentStudio, currentCharacterCard: newCard } };
    const preview = await studioPost("prompt-preview", { config: structuredConfig, text: "preview" });
    expect(preview.status).toBe(200);
    expect((await preview.json()).privatePreview.promptText).toContain("A new structured draft.");
    expect((await exported(second.instanceId, "?view=current")).data.name).toBe("Second edited role");
    expect((await studioPost("config", structuredConfig)).status).toBe(200);
    const legacyEdit = readConsoleStudioConfig(second.instanceDir);
    legacyEdit.agentStudio.coreSystemPrompt = "Legacy editor sent the entire config.";
    expect((await studioPost("config", legacyEdit)).status).toBe(200);
    expect((await exported(second.instanceId, "?view=current")).data).toMatchObject({
      name: "Draft", system_prompt: legacyEdit.agentStudio.coreSystemPrompt, post_history_instructions: "Late field."
    });

    expect((await exported(legacyConfig.manifest.instance_id)).data.name).toBe(legacyConfig.identity.display_name);
    edit(legacy, "Legacy edited role", "Legacy prompt.");
    expect((await exported(legacyConfig.manifest.instance_id, "?view=current")).data).toMatchObject({
      name: "Legacy edited role", system_prompt: "Legacy prompt."
    });
    expect((await exported(legacyConfig.manifest.instance_id)).data.name).toBe(legacyConfig.identity.display_name);
    expect((await request("/instances/" + legacyConfig.manifest.instance_id + "/export-blueprint")).status).toBe(200);
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
