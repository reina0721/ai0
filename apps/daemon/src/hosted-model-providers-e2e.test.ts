import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { DiscoveredRemoteModel, ModelInstance, ProviderCatalogSource, ProviderSource, ChannelTokenUsage, InstanceProfileAndCapabilitiesConfig } from "@kernelbrand/protocol";
import { ModelInstanceSchema, ProviderSourceSchema } from "@kernelbrand/protocol";
import { agentToolProviderFacet } from "@kernelbrand/sdk";
import {
  addSourceApiKey,
  deleteHostVaultKey,
  readHostInfrastructureConfig,
  removeSourceApiKey,
  saveHostVaultKey,
  upsertProviderSource,
  writeHostInfrastructureConfig
} from "@kernelbrand/storage";
import { expect, it, vi } from "vitest";

import { updateStudioConfig } from "./studio-config.js";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp, createUnifiedDaemonHttpServer } from "./index.js";
import { lifecycleFixture } from "./test-support/lifecycle.js";

const goModel = "glm-5.3-flash";
const commandChatModel = "deepseek/deepseek-v4-flash";
const commandMessagesModel = "command/messages-only";
const commandCollisionModel = "command.messages-only";
const commandUnselectedModel = "command/unselected";
const goCatalogPath = "/inference/go/v1/models";
const goChatPath = "/inference/go/openai/v1/chat/completions";
const commandChatPath = "/provider/v1/chat/completions";
const commandMessagesPath = "/provider/v1/messages";
const limitedKey = "test-key-with-exhausted-quota";

