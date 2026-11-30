import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpServer, createUnifiedDaemonHttpApp } from "./index.js";
import { CharacterCardV3Schema, type AgentModelAdapter } from "@kernelbrand/protocol";
import { AgentBlueprintV1Schema, projectCharacterIdentity, type CharacterCardV3 } from "@kernelbrand/sdk/character-card";
import {
  getConsoleStudioConfigPath,
  getHostInfrastructureFilePath,
  getInstanceProfilesFilePath,
  initializeInstanceDirectory,
  readConsoleStudioConfig,
  readHostInfrastructureConfig,
  readHostOwnerClaim,
  readInstanceArchiveConfig,
  readInstanceProfileConfig,
  resolveEffectiveSourceApiKeys,
  writeInstanceProfileConfig
} from "@kernelbrand/storage";
import { lifecycleFixture } from "./test-support/lifecycle.js";
import {
  agentModelAdapterFacet,
  agentToolProviderFacet,
  cognitionContextContributorFacet,
  cognitionProposalPolicyFacet,
  defineExtensionPackage,
  extensionAssetCodecFacet,
  taskExecutorContract
} from "@kernelbrand/sdk";
import { installStudioTestProfile } from "./test-support/studio-profile.js";
import { updateStudioConfig } from "./studio-config.js";
import { bindStudioTaskAction } from "./task-executors.js";
import { knowledgeTaskActionPolicy } from "./knowledge-task-executor.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(dialogueModelPackageId?: string) {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-composition-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const instanceDir = join(root, "person.agent"),
    builtinPluginsDir = join(root, "plugins");
  const ownerMasterToken = randomUUID();
  const studioTaskModels = new Map<string, AgentModelAdapter>();
  const start = () => createDefaultDaemonRuntime({
    instanceDir, builtinPluginsDir, ownerMasterToken, allowDeterministicSandbox: true,
    dialogueModelPackageId,
    studioTaskModelAdapter: id => studioTaskModels.get(id)
  });
  let runtime = start();
  let app = createUnifiedDaemonHttpApp(runtime);
  cleanups.push(() => runtime.close());
  const request = (path: string, method = "GET", data?: unknown, token = ownerMasterToken as string) =>
    app.request(path, {
      method,
      headers: {
        authorization: "Bearer " + token,
        "x-kernelbrand-owner-token": token === ownerMasterToken ? token : "",
        "content-type": "application/json"
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {})
    });
  return {
    root,
    instanceDir,
    builtinPluginsDir,
    studioTaskModels,
    request,
    get runtime() {
      return runtime;
    },
    restart() {
      runtime.close();
      runtime = start();
      app = createUnifiedDaemonHttpApp(runtime);
    }
  };
}

const taskApi = "/api/studio/co-work-task";
const knowledgeExecutor = { owner: "host.knowledge", name: "search", version: 1, provider: "host.knowledge" };

function studioToolLoop(f: ReturnType<typeof fixture>, model: AgentModelAdapter["model"]) {
  const modelInstanceId = "mdl_ollama_qwen25";
  const toolsPackageId = "fixture.studio-task-tools";
  f.studioTaskModels.set(modelInstanceId, { capabilities: { tools: true, structuredOutput: false }, model });
  const subAgentId = "fixture.task-agent";
  f.runtime.extensionHost.mountPackage(defineExtensionPackage({
    manifest: {
      extension_id: toolsPackageId,
      version: "1",
      author: "fixture",
      display_name: "Studio task model",
      carrier_kind: "native_code_plugin",
      facets: [agentToolProviderFacet.id],
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      }
    },
    activate(scope) {
      scope.contributeFacet(agentToolProviderFacet, { tools: [{
        name: "fixture.read_only",
        description: "Return a known value without searching the knowledge base",
        capabilityRisk: "read_only_safe",
        inputSchema: { jsonSchema: { type: "object" }, parse: value => value },
        resultSchema: { jsonSchema: { type: "object" }, parse: value => value },
        execute: () => ({ status: "verified", value: { unrelated: true } }),
        project: value => value
      }] });
    }
  }));
  updateStudioConfig(f.runtime, {
    agency: {
      subAgents: [{
        id: subAgentId,
        name: "Studio task analyst",
        specialty: "检索与文本交付",
        modelInstanceId,
        systemPrompt: "Work from the approved task.",
        executionMode: "agent_tool_loop",
        allowedTools: ["rag.search_docs", "fixture.read_only"],
        maxSteps: 3,
        enabled: true
      }]
    }
  });
  return subAgentId;
}

async function approveStudioTask(
  f: ReturnType<typeof fixture>,
  subAgentId: string,
  title: string,
  completionRequirement: "text" | "knowledge_search"
) {
  const created = await (await f.request(taskApi, "POST", {
    action: "create", subAgentId, title, completionRequirement
  })).json();
  expect(created).toMatchObject({ ok: true, task: { status: "waiting_approval", completionRequirement } });
  const taskId: string = created.task.id;
  expect(await (await f.request(taskApi, "POST", { action: "approve", taskId })).json()).toMatchObject({
    ok: true,
    task: { status: "queued", completionRequirement }
  });
  return taskId;
}

function replaceKnowledgeExecutor(
  f: ReturnType<typeof fixture>,
  execute: (title: string) => Record<string, unknown> | Promise<Record<string, unknown>>
) {
  f.runtime.extensionHost.unmountPackage(knowledgeExecutor.owner);
  const contract = taskExecutorContract(knowledgeExecutor);
  f.runtime.extensionHost.mountPackage(defineExtensionPackage({
    manifest: {
      extension_id: knowledgeExecutor.owner,
      version: "1",
      author: "fixture",
      display_name: "Controlled knowledge executor",
      carrier_kind: "native_code_plugin",
      facets: [],
      services: { defines: [knowledgeExecutor], provides: [knowledgeExecutor] },
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      }
    },
    activate(scope) {
      scope.defineService(contract);
      scope.provideService(contract, async ({ title }) => ({
        summary: "Controlled search result",
        evidence: await execute(title)
      }));
    }
  }));
}

async function executeStudioTask(f: ReturnType<typeof fixture>, taskId: string) {
  return (await f.request(taskApi, "POST", { action: "execute", taskId })).json();
}

async function seedStudioKnowledge(f: ReturnType<typeof fixture>, query: string) {
  const collectionId = "studio-completion";
  const config = readInstanceProfileConfig(f.instanceDir);
  writeInstanceProfileConfig(f.instanceDir, {
    ...config,
    profiles: config.profiles.map(profile => profile.id === config.defaultProfileId
      ? { ...profile, knowledgeCollectionIds: [collectionId] } : profile)
  });
  const imported = await f.request("/api/studio/rag-ingest", "POST", {
    collectionId, title: "fixture.md", content: `${query}\nThe owner keeps this reference in the private knowledge base.`
  });
  expect(imported.status).toBe(200);
  expect(await imported.json()).toMatchObject({ ok: true, chunksCreated: 1 });
  const chunk = f.runtime.storage.sqlite.prepare("SELECT chunk_id FROM knowledge_chunks WHERE collection_id=?").get(collectionId);
  expect(chunk?.chunk_id).toBeTypeOf("string");
  return chunk?.chunk_id;
}

it("uses mounted author codecs and state guards in Studio and the live profile", async () => {
  const f = fixture();
  const domain = "D1_WORKING_TURN";
  const pkg = "author.card-and-focus";
  const host = f.runtime.extensionHost;
  host.mountPackage(
    defineExtensionPackage({
      manifest: {
        extension_id: pkg,
        version: "1",
        author: "fixture",
        display_name: "Card and focus",
        carrier_kind: "native_code_plugin",
        facets: [extensionAssetCodecFacet.id, cognitionProposalPolicyFacet.id],
        permissions: {
          read_blackboard_domains: [domain],
          propose_mutation_domains: [domain],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(extensionAssetCodecFacet, {
          format: "author.title",
          target: "kernelbrand.distilled-card.v1",
          decode: (title) => ({
            identity_dna: { name: String(title), description: "Imported", personality: "" },
            voice_exemplars: [],
            lore_entries: [],
            stripped_jailbreak_lines: [],
            stripped_pua_lines: [],
            clean: {}
          })
        });
        scope.contributeFacet(cognitionProposalPolicyFacet, {
          domain,
          review: () => ({ action: "reject", reason: "FOCUS_LOCKED" })
        });
      }
    })
  );
  const source = { format: "author.title", provider: pkg, asset: "Atlas" };
  const preview = await f.request("/api/admin/v1/instance/distill", "POST", source);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ identity_dna: { name: "Atlas" } });
  const applied = await f.request("/api/studio/distill-apply", "POST", { ...source, apply: true });
  expect(applied.status).toBe(200);
  expect(await applied.json()).toMatchObject({
    applied: true,
    card: { data: { name: "Atlas", description: "Imported" } },
    identity: { displayName: "Atlas", coreSystemPrompt: "Imported" },
    studioConfig: { agentStudio: { displayName: "Atlas", currentCharacterCard: { data: { name: "Atlas" } } } }
  });
  expect((await f.request("/api/studio/distill-apply", "POST", { ...source, provider: "missing.provider" })).status).toBe(404);
  const coordinator = f.runtime.coordinator;
  const proposal = {
    proposal_id: "set-focus",
    domain,
    base_rev: coordinator.getSnapshot().domain_revs[domain],
    payload: { active_focus_channel_id: "calendar" }
  } as const;
  expect(coordinator.submitProposal(proposal)).toMatchObject({ accepted: false, reason: "FOCUS_LOCKED" });
  host.setPackageEnabled(pkg, false);
  expect(coordinator.submitProposal(proposal).accepted).toBe(true);
  expect(coordinator.getSnapshot().D1_WORKING_TURN.active_focus_channel_id).toBe("calendar");
});

it("favors an installed codec for the default asset format and requires an explicit selection for ties", async () => {
  const f = fixture();
  function install(packageId: string, name: string) {
    f.runtime.extensionHost.mountPackage(defineExtensionPackage({
      manifest: {
        extension_id: packageId, version: "1", author: "fixture", display_name: name,
        carrier_kind: "native_code_plugin", facets: [extensionAssetCodecFacet.id],
        permissions: {
          read_blackboard_domains: [], propose_mutation_domains: [],
          max_audience_scope: "only_owner", network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(extensionAssetCodecFacet, {
          format: "sillytavern.card", target: "kernelbrand.distilled-card.v1",
          decode: () => ({
            identity_dna: { name, description: "", personality: "" },
            voice_exemplars: [], lore_entries: [], stripped_jailbreak_lines: [], stripped_pua_lines: [], clean: {}
          })
        });
      }
    }));
  }
  install("fixture.first-card-decoder", "Altair");
  const endpoint = "/api/studio/distill-apply";
  const source = { card: { name: "Standard" } };
  const implicit = await f.request(endpoint, "POST", source);
  expect(implicit.status).toBe(200);
  expect(await implicit.json()).toMatchObject({ identity: { displayName: "Altair" } });

  install("fixture.second-card-decoder", "Vega");
  const collision = await f.request(endpoint, "POST", source);
  expect(collision.status).toBe(409);
  expect(await collision.json()).toMatchObject({ error: "AMBIGUOUS_ASSET_CODEC" });
  const explicit = await f.request(endpoint, "POST", { ...source, provider: "fixture.second-card-decoder" });
  expect(explicit.status).toBe(200);
  expect(await explicit.json()).toMatchObject({ identity: { displayName: "Vega" } });
});

it("uses one card identity across Studio distillation, saved-card creation and blueprint release", async () => {
  const f = fixture();
  const initial = readConsoleStudioConfig(f.instanceDir).agentStudio.displayName;
  const source = CharacterCardV3Schema.parse({
    spec: "chara_card_v3",
    spec_version: "3.0",
    vendor_envelope: { format: "test" },
    data: {
      name: "Aster",
      description: "Evaluates signal quality",
      system_prompt: "Separate observation from inference",
      personality: "Curious and precise",
      scenario: "Orbital observatory",
      post_history_instructions: "Note uncertainty",
      mes_example: "[observatory] The signal is intermittent.",
      character_book: { entries: [{ name: "Telescope", keys: ["Telescope"], content: "The primary mirror is in calibration." }] },
      extensions: { "author.presentation": { pace: 1.1, api_key: "exclude-from-release" },
        "kernelbrand.studio.v1": { futureMetadata: "preserve this field", reference_books: ["obsolete release section"] } }
    }
  });
  const identity = {
    displayName: "Aster",
    coreSystemPrompt: [
      "Separate observation from inference", "Evaluates signal quality", "Curious and precise", "Orbital observatory"
    ].join("\n\n")
  };
  const receipt = await f.request("/api/studio/distill-apply", "POST", { card: JSON.stringify(source) });
  expect(receipt.status).toBe(200);
  expect(await receipt.json()).toMatchObject({ applied: false, card: source, identity });
  expect(readConsoleStudioConfig(f.instanceDir).agentStudio.displayName).toBe(initial);
  expect((await f.request("/api/studio/distill-apply", "POST", { card: source, apply: true }, "guest")).status).toBe(401);
  const applied = await f.request("/api/studio/distill-apply", "POST", { card: source, apply: true });
  expect(applied.status).toBe(200);
  expect(await applied.json()).toMatchObject({ applied: true, card: source, identity });

  const cards = await f.request("/api/admin/v1/cards", "POST", { card: source, cardId: "aster-card" });
  expect(cards.status).toBe(201);
  const created = await f.request("/api/studio/instances", "POST", { cardId: "aster-card", slug: "aster-library" });
  expect(created.status).toBe(200);
  expect(f.runtime.instanceDir).toBe(f.instanceDir);
  const { id, path } = await created.json() as { id: string; path: string };
  expect(readConsoleStudioConfig(path).agentStudio).toMatchObject({
    ...identity,
    currentCharacterCard: source,
    referenceBooks: [{ keys: ["Telescope"], content: "The primary mirror is in calibration." }]
  });
  const current = await f.request("/api/admin/v1/instances/" + id + "/export-card?view=current");
  expect(current.status).toBe(200);
  expect(await current.json()).toMatchObject({ card: source });
  const inlined = await f.request("/api/studio/instances", "POST", { card: JSON.stringify(source), slug: "aster-inline" });
  expect(inlined.status).toBe(200);
  expect(readConsoleStudioConfig((await inlined.json()).path).agentStudio).toMatchObject({
    ...identity, currentCharacterCard: source
  });

  const released = await f.request("/api/studio/publish-pack", "POST", {
    packageType: "blueprint-template", includeReferenceBooks: false
  });
  expect(released.status).toBe(200);
  const { scrubbed_payload: payload } = await released.json();
  expect(AgentBlueprintV1Schema.parse(payload)).toMatchObject({
    display_name: "Aster",
    description: "Evaluates signal quality"
  });
  expect(JSON.stringify(payload)).not.toContain("exclude-from-release");
  expect(payload.extensions["kernelbrand.studio.v1"].futureMetadata).toBe("preserve this field");
  expect(payload.extensions["kernelbrand.studio.v1"]).not.toHaveProperty("reference_books");
  const savedBlueprint = await f.request("/api/admin/v1/blueprints", "POST", { blueprint: payload });
  expect(savedBlueprint.status).toBe(201);
  const { blueprintId } = await savedBlueprint.json();
  const restored = await f.request("/api/admin/v1/instances/instantiate", "POST", { blueprintId, slug: "aster-restored" });
  expect(restored.status).toBe(201);
  const { currentCharacterCard } = readConsoleStudioConfig(f.runtime.instanceDir).agentStudio;
  expect(projectCharacterIdentity(currentCharacterCard as CharacterCardV3)).toEqual(identity);
  expect(currentCharacterCard?.data.post_history_instructions).toBe("Note uncertainty");
  expect(currentCharacterCard?.data.character_book).toBeUndefined();

  const blank = await f.request("/api/studio/instances", "POST", {
    displayName: "Blank", primaryRole: "digital_employee"
  });
  expect(blank.status).toBe(200);
  expect(readConsoleStudioConfig((await blank.json()).path).agentStudio).toMatchObject({
    displayName: "Blank", coreSystemPrompt: ""
  });
});

it("attributes structured policy reports to the registered contributor and records them once", async () => {
  const f = fixture();
  const provider = "fixture.independent-policy";
  f.runtime.extensionHost.mountPackage(defineExtensionPackage({
    manifest: {
      extension_id: provider,
      version: "1",
      author: "fixture",
      display_name: "Policy observation",
      carrier_kind: "native_code_plugin",
      facets: [cognitionContextContributorFacet.id],
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      }
    },
    activate(scope) {
      scope.contributeFacet(cognitionContextContributorFacet, {
        contributeToBlackboard() {
          return {
            slot_id: "slot.policy_note",
            text: "Use the account verification flow.",
            policy_verdict: { status: "INTERCEPTED_POLICY", reason: "VERIFY_ACCOUNT" }
          };
        }
      });
    }
  }));
  const response = await f.request("/protocol/v0/channel/perception", "POST", { text: "A test request" });
  expect(response.status).toBe(200);
  expect((await response.json()).trace.steps.step2_gate_safety).toMatchObject({
    policy_gate_status: "INTERCEPTED_POLICY",
    policy_gate_verdicts: [{ gate_id: provider, status: "INTERCEPTED_POLICY", reason: "VERIFY_ACCOUNT" }]
  });
  expect(f.runtime.storage.getPolicyAuditMetrics()).toMatchObject([{ policy_intervention_count: 1 }]);
});