const providerCases = [
  { adapterType: "opencode_go", defaultBaseUrl: "https://opencode.ai/inference/go/openai/v1", catalogs: [goModel], modelId: goModel, apiPath: goChatPath },
  { adapterType: "command_code", defaultBaseUrl: "https://api.commandcode.ai/provider/v1", catalogs: [commandMessagesModel, commandCollisionModel, commandUnselectedModel, commandChatModel], modelId: commandChatModel, apiPath: commandChatPath },
  { adapterType: "openrouter", defaultBaseUrl: "https://openrouter.ai/api/v1", catalogs: ["openai/gpt-4.1-mini"], modelId: "openai/gpt-4.1-mini", apiPath: "/api/v1/chat/completions" },
  { adapterType: "moonshot", defaultBaseUrl: "https://api.moonshot.cn/v1", catalogs: ["kimi-k3.1-pro"], modelId: "kimi-k3.1-pro", apiPath: "/v1/chat/completions" },
  { adapterType: "zhipu", defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4", catalogs: [], modelId: "glm-5.3", apiPath: "/api/paas/v4/chat/completions" }
] as const;

type UpstreamRequest = {
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
};

interface ModelCatalogResponse {
  ok: boolean;
  models: DiscoveredRemoteModel[];
  httpStatus?: number;
  catalogSource?: ProviderCatalogSource;
  lastFetchedAt?: string;
}

const replyFor = (model: string) => `来自模拟上游的回复 ${model}`;

function makeReplyStream(model: string, messagesApi: boolean, reply = replyFor(model)): string {
  const content = JSON.stringify({
    surface_utterance: reply,
    theatrical_subtext: "验证对话确实来自选定的外部模型。",
    masked_placeholder: "",
    chosen_strategy: "answer",
    interaction_frame: "serious_factual",
    vocal_emotion_tag: "neutral",
    facial_expression: "neutral",
    valence_impulse: "none"
  });
  if (messagesApi) {
    const frames = [
      { type: "message_start", message: { id: "msg_test", model, role: "assistant", content: [], usage: { input_tokens: 3000, cache_read_input_tokens: 9000 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: content } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      { type: "message_stop" }
    ];
    return frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
  }
  const frame = (delta: object, finishReason: string | null) => ({
    id: "chat_test", object: "chat.completion.chunk", model, created: 1,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  });
  return [frame({ reasoning_content: "正在核对输入" }, null), frame({ content }, null),
    { ...frame({}, "stop"), usage: { prompt_tokens: 12000, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 9000 } } }]
    .map((part) => `data: ${JSON.stringify(part)}\n\n`).join("") + "data: [DONE]\n\n";
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function close(server: Server): Promise<void> {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

function requestCharacterTool(model: string, name: string, messagesApi: boolean) {
  const id = "call_character_context";
  if (messagesApi) {
    return [
      { type: "message_start", message: { id: "ctx", role: "assistant", model, content: [], usage: { input_tokens: 30, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
      { type: "message_stop" }
    ].map(frame => "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n").join("");
  }
  const choices = [{ delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "{}" } }] }, finish_reason: null },
    { delta: {}, finish_reason: "tool_calls" }];
  return choices.map(choice => "data: " + JSON.stringify({ model, id: "ctx", created: 1, object: "chat.completion.chunk",
    choices: [{ index: 0, ...choice }] }) + "\n\n").join("") + "data: [DONE]\n\n";
}

it.for(["openai_compatible", "anthropic"] as const)("sends positioned character context over streaming and structured HTTP (%s)", async (adapterType, ctx) => {
  const anthropic = adapterType === "anthropic";
  const modelId = anthropic ? "claude-sonnet-4-5" : "gpt-4.1";
  type Wire = { system?: string | { text: string }[]; messages: { role: string; content: string | { text?: string }[] | null }[] };
  const bodies: Wire[] = [];
  const mock = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(anthropic ? { content: [{ type: "text", text: "OK" }] } : { choices: [{ message: { content: "OK" } }] }));
      return;
    }
    expect(req.url).toMatch(anthropic ? /\/messages$/ : /\/chat\/completions$/);
    bodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const wireTools = body.tools as Array<{ name?: string; function?: { name: string } }> | undefined;
    const listing = wireTools?.map(tool => tool.name ?? tool.function?.name ?? "").find(name => /schedule.*list/.test(name));
    res.end(bodies.length === 1 && listing ? requestCharacterTool(modelId, listing, anthropic) : makeReplyStream(modelId, anthropic));
  });
  const upstream = await listen(mock);
  ctx.onTestFinished(() => close(mock));
  const { runtime, request } = lifecycleFixture(ctx);
  await request("/api/admin/v1/host/claim", "POST", {});
  const { models } = await request<{ models: ModelInstance[] }>("/api/admin/v1/integrations/sources", "POST", {
    id: "identity-http", label: "Identity HTTP", vendor: adapterType, adapterType,
    baseUrl: upstream + "/v1", initialModels: [modelId], initialApiKey: "identity-test-local"
  }, 201);
  await request("/api/admin/v1/integrations/models/" + models[0]!.id + "/test", "POST", {});
  const app = createUnifiedDaemonHttpApp(runtime);
  const brick = { id: "style", title: "Style", enabled: true, maxTokens: 160, educationalTip: "",
    template: "FORMAT-BRICK {{coreSystemPrompt}} END-BRICK", audienceMode: "private_only" };
  function checkWire(id: string, current: string, previous?: string) {
    const body = bodies.at(-1)!;
    const frames = [...(body.system ? [{ role: "system", content: body.system }] : []), ...body.messages].map(message => ({
      role: message.role, text: typeof message.content === "string" ? message.content : (message.content ?? []).map(part => part.text).join("\n")
    }));
    const all = frames.map(message => message.text).join("\n");
    const ordered = ["SYSTEM", "DESCRIPTION", "PERSONALITY", "SCENARIO", "LORE", "EX-QUESTION", "EX-ANSWER"].map(key => key + "-" + id);
    if (previous) ordered.push(previous);
    ordered.push(current, "TAIL-LORE-" + id, "GUIDE-" + id);
    let last = -1;
    for (const marker of ordered) {
      const index = all.indexOf(marker);
      expect(index, marker).toBeGreaterThan(last);
      last = index;
    }
    for (const marker of ["SYSTEM-", "EX-QUESTION-", "EX-ANSWER-", "TAIL-LORE-", "GUIDE-", "BOOK-FACT-"]) {
      expect(all.split(marker + id), marker).toHaveLength(2);
    }
    expect(frames.some(message => message.role === "assistant" && message.text.includes("EX-ANSWER-" + id))).toBe(true);
    expect(frames.filter(message => message.role === "system").map(row => row.text).join("")).not.toMatch(/BOOK-FACT|EX-ANSWER|GUIDE-/);
    expect(all).toContain("FORMAT-BRICK");
    expect(all).not.toMatch(/AUTHOR-ONLY|WELCOME-ONLY|DISABLED-LORE|ABSENT-LORE|OVER-BUDGET-END|@@depth/);
    expect(all.split("BUDGET-START-" + id)).toHaveLength(2);
    if (id === "B") expect(all).not.toMatch(/SYSTEM-A|EX-ANSWER-A|GUIDE-A/);
  }
  for (const id of ["A", "B"]) {
    const { cardId } = await request<{ cardId: string }>("/api/admin/v1/cards", "POST", { card: {
      name: "Author " + id, system_prompt: "SYSTEM-" + id, description: "DESCRIPTION-" + id, personality: "PERSONALITY-" + id,
      scenario: "SCENARIO-" + id, post_history_instructions: "GUIDE-" + id,
      creator_notes: "AUTHOR-ONLY", first_mes: "WELCOME-ONLY",
      mes_example: "<START>\n{{user}}: EX-QUESTION-" + id + "\n{{char}}: EX-ANSWER-" + id,
      character_book: { entries: [
        { keys: ["meteor"], content: "LORE-" + id + " BOOK-FACT-" + id, insertion_order: 1, position: "after_char" },
        { keys: ["meteor"], content: "@@depth 0\nTAIL-LORE-" + id, insertion_order: 2 },
        { keys: ["meteor"], content: "DISABLED-LORE", enabled: false },
        { keys: ["never-trigger"], content: "ABSENT-LORE" },
        { keys: ["meteor"], priority: 1, content: "BUDGET-START-" + id + "x".repeat(4000) + "OVER-BUDGET-END", position: "after_char" }
      ] }
    } }, 201);
    await request("/api/admin/v1/instances/instantiate", "POST", { cardId }, 201);
    updateStudioConfig(runtime, { agentStudio: { promptBricks: [brick] } });
    if (id === "B") {
      updateStudioConfig(runtime, { agentStudio: { responseContract: "companion.structured_v1" }, ecosystem: { plugins: [{
        id: "builtin.companion-homeostasis", name: "Output format", version: "1", carrier: "native_code_plugin",
        bus: "cognition.response_contract", description: "", enabled: true, configFields: []
      }] } });
      await runtime.refreshCapabilities(true);
    }
    const before = bodies.length;
    const current = "CURRENT-" + id + " meteor";
    const run = await app.request("/protocol/v0/channel/runs", {
      method: "POST", headers: { "x-kernelbrand-owner-token": runtime.ownerMasterToken, "content-type": "application/json" },
      body: JSON.stringify({ requestId: randomUUID(), thread: "identity-thread", channelId: "builtin.webchat", mode: "live", text: current })
    });
    expect(run.status).toBe(200);
    const frames = await run.text();
    expect(bodies.length, frames.slice(-1500)).toBe(before + (id === "A" ? 2 : 1));
    if (id === "A") {
      const final = JSON.stringify(bodies.at(-1)!.messages);
      const call = final.indexOf("call_character_context");
      const receipt = final.indexOf("call_character_context", call + 1);
      expect(call).toBeGreaterThan(-1);
      expect(receipt).toBeGreaterThan(call);
      expect(final.indexOf("GUIDE-A")).toBeGreaterThan(receipt);
    }
    checkWire(id, current);
    if (id === "A") {
      const channelId = "fixture.external-context";
      const audience = "group:context-test";
      const principalId = "member:context-test";
      const { token } = await request<{ token: string }>("/api/studio/channel-grants", "POST", {
        channelId, audience, principalId, externalUserId: "fixture-member"
      });
      await request("/protocol/v0/channel/connections", "POST", {
        protocol_version: "0.1.0", channel_id: channelId, channel_kind: "im_bridge",
        display_name: "Context test channel", venue_type: "group_chat",
        current_audience: { scope: audience, member_count: 2 }, latency_budget_ms: 300,
        capabilities: { sensors: ["text"], supported_extensions: [], actuators: [] }
      }, 200, token);
      const beforeGroup = bodies.length;
      const requestId = randomUUID();
      const groupText = "EXTERNAL-GROUP meteor";
      const groupRun = await app.request("/protocol/v0/channel/runs", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId, thread: "identity-thread", mode: "live", text: groupText })
      });
      expect(groupRun.status).toBe(200);
      const frames = await groupRun.text();
      expect(bodies.length, frames.slice(-1500)).toBe(beforeGroup + 1);
      expect(runtime.storage.getEventById("evt_channel_" + requestId)).toMatchObject({
        source_channel_id: channelId, audience_scope: audience, principal_id: principalId
      });
      const groupBody = JSON.stringify(bodies.at(-1));
      expect(groupBody).toContain(groupText);
      expect(groupBody.split("SYSTEM-A")).toHaveLength(2);
      expect(groupBody).not.toMatch(/LORE-A|BOOK-FACT-A|BUDGET-START-A|EX-QUESTION-A|EX-ANSWER-A|GUIDE-A|FORMAT-BRICK|CURRENT-A/);
    }
  }
  const structured = vi.spyOn(runtime.channelUpstream, "generateStructured");
  try {
    for (const current of ["FIRST meteor", "SECOND meteor"]) {
      await request("/protocol/v0/channel/perception", "POST", { thread: "new-bounded", channel_id: "builtin.webchat", text: current });
      checkWire("B", current, current === "SECOND meteor" ? "FIRST meteor" : undefined);
      expect(JSON.stringify(bodies.at(-1))).toContain("surface_utterance");
    }
    expect(structured).toHaveBeenCalledTimes(2);
  } finally {
    structured.mockRestore();
  }

  const { cardId } = await request<{ cardId: string }>("/api/admin/v1/cards", "POST", { card: {
    name: "Boundary card", system_prompt: "BOUNDARY-IDENTITY", description: "BOUNDARY-DESCRIPTION",
    character_book: { entries: [
      { keys: ["boundary"], content: "@@role assistant\nEARLY-REFERENCE", position: "before_char" },
      { keys: ["boundary"], content: "@@position before_desc\nINLINE-REFERENCE" },
      { keys: ["boundary"], content: "@@depth 0\n@@role assistant\nFINAL-REFERENCE" }
    ] }
  } }, 201);
  await request("/api/admin/v1/instances/instantiate", "POST", { cardId }, 201);
  for (const route of ["runs", "perception"]) {
    const current = "boundary-input-" + route;
    if (route === "runs") {
      const run = await app.request("/protocol/v0/channel/runs", {
        method: "POST", headers: { "x-kernelbrand-owner-token": runtime.ownerMasterToken, "content-type": "application/json" },
        body: JSON.stringify({ requestId: randomUUID(), thread: "boundary-runs", channelId: "builtin.webchat", mode: "live", text: current })
      });
      expect(run.status).toBe(200);
      await run.text();
    } else {
      updateStudioConfig(runtime, { agentStudio: { responseContract: "companion.structured_v1" }, ecosystem: { plugins: [{
        id: "builtin.companion-homeostasis", name: "Output format", version: "1", carrier: "native_code_plugin",
        bus: "cognition.response_contract", description: "", enabled: true, configFields: []
      }] } });
      await runtime.refreshCapabilities(true);
      await request("/protocol/v0/channel/perception", "POST", { thread: "boundary-perception", channel_id: "builtin.webchat", text: current });
    }
    const body = bodies.at(-1)!;
    const transcript = JSON.stringify(body.messages);
    const markers = ["EARLY-REFERENCE", "BOUNDARY-IDENTITY", "INLINE-REFERENCE", "BOUNDARY-DESCRIPTION", current, "FINAL-REFERENCE"];
    for (const [i, marker] of markers.entries()) {
      expect(transcript.split(marker), marker).toHaveLength(2);
      if (i) expect(transcript.indexOf(marker)).toBeGreaterThan(transcript.indexOf(markers[i - 1]!));
    }
    expect(body.messages.at(-1)?.role).toBe(anthropic ? "user" : "assistant");
    if (anthropic) {
      expect(body.messages[0]?.role).toBe("user");
      expect(JSON.stringify(body.messages.at(-1))).toContain("assistant_reference");
    }
  }
});