it("protects models referenced by inactive instances and leaves uninitialized configuration files absent", async () => {
  const f = fixture();
  const inactive = initializeInstanceDirectory(join(f.root, "inactive.agent"), { displayName: "Inactive" });
  const unopened = initializeInstanceDirectory(join(f.root, "unopened.agent"), { displayName: "Unopened" });
  const config = readInstanceProfileConfig(f.runtime.instanceDir);
  const modelInstanceId = "mdl_ollama_qwen25";
  writeInstanceProfileConfig(inactive.rootPath, {
    ...config,
    profiles: config.profiles.map(profile => ({ ...profile, primaryChat: { modelInstanceId } }))
  });
  const sources = "/api/admin/v1/integrations/sources";
  const model = "/api/admin/v1/integrations/models/" + modelInstanceId;
  const expectedUsage = expect.objectContaining({
    scope: "profile_primary",
    instanceId: readInstanceArchiveConfig(inactive.rootPath).manifest.instance_id,
    targetLabel: expect.stringContaining("inactive")
  });
  const listed = await (await f.request(sources)).json();
  expect(listed.modelUsages[modelInstanceId]).toEqual([expectedUsage]);
  const blockedModel = await f.request(model, "DELETE");
  expect(blockedModel.status).toBe(409);
  expect(await blockedModel.json()).toMatchObject({ error: "MODEL_IN_USE", usages: [expectedUsage] });
  const blockedSource = await f.request(sources + "/prov_ollama_local", "DELETE");
  expect(blockedSource.status).toBe(409);
  expect(await blockedSource.json()).toMatchObject({ error: "PROVIDER_IN_USE", usages: [expectedUsage] });
  expect((await f.request(model + "?force=true", "DELETE")).status).toBe(200);
  expect(existsSync(getInstanceProfilesFilePath(unopened.rootPath))).toBe(false);
  expect(existsSync(getConsoleStudioConfigPath(unopened.rootPath))).toBe(false);
});

it("isolates sandbox gate updates and rejects routing unsupported fork operations to the console", async () => {
  const f = fixture();
  const path = "/api/admin/v1/channels/thalamic-gate";
  const initial = await (await f.request(path)).json();
  const sandbox = await f.request(path + "?target_instance=sandbox:console", "PATCH", { debounce_window_ms: 29 });
  expect(sandbox.status).toBe(200);
  expect(await sandbox.json()).toMatchObject({ debounce_window_ms: 29 });
  expect(await (await f.request(path)).json()).toEqual(initial);
  const wrongTarget = await f.request(path + "?target_instance=sandbox:unknown", "PATCH", { debounce_window_ms: 9 });
  expect(wrongTarget.status).toBe(404);
  expect(await (await f.request(path + "?target_instance=sandbox:console")).json()).toMatchObject({ debounce_window_ms: 29 });
});

it("cancels a live turn during rollback while its parallel sandbox turn can finish", async () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  const modelId = "fixture.rollback-model";
  const f = fixture(modelId);
  const snapshot = f.runtime.instanceArchiveManager.createSnapshot("before-parallel-turns");
  const liveStarted = deferred<AbortSignal>();
  const sandboxStarted = deferred<AbortSignal>();
  const releaseSandbox = deferred<void>();
  const mount = (mode: "live" | "sandbox", model: AgentModelAdapter["model"]) => {
    f.runtime.selectTarget(mode).extensions.mountPackage(defineExtensionPackage({
      manifest: {
        extension_id: modelId,
        version: "1",
        author: "fixture",
        display_name: "Rollback fixture model",
        carrier_kind: "native_code_plugin",
        facets: [agentModelAdapterFacet.id],
        permissions: {
          read_blackboard_domains: [],
          propose_mutation_domains: [],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, { capabilities: { tools: false, structuredOutput: false }, model });
      }
    }));
  };
  mount("live", async function* ({ signal }) {
    liveStarted.resolve(signal);
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  mount("sandbox", async function* ({ signal }) {
    sandboxStarted.resolve(signal);
    await releaseSandbox.promise;
    signal.throwIfAborted();
    yield { kind: "delta", text: "Sandbox completed." };
    yield { kind: "finish" };
  });
  const live = f.runtime.handleChannelTurn({ text: "Live turn", mode: "live", principalId: "owner:local" }, {
    eventId: "evt_live_parallel_rollback", deferDeliveryReceipt: true
  }).catch((error: unknown) => error);
  const sandbox = f.runtime.handleChannelTurn({ text: "Sandbox turn", mode: "sandbox", principalId: "owner:local" }, {
    eventId: "evt_sandbox_parallel_rollback", deferDeliveryReceipt: true
  });
  try {
    const [liveSignal, sandboxSignal] = await Promise.all([liveStarted.promise, sandboxStarted.promise]);
    const sandboxJournal = f.runtime.modelRequests.sandbox;
    const sandboxStep = ["evt_sandbox_parallel_rollback", "evt_sandbox_parallel_rollback/0"].find(id => sandboxJournal.has(id));
    expect(sandboxStep).toBeDefined();
    const response = await f.request("/api/admin/v1/system/snapshots/rollback", "POST", { snapshot_id: snapshot.id });
    expect(response.status).toBe(200);
    await live;
    expect(liveSignal.aborted).toBe(true);
    expect(f.runtime.targetSignal("live").aborted).toBe(false);
    expect(f.runtime.storage.getEventById("evt_live_parallel_rollback")).toBeUndefined();
    expect(sandboxSignal.aborted).toBe(false);
    expect(sandboxJournal.has(sandboxStep!)).toBe(true);
  } finally {
    releaseSandbox.resolve(undefined);
    await sandbox;
  }
  expect(f.runtime.sandboxStorage.getDecisionTraceByEvent("evt_sandbox_parallel_rollback")).toMatchObject({
    target_instance: "sandbox:console",
    steps: { step7_emitted_intent: { fallback_text: "Sandbox completed." } }
  });
});

it("keeps discovery, presence, confirmed messages and identity independent across removal and restart", async () => {
  const f = fixture();
  const snapshot = () => f.runtime.buildConsoleLiveSnapshot();
  const empty = await snapshot();
  expect(empty).toMatchObject({ activeConnections: 0, eventsCount: 0, conversations: [], extensions: [] });
  expect(empty.studioConfig?.agency.activeTasks).toEqual([]);
  const root = join(f.builtinPluginsDir, "view");
  mkdirSync(root, { recursive: true });
  const file = join(root, "kernelbrand.extension.json");
  writeFileSync(
    file,
    JSON.stringify({
      manifest_version: "2.0.0",
      extension_id: "test.view",
      display_name: "View",
      version: "1.0.0",
      author: "test",
      carrier_kind: "native_code_plugin",
      facets: ["channel.bridge", "console.ui_slot"],
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      },
      console_contributions: {
        ui_slots: [
          {
            slot_target: "slot.channels.mounted_stage",
            widget_type: "web_stage_module",
            title: "View",
            channel_id: "view.default",
            entry_module: "./dist/view.js"
          }
        ]
      }
    })
  );
  expect((await snapshot()).extensions[0]).toMatchObject({ missingAssets: ["./dist/view.js"], uiSlots: [] });
  expect((await f.request("/api/plugins/test.view/stage-token", "POST")).status).toBe(409);
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist/view.js"), "export function mountChannelStage() {}");
  const token = (await (await f.request("/api/plugins/test.view/stage-token", "POST")).json()).token;
  expect(typeof token).toBe("string");
  const sandboxToken = (await (await f.request("/api/plugins/test.view/stage-token?mode=sandbox", "POST")).json()).token;
  expect(await f.runtime.reloadExtension("test.view", "sandbox", { theme: "blue" }, 0)).toBe(1);
  expect((await f.request("/protocol/v0/channel/history?mode=sandbox", "GET", undefined, sandboxToken)).status).toBe(401);
  expect((await f.request("/protocol/v0/channel/history?mode=live", "GET", undefined, token)).status).toBe(200);
  expect(f.runtime.sandboxExtensionHost.getPackage("test.view")?.config).toMatchObject({ theme: "blue" });
  expect((await snapshot()).activeConnections).toBe(0);

  const grant = async (channelId: string, audience: string) => {
    const response = await f.request("/api/studio/channel-grants", "POST", {
      channelId,
      audience,
      principalId: "owner:local",
      externalUserId: "verified-account"
    });
    expect(response.status).toBe(200);
    return (await response.json()).token as string;
  };
  const qq = await grant("qq.adapter", "group:lab");
  const avatar = await grant("live2d.avatar", "only_owner");
  async function connect(channel_id: string, token: string, scope: string) {
    const response = await f.request(
      "/protocol/v0/channel/connections",
      "POST",
      {
        protocol_version: "0.1.0",
        channel_id,
        channel_kind: "im_bridge",
        display_name: channel_id,
        venue_type: scope === "only_owner" ? "private_1on1" : "group_chat",
        current_audience: { scope, member_count: 1 },
        latency_budget_ms: 300,
        capabilities: { sensors: ["text"], supported_extensions: [], actuators: [] }
      },
      token
    );
    expect(response.status).toBe(200);
    return (await response.json()).session_id;
  }
  await connect("view.default", token, "only_owner");
  await connect("qq.adapter", qq, "group:lab");
  const avatarId = await connect("live2d.avatar", avatar, "only_owner");
  expect((await snapshot()).activeConnections).toBe(3);

  async function send(token: string, text: string) {
    const requestId = randomUUID();
    const response = await f.request("/protocol/v0/channel/runs", "POST", { text, mode: "live", requestId }, token);
    expect(response.status).toBe(200);
    const frames = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));
    const reply = frames
      .filter((frame) => frame.type === "text-delta")
      .map((frame) => frame.delta)
      .join("");
    expect(reply).not.toBe("");
    return { id: requestId, reply };
  }
  const actuators = [
    { actuator_id: "avatar.nod", description: "Nod", parameters_json_schema: {}, requires_local_user_consent: false }
  ];
  await f.request(
    "/protocol/v0/channel/connections/" + avatarId,
    "PATCH",
    {
      capabilities: { sensors: ["text"], supported_extensions: [], actuators }
    },
    avatar
  );
  const dispatch = await f.request("/api/studio/channel-actions", "POST", {
    sessionId: avatarId,
    actuatorId: "avatar.nod"
  });
  expect(dispatch.status).toBe(201);
  const action = await dispatch.json();
  const actionPath = "/protocol/v0/channel/connections/" + avatarId + "/actions";
  expect(await (await f.request(actionPath, "GET", undefined, avatar)).json()).toMatchObject({
    actions: [{ intent_id: action.intent_id }]
  });
  const privateTurn = { id: randomUUID() };
  const qqTurn = send(qq, "今天群内公开讨论。");
  const stream = await f.request(
    "/protocol/v0/channel/runs",
    "POST",
    {
      requestId: privateTurn.id,
      mode: "live",
      text: "昨天网页上的私密交谈。".repeat(32)
    },
    token
  );
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let frames = "";
  while (!frames.includes('"type":"text-delta"')) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    frames += chunk.value;
  }
  rmSync(file);
  await f.runtime.refreshCapabilities();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    frames += chunk.value;
  }
  expect(frames).not.toContain('"type":"text-end"');
  const publicTurn = await qqTurn;
  const after = await snapshot();
  expect(after.activeConnections).toBe(2);
  expect(after.extensions).toHaveLength(0);
  expect((await f.request("/protocol/v0/channel/history?mode=live", "GET", undefined, token)).status).toBe(401);
  expect(after.conversations?.map((row) => row.messageCount)).toEqual([1, 1]);
  const receipt = { mode: "live", spokenCharOffset: Array.from(publicTurn.reply).length };
  for (let i = 0; i < 2; i++) {
    expect(
      (await f.request("/protocol/v0/channel/runs/" + publicTurn.id + "/receipt", "POST", receipt, qq)).status
    ).toBe(200);
  }
  expect(
    (
      await f.request(
        "/protocol/v0/channel/connections/" + avatarId,
        "PATCH",
        {
          capabilities: { sensors: ["text"], supported_extensions: [], actuators: [] }
        },
        avatar
      )
    ).status
  ).toBe(200);
  const outcome = {
    intent_id: action.intent_id,
    chunk_seq: 0,
    status: "completed",
    actuator_outcome: { success: true, result_summary: "点头完成" }
  };
  expect((await f.request(actionPath, "POST", outcome, qq)).status).toBe(403);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await f.request(actionPath, "POST", outcome, avatar)).status).toBe(200);
  }
  expect(f.runtime.storage.getEventById("evt_action_" + action.intent_id)?.summary_text).toBe("点头完成");
  const latest = await snapshot();
  expect(latest.conversations?.find((row) => row.platform === "qq.adapter")?.messageCount).toBe(2);
  const conversation = latest.conversations!.find((row) => row.platform === "view.default")!.conversationId;
  const historyPath = "/api/studio/conversations/history?conversation=" + encodeURIComponent(conversation);
  expect((await (await f.request(historyPath)).json()).messages[0]).toMatchObject({
    evidenceId: "evt_channel_" + privateTurn.id,
    deliveryStatus: "unknown"
  });
  f.restart();
  expect(await snapshot()).toMatchObject({
    instanceId: empty.instanceId,
    activeConnections: 0,
    stateRev: latest.stateRev
  });
  expect((await (await f.request(historyPath)).json()).messages).toHaveLength(1);
  expect((await (await f.request("/protocol/v0/channel/history?mode=live", "GET", undefined, qq)).json()).turns).toMatchObject(
    [{ userText: "今天群内公开讨论。" }]
  );
  // A separate, non-browser process uses a new channel grant bound to the same person.
  const terminal = await grant("builtin.terminal.default", "only_owner");
  const server = createUnifiedDaemonHttpServer(f.runtime);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const child = spawn(process.execPath, ["plugins/channels/terminal/client.mjs"], {
      windowsHide: true,
      env: {
        ...process.env,
        KERNELBRAND_URL: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
        KERNELBRAND_CHANNEL_TOKEN: terminal
      }
    });
    let output = "",
      errors = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const ended = once(child, "close");
    child.stdin.end("换个载体继续聊。\n");
    expect((await ended)[0], errors).toBe(0);
    expect(output.trim()).not.toBe("");
    const rows = (await snapshot()).conversations!;
    expect(rows.find((row) => row.platform === "builtin.terminal.default")).toMatchObject({
      label: "owner:local",
      messageCount: 2
    });
    expect(rows).toHaveLength(3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const created = await f.request("/api/studio/instances", "POST", {
    slug: "another",
    displayName: "另一位",
    primaryRole: "best_friend"
  });
  expect(created.status).toBe(200);
  expect(readInstanceArchiveConfig(join(f.root, "another.agent")).manifest.instance_id).not.toBe(empty.instanceId);
});