it("checks Vault credentials before declaring a chat model ready and uses the next available model", async (ctx) => {
  const requests: UpstreamRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    requests.push({ path: request.url ?? "", headers: request.headers, body });
    if (body.stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(makeReplyStream(String(body.model), false));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  const upstream = await listen(server);
  ctx.onTestFinished(() => close(server));
  const { instancesRoot, runtime, request, readiness, connectChannel } = lifecycleFixture(ctx);
  const primaryModel = "vault-primary-chat";
  const backupModel = "vault-backup-chat";
  const primaryKey = "test-primary-vault-key";
  const backupKey = "test-backup-vault-key";

  const addChatSource = (id: string, modelId: string, apiKey: string) =>
    request<{ source: ProviderSource; models: ModelInstance[] }>("/api/admin/v1/integrations/sources", "POST", {
      id,
      label: id,
      vendor: "OpenCode Go",
      adapterType: "opencode_go",
      baseUrl: `${upstream}/inference/go/openai/v1`,
      supportedCapabilities: ["chat"],
      initialApiKey: apiKey,
      initialModels: [modelId]
    }, 201);

  await request("/api/admin/v1/host/claim", "POST", {});
  const { source, models } = await addChatSource("readiness-primary", primaryModel, primaryKey);
  const primary = models.find((model) => model.sourceId === source.id)!;
  const keyEntry = source.apiKeys[0]!;
  expect(keyEntry).toMatchObject({ kind: "vault_secret", enabled: true });
  expect(await request(`/api/admin/v1/integrations/models/${primary.id}/test`, "POST", {})).toMatchObject({
    ok: true,
    health: { status: "ready" }
  });
  const card = await request<{ cardId: string }>("/api/admin/v1/cards", "POST", {
    card: { spec: "chara_card_v3", spec_version: "3.0", data: { name: "Vault test" } }
  }, 201);
  await request("/api/admin/v1/instances/instantiate", "POST", { cardId: card.cardId }, 201);
  const { channelId } = await connectChannel();
  const turn = (text: string, status = 200) =>
    request("/protocol/v0/channel/perception", "POST", {
      text,
      channel_id: channelId,
      venue_type: "private_1on1",
      audience_scope: "only_owner"
    }, status);

  expect((await readiness("L5_LIVE_READY")).checks.defaultChatModel).toBe(primaryModel);
  await turn("Use the first model.");
  expect(requests.at(-1)).toMatchObject({
    path: goChatPath,
    headers: { authorization: `Bearer ${primaryKey}` },
    body: { model: primaryModel, stream: true }
  });

  deleteHostVaultKey(runtime.hostDir, source.id, keyEntry.id);
  expect(readHostInfrastructureConfig(runtime.hostDir).providerSources.find((entry) => entry.id === source.id)?.apiKeys)
    .toContainEqual(keyEntry);
  const countBeforeMissingKey = requests.length;
  expect((await readiness("L1_CLAIMED_NO_PROVIDER")).checks).toMatchObject({ providerReady: false, bindingValid: false });
  expect(await turn("The only key is missing.", 503)).toMatchObject({ error: "PROVIDER_NOT_READY" });
  expect(requests).toHaveLength(countBeforeMissingKey);

  saveHostVaultKey(runtime.hostDir, source.id, primaryKey, keyEntry.id);
  expect((await readiness("L5_LIVE_READY")).checks.defaultChatModel).toBe(primaryModel);
  await turn("The first key was restored.");
  expect(requests.at(-1)?.body.model).toBe(primaryModel);

  await addChatSource("readiness-backup", backupModel, backupKey);
  expect((await readiness("L5_LIVE_READY")).checks.defaultChatModel).toBe(primaryModel);
  deleteHostVaultKey(runtime.hostDir, source.id, keyEntry.id);
  expect((await readiness("L5_LIVE_READY")).checks).toMatchObject({
    providerReady: true,
    bindingValid: true,
    defaultChatModel: backupModel
  });
  await turn("Use the remaining model automatically.");
  expect(requests.at(-1)).toMatchObject({
    path: goChatPath,
    headers: { authorization: `Bearer ${backupKey}` },
    body: { model: backupModel, stream: true }
  });

  const countBeforeCli = requests.length;
  const cliWorkspace = mkdtempSync(join(tmpdir(), "provider-cli-workspace-"));
  ctx.onTestFinished(() => rmSync(cliWorkspace, { recursive: true, force: true }));
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--conditions=development", "--import", tsxLoader,
    fileURLToPath(new URL("./agent-cli.ts", import.meta.url)),
    "--prompt", "Use the remaining model from the CLI."
  ], {
    cwd: cliWorkspace,
    env: { ...process.env, KERNELBRAND_DATA_DIR: dirname(instancesRoot), KERNELBRAND_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" }
  });
  expect(stdout).toContain(replyFor(backupModel));
  expect(requests.length).toBeGreaterThan(countBeforeCli);
  expect(requests.at(-1)).toMatchObject({
    headers: { authorization: `Bearer ${backupKey}` },
    body: { model: backupModel, stream: true }
  });

  await request("/api/studio/onboarding", "POST", {
    instantiateNew: true,
    card: {
      spec: "chara_card_v3",
      spec_version: "3.0",
      data: {
        name: "Explicit Vault binding",
        extensions: {
          "kernelbrand.blueprint.v1": {
            capability_slot_overrides: { reasoning: { mode: "Override", modelInstanceId: primary.id } }
          }
        }
      }
    }
  });
  const countBeforeOverride = requests.length;
  expect((await readiness("L3_INSTANCE_CONFIG_NEEDED")).checks).toMatchObject({
    providerReady: true,
    bindingValid: false,
    defaultChatModel: backupModel
  });
  expect(await turn("Keep the explicit model binding.", 503)).toMatchObject({ error: "PROVIDER_NOT_READY" });
  expect(requests).toHaveLength(countBeforeOverride);
});