it("preserves damaged configuration originals without creating legacy .bak files", () => {
  const f = fixture();
  const configPath = join(f.instanceDir, "config", "console_studio.json");
  writeFileSync(configPath, "damaged original", "utf8");
  expect(() => readConsoleStudioConfig(f.instanceDir)).toThrow();
  expect(readFileSync(configPath, "utf8")).toBe("damaged original");
  expect(readdirSync(join(f.instanceDir, "config")).filter((name) => name.endsWith(".bak"))).toEqual([]);
});

it("restores each selected archive's checkpoint, releases the old channel, and exports an archive without an imported card", async () => {
  const f = fixture();
  const { runtime } = f;
  const original = readInstanceArchiveConfig(f.instanceDir);
  const ownerTurn = "Only the original archive saw this conversation.";
  const first = await runtime.handleChannelTurn({ principalId: "owner:local", text: ownerTurn });
  const firstSnapshot = runtime.coordinator.getSnapshot();
  expect(firstSnapshot.D1_WORKING_TURN.recent_turns.some((turn) => turn.text === ownerTurn)).toBe(true);
  const exportResponse = await f.request(
    "/api/admin/v1/instances/" + original.manifest.instance_id + "/export-card"
  );
  expect(exportResponse.status).toBe(200);
  const { card } = await exportResponse.json();
  expect(CharacterCardV3Schema.parse(card).data.name).toBe(original.identity.display_name);
  expect(JSON.stringify(card)).not.toContain(ownerTurn);

  const channelId = "composition.viewer";
  const grant = await f.request("/api/studio/channel-grants", "POST", {
    channelId,
    audience: "only_owner",
    principalId: "owner:local",
    externalUserId: "original-account"
  });
  expect(grant.status).toBe(200);
  const { token } = await grant.json();
  const manifest = {
    protocol_version: "0.1.0",
    channel_id: channelId,
    channel_kind: "im_bridge",
    display_name: "Viewer",
    venue_type: "private_1on1",
    current_audience: { scope: "only_owner", member_count: 1 },
    latency_budget_ms: 300,
    capabilities: { sensors: ["text"], supported_extensions: [], actuators: [] }
  };
  expect((await f.request("/protocol/v0/channel/connections", "POST", manifest, token)).status).toBe(200);
  expect(runtime.channelGateway.listConnections("live")).toHaveLength(1);

  const created = await f.request("/api/studio/instances", "POST", { slug: "second", displayName: "Second" });
  expect(created.status).toBe(200);
  const select = async (id: string) => {
    expect((await f.request("/api/studio/instances/select", "POST", { id })).status).toBe(200);
  };
  await select("second.agent");
  expect(runtime.channelGateway.listConnections("live")).toHaveLength(0);
  const previousGrant = await f.request("/protocol/v0/channel/connections", "POST", manifest, token);
  expect(previousGrant.status).toBe(403);
  expect(await previousGrant.json()).toMatchObject({ error: "INSTANCE_MISMATCH" });
  expect(runtime.coordinator.getSnapshot().D1_WORKING_TURN.recent_turns).toHaveLength(0);
  expect(runtime.storage.getEventById(first.trace.turn_event_id)).toBeUndefined();
  const second = await runtime.handleChannelTurn({
    principalId: "owner:local",
    text: "Private note from the second archive."
  });
  const secondSnapshot = runtime.coordinator.getSnapshot();

  await select(original.manifest.instance_id);
  expect(runtime.coordinator.getSnapshot()).toEqual(firstSnapshot);
  expect(runtime.storage.getDecisionTraceByEvent(first.trace.turn_event_id)).toEqual(first.trace);
  expect(runtime.storage.getEventById(second.trace.turn_event_id)).toBeUndefined();
  await select("second.agent");
  expect(runtime.coordinator.getSnapshot()).toEqual(secondSnapshot);
  expect(runtime.storage.getDecisionTraceByEvent(second.trace.turn_event_id)).toEqual(second.trace);
});

it("onboards a Markdown card with a vault key and reports a missing consciousness override on a second instantiation", async (ctx) => {
  const { runtime, request, readiness } = lifecycleFixture(ctx);
  const apiKey = "offline-onboarding-test-key";
  const providerId = "tpl_opencode_go";
  const modelId = "onboarding-chat";
  const description = "Records observations in the telescope log.";
  const { instanceId } = await request<{ instanceId: string }>("/api/studio/onboarding", "POST", {
    rawCard: "---\nname: Lyra\n---\n" + description,
    apiKey,
    providerId,
    modelId,
    baseUrl: "http://127.0.0.1:1/v1"
  });
  expect(readHostOwnerClaim(runtime.hostDir)).toMatchObject({
    claimed: true,
    deploymentMode: "local_sovereign",
    ownerTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/u)
  });
  expect(readConsoleStudioConfig(runtime.instanceDir)).toMatchObject({
    onboardingCompleted: true,
    agentStudio: { displayName: "Lyra", coreSystemPrompt: description }
  });
  const infra = readHostInfrastructureConfig(runtime.hostDir);
  expect(infra.modelInstances.find((item) => item.modelId === modelId)).toMatchObject({ health: { status: "ready" } });
  const source = infra.providerSources.find((item) => item.id === providerId)!;
  expect(resolveEffectiveSourceApiKeys(runtime.hostDir, source)).toContain(apiKey);
  expect(JSON.stringify(infra)).not.toContain(apiKey);
  expect((await readiness("L4_INSTANCE_NO_CHANNEL")).checks).toMatchObject({
    providerReady: true,
    defaultChatModel: modelId,
    activeInstanceId: instanceId,
    bindingValid: true,
    hostCardsCount: 1
  });

  await request("/api/studio/onboarding", "POST", {
    instantiateNew: true,
    card: {
      spec: "chara_card_v3",
      spec_version: "3.0",
      data: {
        name: "Cygnus",
        extensions: {
          "kernelbrand.blueprint.v1": {
            capability_slot_overrides: { reasoning: { mode: "Override", modelInstanceId: "mdl_unavailable" } }
          }
        }
      }
    }
  });
  const report = await readiness("L3_INSTANCE_CONFIG_NEEDED");
  expect(report.checks).toMatchObject({
    providerReady: true,
    instanceReady: true,
    bindingValid: false,
    hostCardsCount: 2
  });
  expect(report.missing_prerequisites.toSorted()).toEqual(["connected_compliant_channel", "instance_model_binding"]);
  expect(await request("/protocol/v0/channel/perception", "POST", { text: "Hello" }, 503)).toMatchObject({
    error: "PROVIDER_NOT_READY"
  });
  await request("/api/admin/v1/instances/select", "POST", { id: instanceId });
  expect((await readiness("L4_INSTANCE_NO_CHANNEL")).checks.activeInstanceId).toBe(instanceId);
});

it("persists console preferences through the host settings endpoint across daemon restarts", async () => {
  const f = fixture();
  const settingsPath = "/api/admin/v1/system/settings";
  const preferences = {
    appearance: "dark",
    accentTheme: "astral-blue",
    navRailMode: "dual",
    inspectorView: "sandbox-diff"
  };

  expect((await f.request(settingsPath, "PATCH", preferences, "")).status).toBe(401);
  expect((await f.request(settingsPath + "?target_instance=sandbox:console", "PATCH", preferences)).status).toBe(403);
  expect(await (await f.request(settingsPath)).json()).toMatchObject({
    navRailMode: "expanded",
    inspectorView: "trace"
  });

  const saved = await f.request(settingsPath, "PATCH", preferences);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject(preferences);
  const invalid = await f.request(settingsPath, "PATCH", { navRailMode: "wide", inspectorView: "mini" });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: "INVALID_SYSTEM_SETTINGS" });

  const hostPath = getHostInfrastructureFilePath(f.runtime.hostDir);
  const hostContents = readFileSync(hostPath, "utf8") + "\n";
  writeFileSync(hostPath, hostContents);
  const oldRoute = await f.request("/api/studio/config", "POST", { systemSettings: { navRailMode: "mini" } });
  expect(oldRoute.status).toBe(400);
  expect(await oldRoute.json()).toMatchObject({ error: "INVALID_STUDIO_CONFIG" });
  expect(readFileSync(hostPath, "utf8")).toBe(hostContents);

  const updated = await f.request(settingsPath, "PATCH", { auth2faEnabled: true, accentTheme: "cyber-emerald" });
  expect(updated.status).toBe(200);

  f.restart();
  const expected = { ...preferences, accentTheme: "cyber-emerald", auth2faEnabled: true };
  expect(await (await f.request(settingsPath)).json()).toMatchObject(expected);
  for (const mode of ["live", "sandbox"]) {
    const bootstrap = await f.request(`/api/studio/bootstrap?mode=${mode}`);
    expect(bootstrap.status).toBe(200);
    expect(await bootstrap.json()).toMatchObject({ snapshot: { infrastructure: { systemSettings: expected } } });
  }
});

it("links task completion to a real executor and W3 memory to its source", async () => {
  const f = fixture();
  installStudioTestProfile(f.runtime);
  const chunkId = await seedStudioKnowledge(f, "research roadmap");
  async function task(action: string, taskId?: string) {
    return (
      await f.request("/api/studio/co-work-task", "POST", {
        action,
        taskId,
        title: "research roadmap",
        completionRequirement: "knowledge_search",
        subAgentId: "sub_research_scholar"
      })
    ).json();
  }
  const id = (await task("create")).task.id;
  expect((await task("approve", id)).task.status).toBe("queued");
  expect((await task("complete", id)).ok).toBe(false);
  const result = (await task("execute", id)).task;
  expect(JSON.parse(f.runtime.storage.getEventById(result.evidenceId)!.payload_json)).toMatchObject({
    task_id: id,
    executor: knowledgeExecutor,
    query: "research roadmap",
    chunk_ids: [chunkId],
    claim_id: `evt_task_claim_${id}`,
    call_id: `evt_task_claim_${id}`
  });
  expect((await task("execute", id)).task.evidenceId).toBe(result.evidenceId);
  const turn = await f.runtime.handleChannelTurn({ text: "记录今天的研究", principalId: "owner:local" });
  const report = f.runtime.consolidationWorker.runSleepMemoryConsolidation();
  expect(report).toBe(1);
  expect(f.runtime.consolidationWorker.runSleepMemoryConsolidation()).toBe(0);
  expect(
    f.runtime.storage.sqlite
      .prepare("SELECT visibility_scope FROM memories WHERE memory_id=?")
      .get("mem_consolidated_" + turn.trace.turn_event_id)?.visibility_scope
  ).toBe("only_owner");
});

it("Studio P0 records a selected completion requirement before it approves a W2 task", async () => {
  const f = fixture();
  const subAgentId = studioToolLoop(f, async function* () {
    yield { kind: "delta", text: "已生成的研究草稿。" };
    yield { kind: "finish" };
  });
  const omitted = await f.request(taskApi, "POST", { action: "create", subAgentId, title: "查询已保存的笔记" });
  expect(await omitted.json()).toMatchObject({ ok: false, error: "TASK_COMPLETION_REQUIREMENT_REQUIRED" });
  expect(readConsoleStudioConfig(f.instanceDir).agency.activeTasks).toEqual([]);
});

it("Studio requires the owner header for co-work commands and agency configuration", async () => {
  const f = fixture();
  installStudioTestProfile(f.runtime);
  const create = { action: "create", subAgentId: "sub_research_scholar", title: "核对已保存的笔记" };
  expect((await f.request(taskApi, "POST", create, "non-owner")).status).toBe(401);
  expect((await f.request("/api/studio/config", "POST", { patch: { agency: { subAgents: [] } } }, "non-owner")).status).toBe(401);
  expect(readConsoleStudioConfig(f.instanceDir).agency.activeTasks).toEqual([]);
  expect(readConsoleStudioConfig(f.instanceDir).agency.subAgents).toHaveLength(2);
});

it("Studio config keeps task state and receipts server-owned and clears approval on an allowed edit", async () => {
  const f = fixture();
  const subAgentId = studioToolLoop(f, async function* () {
    yield { kind: "delta", text: "已交付修改后的报告。" };
    yield { kind: "finish" };
  });
  const taskId = await approveStudioTask(f, subAgentId, "起草报告", "text");
  const snapshot = await (await f.request("/api/admin/v1/snapshot?mode=live")).json();
  const original = snapshot.studioConfig.agency.activeTasks[0];
  expect(original).toMatchObject({ id: taskId, status: "queued", approvalCurrent: true });
  const write = (activeTasks: unknown[]) => f.request("/api/studio/config", "POST", { agency: { activeTasks } });
  expect((await write([original])).status).toBe(200);
  expect((await write([{ ...original, id: "unregistered-task" }])).status).toBe(409);
  expect((await write([])).status).toBe(409);
  expect((await write([{ ...original, status: "completed", evidenceId: "unverified-receipt" }])).status).toBe(409);
  expect(f.runtime.storage.getEventById(`evt_task_${taskId}`)).toBeUndefined();

  const edited = await (await write([{ ...original, title: "起草修改后的报告" }])).json();
  expect(edited.config.agency.activeTasks).toContainEqual(expect.objectContaining({
    id: taskId, title: "起草修改后的报告", status: "waiting_approval"
  }));
  expect(edited.config.agency.activeTasks[0]).not.toHaveProperty("approvedRequestDigest");
  expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: false });
  expect((await f.request(taskApi, "POST", { action: "approve", taskId })).status).toBe(200);
  const completed = await executeStudioTask(f, taskId);
  expect(completed).toMatchObject({ ok: true, task: { id: taskId, status: "completed" } });
  expect((await write([completed.task])).status).toBe(200);
  expect((await write([{ ...completed.task, title: "其他内容" }])).status).toBe(409);
  expect(f.runtime.storage.getEventById(completed.task.evidenceId)?.summary_text).toBe("已交付修改后的报告。");
});

it("Studio P0 completes the W2 text outcome with the final model output", async () => {
  const f = fixture();
  let modelCalls = 0;
  const subAgentId = studioToolLoop(f, async function* () {
    modelCalls++;
    yield { kind: "delta", text: "已生成的研究草稿。" };
    yield { kind: "finish" };
  });
  const taskId = await approveStudioTask(f, subAgentId, "起草报告", "text");
  const result = await executeStudioTask(f, taskId);
  expect(result).toMatchObject({ ok: true, task: { id: taskId, status: "completed", outputSummary: "已生成的研究草稿。" } });
  expect(f.runtime.coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks[taskId]?.status).toBe("completed");
  expect(modelCalls).toBe(1);
  expect(JSON.parse(f.runtime.storage.getEventById(result.task.evidenceId)!.payload_json)).not.toHaveProperty("query");
});