it("resumes an approval using the saved model instance and its current Vault credentials", async () => {
  const requests: Array<{ model: string; authorization?: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      model: string;
      messages: Array<{ role: string }>;
    };
    requests.push({ model: payload.model, authorization: req.headers.authorization });
    const finished = payload.messages.some(message => message.role === "tool");
    const delta = finished ? { content: "Approval settled." } : {
      tool_calls: [{
        index: 0, id: "call_persisted_review", type: "function",
        function: { name: "review_draft", arguments: "{}" }
      }]
    };
    const frame = (change: object, reason: string | null) => ({
      id: "approval-response", object: "chat.completion.chunk", model: payload.model, created: 1,
      choices: [{ index: 0, delta: change, finish_reason: reason }]
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([frame(delta, null), frame({}, finished ? "stop" : "tool_calls")]
      .map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  const url = await listen(server);
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-pinned-approval-"));
  const ownerMasterToken = "test-approval-owner";
  const sourceId = "approval-source";
  const oldKey = "test-approval-key-before-restart";
  const newKey = "test-approval-key-after-restart";
  const modelInstanceId = "approval-original-instance";
  let executions = 0;
  const start = () => {
    const runtime = createDefaultDaemonRuntime({
      instanceDir: join(root, "review.agent"), builtinPluginsDir: join(root, "plugins"), ownerMasterToken
    });
    runtime.extensionHost.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "fixture.approval-tool",
        display_name: "Approval test tool",
        version: "1",
        author: "fixture",
        carrier_kind: "native_code_plugin",
        facets: [agentToolProviderFacet.id],
        permissions: {
          read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(agentToolProviderFacet, {
          tools: [{
            name: "review_draft",
            description: "Review a pending draft after approval",
            capabilityRisk: "read_only_safe",
            requiresApproval: true,
            inputSchema: { jsonSchema: { type: "object", properties: {} }, parse: value => value },
            resultSchema: { jsonSchema: { type: "string" }, parse: value => value },
            execute() {
              executions++;
              return { status: "verified", value: "reviewed" };
            },
            project: value => value
          }]
        });
      }
    });
    return runtime;
  };
  let runtime = start();
  try {
    upsertProviderSource(runtime.hostDir, ProviderSourceSchema.parse({
      id: sourceId, label: "Approval test source", vendor: "Fixture", adapterType: "openai_compatible",
      baseUrl: url + "/v1", supportedCapabilities: ["chat"]
    }));
    const old = addSourceApiKey(runtime.hostDir, sourceId, oldKey).keyEntry;
    const original = ModelInstanceSchema.parse({
      id: modelInstanceId, sourceId, displayName: "Original approval model", modelId: "original-approval-model",
      capabilityKind: "chat", capabilities: { tools: true }, health: { status: "ready" }
    });
    const fallback = { ...original, id: "approval-other-instance", modelId: "different-default-model" };
    const configured = readHostInfrastructureConfig(runtime.hostDir);
    writeHostInfrastructureConfig(runtime.hostDir, { ...configured, modelInstances: [original, fallback] });
    const suspended = await runtime.runAgent({
      inputs: [{ role: "user", content: "Review this draft." }],
      signal: new AbortController().signal,
      bindings: { allowsTool: (_provider, name) => name === "review_draft" }
    });
    expect(suspended.stopReason).toBe("suspended_for_approval");
    const id = suspended.suspendedCheckpoint!.checkpointId;
    const journal = runtime.storage.getSuspendedTurnCheckpointJson(id)!;
    expect(JSON.parse(journal).recoveryContext.scoped).toMatchObject({ modelInstanceId });
    expect(journal).not.toContain(oldKey);
    runtime.close();

    runtime = start();
    removeSourceApiKey(runtime.hostDir, sourceId, old.id);
    addSourceApiKey(runtime.hostDir, sourceId, newKey);
    const rotated = readHostInfrastructureConfig(runtime.hostDir);
    const app = createUnifiedDaemonHttpApp(runtime);
    const resume = () => app.request(`/api/admin/v1/runtime/approvals/${id}`, {
      method: "POST", headers: { "x-kernelbrand-owner-token": ownerMasterToken, "content-type": "application/json" },
      body: JSON.stringify({ action: "approve" })
    });
    writeHostInfrastructureConfig(runtime.hostDir, { ...rotated, modelInstances: [fallback, { ...original, enabled: false }] });
    const list = () => app.request("/api/admin/v1/runtime/approvals", {
      headers: { "x-kernelbrand-owner-token": ownerMasterToken }
    });
    const pending = await list();
    expect(pending.status).toBe(200);
    const summary = await pending.json();
    expect(summary).toEqual({ total: 1, approvals: [{
      checkpointId: id,
      sessionId: JSON.parse(journal).recoveryContext.sessionId,
      toolName: "review_draft",
      createdAtMs: expect.any(Number)
    }] });
    expect(JSON.stringify(summary)).not.toContain("Review this draft.");
    const blocked = await resume();
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    expect(runtime.storage.getSuspendedTurnCheckpointJson(id)).toBe(journal);
    expect(executions).toBe(0);
    expect(requests).toEqual([{ model: original.modelId, authorization: "Bearer " + oldKey }]);

    writeHostInfrastructureConfig(runtime.hostDir, { ...rotated, modelInstances: [fallback, original] });
    const resumed = await resume();
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({
      action: { stopReason: "finished", rounds: [{ receipts: [{ result: { status: "verified" } }] }, {}] },
      delivery: { text: "Approval settled." }
    });
    expect(requests.at(-1)).toEqual({ model: original.modelId, authorization: "Bearer " + newKey });
    expect(requests).toHaveLength(2);
    expect(executions).toBe(1);
    expect(runtime.storage.getSuspendedTurnCheckpointJson(id)).toBeUndefined();
    expect(await (await list()).json()).toEqual({ approvals: [], total: 0 });
  } finally {
    runtime.close();
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

it("uses the host template adapter for unavailable local catalogs without replacing an upstream cache", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "kernelbrand-local-model-catalog-"));
  const ownerMasterToken = "local-model-catalog-token";
  const runtime = createDefaultDaemonRuntime({
    instanceDir: join(tempRoot, "test.agent"),
    builtinPluginsDir: join(tempRoot, "plugins"),
    ownerMasterToken
  });
  const app = createUnifiedDaemonHttpApp(runtime);
  const sourceId = "prov_fish_tts";
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 405 }))
    .mockRejectedValueOnce(new TypeError("unreachable"))
    .mockResolvedValueOnce(Response.json({ data: [{ id: "tts-upstream" }] }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  const catalog = async () => {
    const response = await app.request(`/api/admin/v1/integrations/sources/${sourceId}/fetch-models`, {
      method: "POST", headers: { "x-kernelbrand-owner-token": ownerMasterToken }
    });
    expect(response.status).toBe(200);
    return await response.json() as ModelCatalogResponse;
  };
  try {
    const fallback = { ok: true, catalogSource: "built_in", models: [{ modelId: "ai0-tts-warm-v2" }] };
    expect(await catalog()).toMatchObject({ ...fallback, httpStatus: 404 });
    expect(await catalog()).toMatchObject({ ok: false, httpStatus: 401, models: [] });
    expect(await catalog()).toMatchObject({ ...fallback, httpStatus: 405 });
    expect(await catalog()).toMatchObject(fallback);
    expect(await catalog()).toMatchObject({ ok: true, catalogSource: "upstream", models: [{ modelId: "tts-upstream" }] });
    expect(await catalog()).toMatchObject({ ok: false, httpStatus: 404, models: [] });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(readHostInfrastructureConfig(runtime.hostDir).providerSources.find((source) => source.id === sourceId))
      .toMatchObject({ catalogSource: "upstream", discoveredModels: [{ modelId: "tts-upstream" }] });
  } finally {
    vi.unstubAllGlobals();
    runtime.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

it("discovers, imports, probes and uses hosted models through real admin and WebChat requests", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "kernelbrand-hosted-models-"));
  const ownerToken = "hosted-model-e2e-owner-token";
  const requests: UpstreamRequest[] = [];
  let goCatalogStatus = 200;
  const catalogs: Record<string, readonly object[]> = {
    [goCatalogPath]: [
      { id: goModel, type: "chat", capabilities: { temperature: true } },
      { id: "decision-model", type: "decision" },
      { id: "text-embedding-3-small", type: "embedding" }
    ],
    "/provider/v1/models": [
      { id: commandChatModel, supported_endpoints: ["/chat/completions", "/responses"] },
      { id: commandMessagesModel, supported_endpoints: ["/messages"] },
      { id: commandCollisionModel, supported_endpoints: ["/chat/completions"] },
      { id: commandUnselectedModel, supported_endpoints: ["/chat/completions"] },
      { id: "typesafe/jev", supported_endpoints: ["/systemone"] },
      { id: "responses-only", supported_endpoints: ["/responses"] }
    ],
    "/api/v1/models": [
      { id: "openai/gpt-4.1-mini", endpoints: ["/api/v1/chat/completions"], architecture: { output_modalities: ["text"] } },
      { id: "image-only", endpoints: ["/api/v1/chat/completions"], architecture: { output_modalities: ["image"] } }
    ],
    "/v1/models": [{ id: "kimi-k3.1-pro", supports_image_in: true, supports_reasoning: true }]
  };
  const mockUpstream = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET") {
      requests.push({ path, headers: request.headers, body: {} });
      const models = catalogs[path];
      const status = path === goCatalogPath ? goCatalogStatus : models ? 200 : 404;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(status === 200 ? { data: models } : { error: { message: "Catalog unavailable" } }));
      return;
    }
    let rawBody = "";
    for await (const chunk of request) rawBody += chunk;
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    requests.push({ path, headers: request.headers, body });
    const model = String(body.model);
    const usesMessages = path === commandMessagesPath;
    if (request.headers.authorization === `Bearer ${limitedKey}`) {
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Rate limited" } }));
    } else if (body.stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(makeReplyStream(model, usesMessages));
    } else {
      const content = model === "empty-reply" ? "" : "OK";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(usesMessages ? { content: [{ type: "text", text: content }] } : { choices: [{ message: { content } }] }));
    }
  });
  const runtime = createDefaultDaemonRuntime({ instanceDir: join(tempRoot, "test.agent"), ownerMasterToken: ownerToken });
  updateStudioConfig(runtime, { agentStudio: { responseContract: "companion.structured_v1" }, ecosystem: { plugins: [{
    id: "builtin.companion-homeostasis", name: "Structured dialogue", carrier: "native_code_plugin", bus: "cognition.response_contract",
    version: "1", description: "", enabled: true, configFields: [] }] } });
  await runtime.refreshCapabilities(true);
  const server = createUnifiedDaemonHttpServer(runtime);

  try {
    const upstream = await listen(mockUpstream);
    const daemon = await listen(server);
    const headers = { "x-kernelbrand-owner-token": ownerToken, "content-type": "application/json" };

    async function admin<T>(path: string, method: "GET" | "POST" | "PUT" | "PATCH" = "GET", body?: object, status = 200): Promise<T> {
      const response = await fetch(`${daemon}/api/admin/v1/${path}`, { headers, method, body: body && JSON.stringify(body) });
      const data = await response.json();
      expect(response.status, `${method} ${path}: ${JSON.stringify(data)}`).toBe(status);
      return data as T;
    }

    async function runWebChat(thread: string, modelId: string): Promise<void> {
      const response = await fetch(`${daemon}/protocol/v0/channel/runs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: randomUUID(), mode: "live", channelId: "builtin.webchat", thread, text: "请帮我检查这个函数的返回值。" })
      });
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(raw).toContain("data: [DONE]");
      const frames = raw.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)) as {
        type: string;
        delta?: string;
        data?: { provider?: { model: string }; process?: import("@kernelbrand/protocol").ChannelRunProcess };
      });
      expect(frames.filter((frame) => frame.type === "text-delta").map((frame) => frame.delta).join("")).toBe(replyFor(modelId));
      expect(frames.some((frame) => frame.data?.provider?.model === modelId)).toBe(true);
      const process = frames.filter(frame => frame.type === "data-turn").at(-1)?.data?.process;
      expect(process).toMatchObject({ provider: { model: modelId },
        usage: { inputTokens: 12000, outputTokens: 9, cachedInputTokens: 9000 } });
      if (modelId !== commandMessagesModel) {
        expect(process?.reasoning).toBe("正在核对输入");
        expect(frames.findIndex(frame => frame.type === "data-turn-reasoning")).toBeLessThan(
          frames.findIndex(frame => frame.type === "text-delta"));
      }
    }

    async function addModel(sourceId: string, modelId: string): Promise<ModelInstance> {
      return (await admin<{ model: ModelInstance }>("integrations/models", "POST", { sourceId, modelId }, 201)).model;
    }

    async function importModels(sourceId: string, modelIds: string[]): Promise<ModelInstance[]> {
      return (await admin<{ models: ModelInstance[] }>(`integrations/sources/${sourceId}/import-models`, "POST", { modelIds })).models;
    }

    async function listModels(sourceId: string): Promise<ModelInstance[]> {
      const { models } = await admin<{ models: ModelInstance[] }>("integrations/models");
      return models.filter((model) => model.sourceId === sourceId);
    }

    async function probeAndUse(model: ModelInstance, apiPath: string, thread: string, apiKey: string): Promise<void> {
      const { sourceId, modelId, id: modelInstanceId } = model;
      const probe = await admin(`integrations/models/${modelInstanceId}/test`, "POST", {});
      expect(probe).toMatchObject({ ok: true, health: { status: "ready" }, lastResponseSnippet: "OK" });
      expect(requests.at(-1)).toMatchObject({ path: apiPath, headers: { authorization: `Bearer ${apiKey}` }, body: { model: modelId } });

      const config = await admin<InstanceProfileAndCapabilitiesConfig>("config/profiles");
      await admin("config/profiles", "PUT", {
        defaultProfileId: config.defaultProfileId,
        profiles: config.profiles.map((profile) => profile.id === config.defaultProfileId ? {
          ...profile,
          primaryChat: { modelInstanceId }
        } : profile)
      });
      await runWebChat(thread, modelId);
      expect(requests.at(-1)).toMatchObject({ path: apiPath, headers: { authorization: `Bearer ${apiKey}` }, body: { model: modelId, stream: true } });
    }

    const listing = await admin<{ templates: unknown[] }>("integrations/sources");
    for (const provider of providerCases) {
      const { adapterType, defaultBaseUrl, catalogs: expectedModels, modelId, apiPath } = provider;
      expect(listing.templates).toContainEqual(expect.objectContaining({ id: `tpl_${adapterType}`, adapterType, defaultBaseUrl, defaultModels: expect.arrayContaining([modelId]) }));
      const id = `src_test_${adapterType}`;
      const apiKey = `test-${adapterType}-bearer-key`;
      const baseUrl = `${upstream}${new URL(defaultBaseUrl).pathname}`;
      const created = await admin<{ models: ModelInstance[] }>("integrations/sources", "POST", {
        id, label: adapterType, vendor: adapterType, adapterType, baseUrl,
        keyRotationStrategy: "failover", initialApiKey: adapterType === "opencode_go" ? limitedKey : apiKey
      }, 201);
      expect(created.models.some((model) => model.sourceId === id)).toBe(false);
      if (adapterType === "opencode_go") await admin(`integrations/sources/${id}/keys`, "POST", { apiKey }, 201);

      const discovered = await admin<ModelCatalogResponse>(`integrations/sources/${id}/fetch-models`, "POST", {});
      expect(discovered.ok).toBe(adapterType !== "zhipu");
      expect(discovered.models.map((model) => model.modelId)).toEqual([...expectedModels].sort((a, b) => a.localeCompare(b)));
      if (adapterType === "zhipu") {
        expect(discovered.httpStatus).toBe(404);
        expect(discovered.catalogSource).toBeUndefined();
        await probeAndUse(await addModel(id, modelId), apiPath, "zhipu-legacy-manual-thread", apiKey);
        continue;
      }
      expect(discovered.catalogSource).toBe("upstream");
      expect(discovered.lastFetchedAt).toEqual(expect.any(String));
      expect(await listModels(id)).toEqual([]);

      if (adapterType === "command_code") {
        const rejected = await admin(`integrations/sources/${id}/import-models`, "POST", {
          modelIds: [commandUnselectedModel, "absent/model"]
        }, 400);
        expect(rejected).toMatchObject({ error: "MODEL_NOT_IN_CATALOG" });
        expect(await listModels(id)).toEqual([]);
      }

      const selected = adapterType === "command_code"
        ? [modelId, commandMessagesModel, commandCollisionModel]
        : [modelId];
      const imported = await importModels(id, selected);
      expect(imported.map((model) => model.modelId).sort()).toEqual([...selected].sort());
      expect((await listModels(id)).map((model) => model.modelId).sort()).toEqual([...selected].sort());
      expect(new Set(imported.map((model) => model.id)).size).toBe(selected.length);
      const mainModel = imported.find((model) => model.modelId === modelId)!;
      if (adapterType === "moonshot") expect(mainModel.capabilities).toMatchObject({ vision: true, reasoning: true });
      await probeAndUse(mainModel, apiPath, `${adapterType}-thread-one`, apiKey);

      if (adapterType === "command_code") {
        expect(discovered.models).toContainEqual(expect.objectContaining({ modelId: commandMessagesModel, chatProtocol: "anthropic_messages" }));
        const messagesModel = imported.find((model) => model.modelId === commandMessagesModel)!;
        await probeAndUse(messagesModel, commandMessagesPath, "command-messages-thread", apiKey);
        expect(requests.at(-1)?.headers["anthropic-version"]).toBeDefined();
        expect(requests.at(-1)?.headers["x-api-key"]).toBeUndefined();

        const { model: edited } = await admin<{ model: ModelInstance }>(`integrations/models/${mainModel.id}`, "PATCH", {
          displayName: "我的 Command Code 模型", defaultTemperature: 0.25, enabled: false
        });
        expect(edited).toMatchObject({
          displayName: "我的 Command Code 模型", defaultTemperature: 0.25, enabled: false, health: { status: "ready" }
        });
        expect(await importModels(id, [mainModel.modelId])).toEqual([edited]);
        expect(await listModels(id)).toContainEqual(edited);
      }
      if (adapterType === "opencode_go") {
        await runWebChat("opencode_go-thread-one", modelId);
        await runWebChat("opencode_go-thread-two", modelId);
        const inference = requests.filter((request) => request.path === goChatPath);
        const goSessions = inference.map((request) => request.headers["x-opencode-session"]);
        expect(inference.map((request) => request.headers.authorization)).toEqual(
          Array.from({ length: 4 }, () => [`Bearer ${limitedKey}`, `Bearer ${apiKey}`]).flat()
        );
        expect(inference.every(({ headers }) => /\bkernelbrand\b/iu.test(headers["user-agent"] ?? ""))).toBe(true);
        expect(goSessions.every((session) => typeof session === "string" && session.length > 0)).toBe(true);
        expect(goSessions).toEqual([goSessions[0], goSessions[0], goSessions[2], goSessions[2], goSessions[2], goSessions[2], goSessions[6], goSessions[6]]);
        expect(new Set(goSessions).size).toBe(3);

        goCatalogStatus = 503;
        expect(await admin(`integrations/sources/${id}/fetch-models`, "POST", {})).toMatchObject({ ok: false, httpStatus: 503 });
        const state = await admin<{ sources: ProviderSource[] }>("integrations/sources");
        expect(state.sources.find((source) => source.id === id)).toMatchObject({
          discoveredModels: discovered.models,
          catalogSource: "upstream",
          lastFetchedAt: discovered.lastFetchedAt
        });

        const { source: editedSource } = await admin<{ source: ProviderSource }>(`integrations/sources/${id}`, "PATCH", {
          baseUrl: `${upstream}/new/inference/go/openai/v1`
        });
        expect(editedSource.discoveredModels).toEqual([]);
        expect(editedSource).not.toHaveProperty("catalogSource");
        expect(editedSource.lastFetchedAt).toBeUndefined();
        expect(await listModels(id)).toMatchObject([{ id: mainModel.id, modelId, health: { status: "ready" } }]);
        expect(await admin(`integrations/sources/${id}/import-models`, "POST", { modelIds: [modelId] }, 400))
          .toMatchObject({ error: "MODEL_NOT_IN_CATALOG" });
      }
    }

    const model = await addModel("src_test_openrouter", "empty-reply");
    expect(await admin(`integrations/models/${model.id}/test`, "POST", {})).toMatchObject({ ok: false, health: { status: "error" } });

    await admin("integrations/providers", "GET", undefined, 404);

    const initialSourceId = "source-initial-models";
    const initialModelId = "example/custom-model";
    await admin("integrations/sources", "POST", {
      id: initialSourceId, label: "通用接入", vendor: "OpenAI Compatible", adapterType: "openai_compatible",
      baseUrl: `${upstream}/v1`, initialModels: [initialModelId]
    }, 201);
    expect(await listModels(initialSourceId)).toMatchObject([{ modelId: initialModelId, capabilityKind: "chat" }]);

    const guardSourceId = "test-built-in-guard";
    const guardModelId = "safety-l0-guard-v1";
    const injectedCatalog = {
      discoveredModels: [{ modelId: "injected-model", inferredCapability: "guard_lora" }],
      catalogSource: "upstream",
      lastFetchedAt: "2026-11-01T00:00:00.000Z"
    };
    const { source: guardSource } = await admin<{ source: ProviderSource }>("integrations/sources", "POST", {
      id: guardSourceId,
      label: "本地守卫",
      vendor: "kernelbrand",
      adapterType: "builtin_local",
      supportedCapabilities: ["guard_lora"],
      baseUrl: "local://safety-l0-guard",
      ...injectedCatalog
    }, 201);
    expect(guardSource.discoveredModels).toEqual([]);
    expect(guardSource.catalogSource).toBeUndefined();
    expect(guardSource.lastFetchedAt).toBeUndefined();

    const upstreamRequestCount = requests.length;
    const guardCatalog = await admin<ModelCatalogResponse>(`integrations/sources/${guardSourceId}/fetch-models`, "POST", {});
    expect(guardCatalog).toMatchObject({
      ok: true, catalogSource: "built_in", models: [{ modelId: guardModelId, inferredCapability: "guard_lora" }]
    });
    expect(requests).toHaveLength(upstreamRequestCount);
    const { source: editedGuardSource } = await admin<{ source: ProviderSource }>(`integrations/sources/${guardSourceId}`, "PATCH", {
      label: "本地守卫测试",
      ...injectedCatalog
    });
    expect(editedGuardSource).toMatchObject({
      label: "本地守卫测试", discoveredModels: guardCatalog.models, catalogSource: "built_in", lastFetchedAt: guardCatalog.lastFetchedAt
    });
    const importedGuardModels = await importModels(guardSourceId, [guardModelId, guardModelId]);
    expect(importedGuardModels).toMatchObject([
      { modelId: guardModelId, capabilityKind: "guard_lora" }
    ]);
    const guardProbe = await admin(`integrations/models/${importedGuardModels[0]!.id}/test`, "POST", {});
    expect(guardProbe).toMatchObject({ ok: true, health: { status: "ready" } });
    expect(requests).toHaveLength(upstreamRequestCount);
  } finally {
    await close(server);
    await close(mockUpstream);
    runtime.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}, 15_000);

it("applies a model context override to real conversation prompts and rejects input that cannot fit", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "kernelbrand-model-context-"));
  const ownerToken = "model-context-e2e-owner-token";
  const modelId = "fixture/context-model";
  const contextOnlyModelId = "fixture/known-context-only";
  const modelWithoutLimitsId = "fixture/unknown-limits";
  const sourceId = "context-model-source";
  const chatThread = "context-history";
  const outputLimit = 8192;
  const upstreamOutputLimit = 6144;
  const upstreamWindow = 128_000;
  const expandedWindow = 32_768;
  let advertisedWindow = upstreamWindow;
  let advertisedOutputLimit = upstreamOutputLimit;
  type ModelRequest = {
    messages: { role: string; content: string }[];
    reasoning?: { effort: string };
    stream?: boolean;
    max_tokens?: number;
  };
  const modelRequests: ModelRequest[] = [];
  const mockUpstream = createServer(async (request, response) => {
    if (request.url?.startsWith("/api/v1/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{
        id: modelId,
        context_length: advertisedWindow,
        top_provider: { max_completion_tokens: advertisedOutputLimit },
        endpoints: ["/api/v1/chat/completions"],
        reasoning: { supported_efforts: ["low", "medium"] },
        architecture: { output_modalities: ["text"] }
      }, { id: contextOnlyModelId, context_length: 49_152 }, { id: modelWithoutLimitsId }] }));
      return;
    }
    if (request.url !== "/api/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as ModelRequest;
    modelRequests.push(body);
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }
    const prompt = body.messages.findLast(message => message.role === "user")?.content ?? "";
    const undelivered = prompt.startsWith("{") && JSON.parse(prompt).userText === "request-undelivered-marker";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(makeReplyStream(modelId, false, undelivered ? "assistant-undelivered-marker" : "正常送达的模型回复。"));
  });
  const runtime = createDefaultDaemonRuntime({ instanceDir: join(tempRoot, "test.agent"), ownerMasterToken: ownerToken });
  updateStudioConfig(runtime, { agentStudio: { responseContract: "companion.structured_v1" }, ecosystem: { plugins: [{
    id: "builtin.companion-homeostasis", name: "Structured dialogue", carrier: "native_code_plugin", bus: "cognition.response_contract",
    version: "1", description: "", enabled: true, configFields: [] }] } });
  await runtime.refreshCapabilities(true);
  const server = createUnifiedDaemonHttpServer(runtime);

  try {
    const upstream = await listen(mockUpstream);
    const daemon = await listen(server);
    const headers = { "x-kernelbrand-owner-token": ownerToken, "content-type": "application/json" };
    const request = (path: string, method: string, body?: object) => fetch(daemon + path, {
      headers, method, body: body === undefined ? undefined : JSON.stringify(body)
    });

    async function json<T>(path: string, method: string, body?: object, status = 200): Promise<T> {
      const result = await request(path, method, body);
      const data = await result.json();
      expect(result.status, `${method} ${path}: ${JSON.stringify(data).slice(0, 300)}`).toBe(status);
      return data as T;
    }

    async function turn(text: string, options: Record<string, unknown> = {}, deliver = true) {
      const result = await json<{
        event_id: string;
        expression: { intent_id: string; fallback_text: string };
        compiledBlackboard: { max_total_tokens: number };
        usage?: ChannelTokenUsage;
      }>("/protocol/v0/channel/perception", "POST", { channel_id: "builtin.webchat", thread: chatThread, text, ...options });
      if (deliver) {
        await json("/protocol/v0/channel/receipt", "POST", {
          intent_id: result.expression.intent_id,
          spoken_char_offset: Array.from(result.expression.fallback_text).length,
          full_text: result.expression.fallback_text
        });
      }
      return result;
    }

    function observedHistory(): string {
      const messages = modelRequests.at(-1)?.messages ?? [];
      const current = messages.findLastIndex(message => message.role === "user");
      expect(JSON.parse(messages[current]?.content ?? "{}").context).not.toHaveProperty("slot.tier1_working_turn");
      return messages.slice(0, current).filter(message => message.role === "user" || message.role === "assistant")
        .map(message => message.content).join("\n");
    }

    const sourcePath = `/api/admin/v1/integrations/sources/${sourceId}`;
    await json("/api/admin/v1/integrations/sources", "POST", {
      id: sourceId, label: "上下文测试", vendor: "OpenRouter", adapterType: "openrouter",
      initialApiKey: "test-context-configuration-key", baseUrl: `${upstream}/api/v1`
    }, 201);
    const catalog = await json<ModelCatalogResponse>(`${sourcePath}/fetch-models`, "POST", {});
    expect(catalog.models.find((entry) => entry.modelId === modelId)).toMatchObject({
      modelId, contextWindow: upstreamWindow, maxOutputTokens: upstreamOutputLimit, supportedReasoningEfforts: ["low", "medium"]
    });
    const { models: [model, contextOnlyModel, modelWithoutLimits] } = await json<{ models: ModelInstance[] }>(`${sourcePath}/import-models`, "POST", {
      modelIds: [modelId, contextOnlyModelId, modelWithoutLimitsId]
    });
    expect(model).toMatchObject({
      modelId, catalogContextWindow: upstreamWindow, catalogMaxOutputTokens: upstreamOutputLimit,
      useCatalogContextWindow: true, useCatalogMaxOutputTokens: true
    });
    expect(model).not.toHaveProperty("contextWindowOverride");
    const modelPath = `/api/admin/v1/integrations/models/${model!.id}`;
    expect(contextOnlyModel).toMatchObject({ modelId: contextOnlyModelId, useCatalogContextWindow: true });
    expect(contextOnlyModel?.useCatalogMaxOutputTokens).not.toBe(true);
    expect(modelWithoutLimits).toMatchObject({ modelId: modelWithoutLimitsId });
    expect(modelWithoutLimits?.useCatalogContextWindow).not.toBe(true);
    expect(modelWithoutLimits?.useCatalogMaxOutputTokens).not.toBe(true);
    for (const option of ["useCatalogContextWindow", "useCatalogMaxOutputTokens"]) {
      expect(await json(`/api/admin/v1/integrations/models/${modelWithoutLimits!.id}`, "PATCH", { [option]: true }, 400))
        .toMatchObject({ error: "MODEL_CATALOG_LIMIT_UNAVAILABLE" });
    }

    const profilePath = "/api/admin/v1/config/profiles";
    const { defaultProfileId, profiles } = await json<InstanceProfileAndCapabilitiesConfig>(profilePath, "GET");
    await json(profilePath, "PUT", {
      defaultProfileId,
      profiles: profiles.map((profile) => profile.id === defaultProfileId ? {
        ...profile,
        maxContextTokens: 8000,
        primaryChat: { modelInstanceId: model!.id }
      } : profile)
    });

    for (let index = 1; index <= 26; index += 1) {
      await turn(`history-item-${index} ${"abcdef0123456789 ".repeat(60)}`);
      if (index === 1) {
        expect(observedHistory()).toBe("");
        expect(modelRequests.at(-1)?.messages.filter(message => message.role === "user")).toHaveLength(1);
      }
    }
    await turn("foreign-thread-marker", { thread: "foreign-thread" });
    updateStudioConfig(runtime, { agentStudio: { responseContract: "agent.standard_v1" } });
    await turn("public-audience-marker", { venue_type: "public_livestream", audience_scope: "public_all" });
    updateStudioConfig(runtime, { agentStudio: { responseContract: "companion.structured_v1" } });
    const redacted = await turn("redacted-history-marker");
    runtime.storage.sqlite.prepare("UPDATE event_log SET redacted_at_ts_ms = ? WHERE event_id = ?").run(Date.now(), redacted.event_id);
    const beforePending = modelRequests.length;
    const pending = await turn("request-undelivered-marker", {}, false);
    expect(modelRequests).toHaveLength(beforePending + 1);
    expect(pending.expression.fallback_text).toBe("assistant-undelivered-marker");

    const automatic = await turn("用刚导入的模型继续这段对话。");
    expect(automatic.compiledBlackboard.max_total_tokens).toBeGreaterThan(8000);
    expect(automatic.usage?.contextWindow).toBe(upstreamWindow);
    expect(observedHistory()).toContain("history-item-1 ");
    expect(modelRequests.at(-1)?.max_tokens).toBe(upstreamOutputLimit);

    await json(modelPath, "PATCH", {
      useCatalogContextWindow: false, useCatalogMaxOutputTokens: false,
      defaultMaxTokens: outputLimit, contextWindow: upstreamWindow
    });
    const { models: [reimported] } = await json<{ models: ModelInstance[] }>(`${sourcePath}/import-models`, "POST", { modelIds: [modelId] });
    expect(reimported).toMatchObject({ useCatalogContextWindow: false, useCatalogMaxOutputTokens: false });
    const inherited = await turn("仍采用配置档案的上下文。");
    expect(inherited.compiledBlackboard.max_total_tokens).toBe(8000);
    expect(inherited.usage?.contextWindow).toBe(upstreamWindow);
    expect(observedHistory().length).toBeLessThan(2_000);
    expect(modelRequests.at(-1)?.max_tokens).toBe(upstreamOutputLimit);

    expect(await json(modelPath, "PATCH", { reasoningEffort: "max" }, 400)).toMatchObject({
      error: "UNSUPPORTED_REASONING_EFFORT", allowed: ["low", "medium"]
    });

    const saved = await json<{ model: ModelInstance }>(modelPath, "PATCH", { contextWindowOverride: expandedWindow, reasoningEffort: "medium" });
    expect(saved.model).toMatchObject({
      contextWindow: upstreamWindow, catalogContextWindow: upstreamWindow, contextWindowOverride: expandedWindow, reasoningEffort: "medium"
    });
    expect(await json(`${modelPath}/test`, "POST", {})).toMatchObject({ ok: true });
    expect(modelRequests.at(-1)?.reasoning).toEqual({ effort: "medium" });
    const currentText = "现在采用模型自己的上下文设置。";
    const expanded = await turn(currentText);
    expect(modelRequests.at(-1)?.reasoning).toEqual({ effort: "medium" });
    expect(modelRequests.at(-1)?.max_tokens).toBe(upstreamOutputLimit);
    const sentUserMessage = modelRequests.at(-1)?.messages.findLast((message) => message.role === "user");
    expect(JSON.parse(sentUserMessage!.content)).toHaveProperty("userText", currentText);
    expect(expanded.compiledBlackboard.max_total_tokens).toBeGreaterThan(8000);
    const history = observedHistory();
    expect(history.length).toBeGreaterThan(20_000);
    expect(history).toContain("history-item-1 ");
    expect(history).toContain("history-item-26 ");
    expect(history).toContain("正常送达的模型回复。");
    for (const excluded of ["foreign-thread-marker", "public-audience-marker", "redacted-history-marker", "assistant-undelivered-marker"]) {
      expect(history).not.toContain(excluded);
    }

    const customOutputLimit = 5120;
    const cleared = await json<{ model: ModelInstance }>(modelPath, "PATCH", {
      contextWindowOverride: null, reasoningEffort: null, defaultMaxTokens: customOutputLimit
    });
    expect(cleared.model).not.toHaveProperty("contextWindowOverride");
    expect(cleared.model).not.toHaveProperty("reasoningEffort");
    expect((await turn("已恢复配置档案上下文。")).compiledBlackboard.max_total_tokens).toBe(8000);
    expect(modelRequests.at(-1)?.reasoning).toBeUndefined();
    expect(observedHistory().length).toBeLessThan(2_000);

    await json(modelPath, "PATCH", { useCatalogContextWindow: true });
    const catalogContextOnly = await turn("只使用目录上下文上限。");
    expect(catalogContextOnly.compiledBlackboard.max_total_tokens).toBeGreaterThan(8000);
    expect(modelRequests.at(-1)?.max_tokens).toBe(customOutputLimit);

    const followingCatalog = await json<{ model: ModelInstance }>(modelPath, "PATCH", { useCatalogMaxOutputTokens: true });
    expect(followingCatalog.model).toMatchObject({
      useCatalogContextWindow: true, useCatalogMaxOutputTokens: true, defaultMaxTokens: customOutputLimit
    });
    expect(followingCatalog.model).not.toHaveProperty("contextWindowOverride");
    const catalogBudget = await turn("请按目录上限带上之前的历史。");
    expect(catalogBudget.compiledBlackboard.max_total_tokens).toBeGreaterThan(8000);
    expect(observedHistory()).toContain("history-item-1 ");
    expect(observedHistory().length).toBeGreaterThan(20_000);
    expect(modelRequests.at(-1)?.max_tokens).toBe(upstreamOutputLimit);

    advertisedWindow = 49_152;
    advertisedOutputLimit = 12_288;
    const updatedCatalog = await json<ModelCatalogResponse>(`${sourcePath}/fetch-models`, "POST", {});
    expect(updatedCatalog.models.find((entry) => entry.modelId === modelId)).toMatchObject({
      contextWindow: advertisedWindow, maxOutputTokens: advertisedOutputLimit
    });
    const refreshedBudget = await turn("请使用刷新后的目录上限。");
    expect(refreshedBudget.compiledBlackboard.max_total_tokens).toBeLessThan(catalogBudget.compiledBlackboard.max_total_tokens);
    expect(refreshedBudget.compiledBlackboard.max_total_tokens).toBeGreaterThan(8000);
    expect(modelRequests.at(-1)?.max_tokens).toBe(advertisedOutputLimit);

    await json(modelPath, "PATCH", { useCatalogContextWindow: false });
    const catalogOutputOnly = await turn("只使用目录输出上限。");
    expect(catalogOutputOnly.compiledBlackboard.max_total_tokens).toBe(8000);
    expect(modelRequests.at(-1)?.max_tokens).toBe(advertisedOutputLimit);

    const restored = await json<{ model: ModelInstance }>(modelPath, "PATCH", {
      useCatalogContextWindow: false, useCatalogMaxOutputTokens: false
    });
    expect(restored.model).toMatchObject({ defaultMaxTokens: customOutputLimit });
    expect((await turn("重新使用配置档案与自定义输出。")).compiledBlackboard.max_total_tokens).toBe(8000);
    expect(observedHistory().length).toBeLessThan(2_000);
    expect(modelRequests.at(-1)?.max_tokens).toBe(customOutputLimit);

    await json(modelPath, "PATCH", { contextWindowOverride: 1024 });
    await turn("请简洁回复。");
    const shortResponseBudget = modelRequests.at(-1)?.max_tokens ?? 0;
    expect(shortResponseBudget).toBeGreaterThanOrEqual(64);
    expect(shortResponseBudget).toBeLessThan(1024);
    const upstreamCallCount = modelRequests.length;
    const text = "请求文本越界。".repeat(1000);
    expect(await json("/protocol/v0/channel/perception", "POST", { channel_id: "builtin.webchat", thread: chatThread, text }, 422))
      .toMatchObject({ error: "MODEL_CONTEXT_LIMIT" });
    const requestId = randomUUID();
    const streamed = await request("/protocol/v0/channel/runs", "POST", {
      requestId, channelId: "builtin.webchat", thread: chatThread, mode: "live", text
    });
    expect(streamed.status).toBe(200);
    expect(await streamed.text()).toContain("MODEL_CONTEXT_LIMIT");
    const status = await json(`/protocol/v0/channel/runs/${requestId}?mode=live&channelId=builtin.webchat`, "GET");
    expect(status).toMatchObject({ status: "failed", error: "MODEL_CONTEXT_LIMIT" });
    expect(modelRequests).toHaveLength(upstreamCallCount);
  } finally {
    await close(server);
    await close(mockUpstream);
    runtime.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}, 15_000);