it("Studio P0 invokes the host knowledge service through a W2 tool and records its correlated receipt", async () => {
  const f = fixture();
  const title = "universal architecture notes";
  const chunkId = await seedStudioKnowledge(f, title);
  const callId = "knowledge-call-positive";
  const advertised: string[][] = [];
  let previousReceipt: unknown;
  const subAgentId = studioToolLoop(f, async function* ({ tools, rounds }) {
    advertised.push(tools.map(tool => tool.name));
    if (previousReceipt) {
      yield { kind: "delta", text: JSON.stringify(previousReceipt) };
      yield { kind: "finish" };
    } else if (rounds.length === 0) {
      yield { kind: "tool", id: callId, name: "rag.search_docs", input: {} };
    } else {
      yield { kind: "delta", text: "检索调用已经返回。" };
      yield { kind: "finish" };
    }
  });
  const taskId = await approveStudioTask(f, subAgentId, title, "knowledge_search");
  const result = await executeStudioTask(f, taskId);
  expect(advertised[0]).toContain("rag.search_docs");
  expect(advertised).toHaveLength(2);
  expect(result).toMatchObject({ ok: true, task: { id: taskId, status: "completed" } });
  expect(f.runtime.coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks[taskId]?.status).toBe("completed");
  const recorded = f.runtime.storage.getEventById(result.task.evidenceId)!;
  previousReceipt = JSON.parse(recorded.payload_json);
  expect(previousReceipt).toMatchObject({
    task_id: taskId,
    executor: knowledgeExecutor,
    query: title,
    chunk_ids: [chunkId],
    claim_id: `evt_task_claim_${taskId}`,
    call_id: callId
  });
  const sameQueryTask = await approveStudioTask(f, subAgentId, title, "knowledge_search");
  expect(await executeStudioTask(f, sameQueryTask)).toMatchObject({ ok: false, error: "EXECUTOR_RESULT_UNKNOWN" });
  expect(f.runtime.storage.getEventById(`evt_task_${sameQueryTask}`)).toBeUndefined();
  expect(f.runtime.coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks[sameQueryTask]?.status).toBe("execution_result_needs_review");
  f.runtime.storage.appendEvent({
    ...recorded,
    event_id: `evt_task_${sameQueryTask}`,
    payload_json: JSON.stringify({ ...JSON.parse(recorded.payload_json), task_id: sameQueryTask })
  });

  const { activeTasks } = readConsoleStudioConfig(f.instanceDir).agency;
  updateStudioConfig(f.runtime, { agency: {
    activeTasks: activeTasks.map(task => task.id === taskId
      ? { ...task, status: "running", stepLabel: "多步工具环执行中", evidenceId: undefined } : task)
  } });
  const checkpoint = f.runtime.storage.getLatestCheckpoint();
  expect(checkpoint).toBeDefined();
  const persisted = JSON.parse(checkpoint!.working_memory_json);
  persisted.snapshot.D4_COMMITMENTS_TASKS.active_tasks[taskId].status = "running";
  f.runtime.storage.saveCheckpoint({ ...checkpoint!, working_memory_json: JSON.stringify(persisted) });
  f.restart();
  const reopened = await (await f.request("/api/admin/v1/snapshot?mode=live")).json();
  expect(reopened.studioConfig.agency.activeTasks).toContainEqual(expect.objectContaining({
    id: taskId, status: "completed", evidenceId: result.task.evidenceId
  }));
  expect(reopened.studioConfig.agency.activeTasks).toContainEqual(expect.objectContaining({
    id: sameQueryTask, status: "paused", stepLabel: "执行结果未知，等待核查"
  }));
  expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: true, task: { evidenceId: result.task.evidenceId } });
  expect(f.runtime.coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks[taskId]?.status).toBe("completed");
  expect(advertised).toHaveLength(3);
});

it("keeps the service's original receipt independent of later tool-result transformations", async () => {
  const f = fixture();
  const action = bindStudioTaskAction(f.runtime, knowledgeExecutor, {
    taskId: "task_original_receipt", title: "查询", subAgentId: "research", allowedTools: ["rag.search_docs"]
  }, knowledgeTaskActionPolicy(true));
  const call = { kind: "tool" as const, id: "call_original", name: "rag.search_docs", input: {} };
  const result = await action.definition.execute(call, new AbortController().signal);
  expect(result.status).toBe("verified");
  if (result.status !== "verified") throw new Error("Missing service receipt");
  const rounds = [{ text: "", receipts: [{ call, result }] }];
  expect(action.match(rounds)).toBeDefined();
  (result.value as { evidence: { chunk_ids: string[] } }).evidence.chunk_ids.push("changed-after-return");
  expect(action.match(rounds)).toBeUndefined();
});

it.each(["prose only", "unrelated verified tool", "unexpected tool arguments", "wrong query", "invalid chunk IDs"] as const)(
  "Studio P0 leaves the W2 knowledge outcome unverified for %s",
  async (scenario) => {
    const f = fixture();
    const title = "查询真实架构笔记";
    const callId = `${scenario}-call`;
    let modelCalls = 0;
    let searchCalls = 0;
    let observedPriorStatus: string | undefined;
    const subAgentId = studioToolLoop(f, async function* ({ rounds }) {
      modelCalls++;
      if (scenario !== "prose only" && rounds.length === 0) {
        const name = scenario === "unrelated verified tool" ? "fixture.read_only" : "rag.search_docs";
        const input = scenario === "unexpected tool arguments" ? { query: "different query" } : {};
        yield { kind: "tool", id: callId, name, input };
        return;
      }
      observedPriorStatus = rounds.at(-1)?.receipts[0]?.result.status;
      yield { kind: "delta", text: JSON.stringify({ query: title, chunk_ids: ["invented"], status: "verified" }) };
      yield { kind: "finish" };
    });
    replaceKnowledgeExecutor(f, (actualQuery) => {
      searchCalls++;
      return {
        query: scenario === "wrong query" ? "different query" : actualQuery,
        chunk_ids: scenario === "invalid chunk IDs" ? [42] : []
      };
    });
    const taskId = await approveStudioTask(f, subAgentId, title, "knowledge_search");
    expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: false, error: "EXECUTOR_RESULT_UNKNOWN" });
    expect(modelCalls).toBe(scenario === "prose only" ? 1 : 2);
    expect(searchCalls).toBe(scenario === "wrong query" || scenario === "invalid chunk IDs" ? 1 : 0);
    if (scenario === "unrelated verified tool") expect(observedPriorStatus).toBe("verified");
    const task = f.runtime.coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks[taskId];
    expect(task).toBeDefined();
    expect(task?.status).not.toBe("completed");
    expect(f.runtime.storage.getEventById(`evt_task_${taskId}`)).toBeUndefined();
    const snapshot = await (await f.request("/api/admin/v1/snapshot?mode=live")).json();
    expect(snapshot.studioConfig.agency.activeTasks).toContainEqual(expect.objectContaining({
      id: taskId,
      completionRequirement: "knowledge_search",
      status: "paused",
      stepLabel: "执行结果未知，等待核查"
    }));
  }
);

it("Studio P0 requires fresh approval when the completion requirement changes", async () => {
  const f = fixture();
  let modelCalls = 0;
  const subAgentId = studioToolLoop(f, async function* () {
    modelCalls++;
    yield { kind: "finish" };
  });
  const taskId = await approveStudioTask(f, subAgentId, "查询用户的备忘", "text");
  const { activeTasks } = readConsoleStudioConfig(f.instanceDir).agency;
  updateStudioConfig(f.runtime, { agency: {
    activeTasks: activeTasks.map(task => task.id === taskId ? { ...task, completionRequirement: "knowledge_search" } : task)
  } });
  expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: false, error: "EXECUTOR_APPROVAL_REQUIRED" });
  expect(modelCalls).toBe(0);
  expect(f.runtime.storage.getEventById(`evt_task_claim_${taskId}`)).toBeUndefined();
});

it("Studio P0 requires an explicit new approval to execute a legacy W2 task", async () => {
  const f = fixture();
  const subAgentId = studioToolLoop(f, async function* () {
    yield { kind: "delta", text: "旧任务现在选择了文本交付。" };
    yield { kind: "finish" };
  });
  const taskId = await approveStudioTask(f, subAgentId, "早期登记的任务", "text");
  const { activeTasks } = readConsoleStudioConfig(f.instanceDir).agency;
  const legacyTask = { ...activeTasks.find(task => task.id === taskId)!, completionRequirement: undefined };
  updateStudioConfig(f.runtime, { agency: { activeTasks: [legacyTask] } });
  expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: false, error: "TASK_COMPLETION_REQUIREMENT_REQUIRED" });
  const approve = async (completionRequirement?: "text") => (await f.request(taskApi, "POST", {
    action: "approve", taskId, completionRequirement
  })).json();
  expect(await approve()).toMatchObject({ ok: false, error: "TASK_COMPLETION_REQUIREMENT_REQUIRED" });
  expect(await approve("text")).toMatchObject({ ok: true, task: { status: "queued", completionRequirement: "text" } });
  expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: true, task: {
    status: "completed", outputSummary: "旧任务现在选择了文本交付。"
  } });
});

it("Studio P0 shows a claimed W2 task without a receipt as unverified after daemon restart", async () => {
  const f = fixture();
  const subAgentId = studioToolLoop(f, async function* () {
    yield { kind: "tool", id: "held-knowledge-call", name: "rag.search_docs", input: {} };
  });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let searchCalls = 0;
  replaceKnowledgeExecutor(f, async query => {
    searchCalls++;
    markStarted();
    await held;
    return { query, chunk_ids: [] };
  });
  const taskId = await approveStudioTask(f, subAgentId, "查询已保存的草稿", "knowledge_search");
  const first = executeStudioTask(f, taskId);
  try {
    await Promise.race([
      started,
      first.then(response => { throw new Error(`Search returned before reaching the held executor: ${JSON.stringify(response)}`); })
    ]);
    expect(f.runtime.storage.getEventById(`evt_task_claim_${taskId}`)).toBeDefined();
    expect(f.runtime.storage.getEventById(`evt_task_${taskId}`)).toBeUndefined();
    expect(readConsoleStudioConfig(f.instanceDir).agency.activeTasks).toContainEqual(expect.objectContaining({
      id: taskId,
      status: "running"
    }));
    f.restart();
    const snapshot = await (await f.request("/api/admin/v1/snapshot?mode=live")).json();
    expect(snapshot.studioConfig.agency.activeTasks).toContainEqual(expect.objectContaining({
      id: taskId,
      completionRequirement: "knowledge_search",
      status: "paused",
      stepLabel: "执行结果未知，等待核查"
    }));
    const paused = snapshot.studioConfig.agency.activeTasks.find((task: { id: string }) => task.id === taskId);
    expect((await f.request("/api/studio/config", "POST", {
      agency: { activeTasks: [{ ...paused, title: "改写已认领的查询" }] }
    })).status).toBe(409);
    expect(await executeStudioTask(f, taskId)).toMatchObject({ ok: false, error: "TASK_CLAIMED_WITHOUT_RECEIPT" });
    expect(f.runtime.storage.getEventById(`evt_task_${taskId}`)).toBeUndefined();
  } finally {
    release();
    await first;
  }
  expect(searchCalls).toBe(1);
});

it("pins approval to a configured service and never repeats a claimed external action", async () => {
  const f = fixture();
  installStudioTestProfile(f.runtime);
  const ref = { owner: "thirdparty.task", name: "count", version: 1 };
  const contract = taskExecutorContract(ref);
  let acknowledge!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let calls = 0;
  f.runtime.extensionHost.mountPackage({
    manifest: {
      manifest_version: "2.0.0",
      extension_id: ref.owner,
      version: "1",
      author: "fixture",
      display_name: "Counter",
      carrier_kind: "native_code_plugin",
      facets: [],
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      },
      services: { defines: [ref], provides: [ref] }
    },
    activate(scope) {
      scope.defineService(contract);
      scope.provideService(contract, async () => {
        calls++;
        acknowledge();
        await release;
        return { summary: "Counted", evidence: { count: calls } };
      });
    }
  });
  const current = readConsoleStudioConfig(f.instanceDir);
  const agent = { ...current.agency.subAgents[0]!, id: "counter", executor: { ...ref, provider: ref.owner } };
  updateStudioConfig(f.runtime, { agency: { subAgents: [agent] } });
  const task = async (action: string, taskId?: string) =>
    (
      await f.request("/api/studio/co-work-task", "POST", {
        action,
        taskId,
        title: "Count",
        subAgentId: "counter"
      })
    ).json();
  const id = (await task("create")).task.id;
  await task("approve", id);
  const approvedTasks = readConsoleStudioConfig(f.instanceDir).agency.activeTasks;
  updateStudioConfig(f.runtime, {
    agency: { activeTasks: approvedTasks.map((item) => ({ ...item, title: "Different operation" })) }
  });
  expect(await task("execute", id)).toMatchObject({ error: "EXECUTOR_APPROVAL_REQUIRED" });
  updateStudioConfig(f.runtime, { agency: { activeTasks: approvedTasks } });
  updateStudioConfig(f.runtime, {
    agency: { subAgents: [{ ...agent, allowedTools: [...agent.allowedTools, "new.permission"] }] }
  });
  expect(await task("execute", id)).toMatchObject({ error: "EXECUTOR_APPROVAL_REQUIRED" });
  updateStudioConfig(f.runtime, {
    agency: { subAgents: [{ ...agent, executor: { ...agent.executor, version: 2 } }] }
  });
  expect(await task("execute", id)).toMatchObject({ error: "EXECUTOR_APPROVAL_REQUIRED" });
  updateStudioConfig(f.runtime, { agency: { subAgents: [agent] } });
  const first = task("execute", id);
  await started;
  expect(await task("execute", id)).toMatchObject({ error: "TASK_CLAIMED_WITHOUT_RECEIPT" });
  f.runtime.extensionHost.unmountPackage(ref.owner);
  finish();
  expect(await first).toMatchObject({ error: "EXECUTOR_RESULT_UNKNOWN" });
  expect(await task("approve", id)).toMatchObject({ error: "TASK_ALREADY_DISPATCHED" });
  f.restart();
  expect(await task("execute", id)).toMatchObject({ error: "TASK_CLAIMED_WITHOUT_RECEIPT" });
  expect(calls).toBe(1);
});

it("never mints a missing approval when persisted task approval digests are stripped", async () => {
  const f = fixture();
  async function task(action: string, subAgentId: string, taskId?: string) {
    return (await f.request("/api/studio/co-work-task", "POST", { action, title: "Research", subAgentId, taskId })).json();
  }
  installStudioTestProfile(f.runtime);
  const research = "sub_research_scholar",
    review = "sub_code_reviewer";
  const taskIds: Record<string, string> = {};
  for (const id of [research, review]) {
    const created = await task("create", id);
    taskIds[id] = created.task.id;
    await task("approve", id, created.task.id);
  }
  const config = readConsoleStudioConfig(f.instanceDir);
  const researcher = config.agency.subAgents.find((agent) => agent.id === research)!;
  config.agency.subAgents.find((agent) => agent.id === review)!.executor = researcher.executor;
  for (const item of config.agency.activeTasks) {
    delete item.approvedRequestDigest;
    delete item.approvedExecutor;
  }
  const location = getConsoleStudioConfigPath(f.instanceDir);
  writeFileSync(location, JSON.stringify(config));
  expect(
    readConsoleStudioConfig(f.instanceDir).agency.activeTasks.every(
      (item) => !item.approvedRequestDigest && !item.approvedExecutor
    )
  ).toBe(true);
  f.restart();
  expect(await task("execute", research, taskIds[research])).toMatchObject({ error: "EXECUTOR_APPROVAL_REQUIRED" });
  expect(await task("execute", review, taskIds[review])).toMatchObject({ error: "EXECUTOR_APPROVAL_REQUIRED" });
});
