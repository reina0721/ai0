import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentModelAdapterFacet } from "@kernelbrand/sdk";
import { readConsoleStudioConfig, writeConsoleStudioConfig } from "@kernelbrand/storage";
import { expect, it, vi } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";
import { ChannelTurnSuspended } from "./channel-turn-contracts.js";

it("resumes a channel question after daemon restart and sends the reply on the original run", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-channel-questions-"));
  const token = "channel-questions-owner";
  const modelPackage = "fixture.channel-questions";
  const id = "b24af205-cdce-4e5e-bb20-3529d7f8d4a5";
  const eventId = `evt_channel_${id}`;
  const channelId = "test.owner-channel";
  const headers = { "x-kernelbrand-owner-token": token, "content-type": "application/json", "x-kernelbrand-channel-id": channelId };
  let calls = 0;
  let firstStepEntered!: () => void;
  let releaseFirstStep!: () => void;
  const readingFirstStep = new Promise<void>(resolve => { firstStepEntered = resolve; });
  const firstStepReleased = new Promise<void>(resolve => { releaseFirstStep = resolve; });
  let answerEntered!: () => void;
  let releaseAnswer!: () => void;
  const readingAnswer = new Promise<void>(resolve => { answerEntered = resolve; });
  const answerReleased = new Promise<void>(resolve => { releaseAnswer = resolve; });
  const start = () => {
    const runtime = createDefaultDaemonRuntime({ instanceDir: join(root, "owner.agent"), ownerMasterToken: token, dialogueModelPackageId: modelPackage });
    const studio = readConsoleStudioConfig(runtime.instanceDir);
    writeConsoleStudioConfig(runtime.instanceDir, { ...studio,
      agentStudio: { ...studio.agentStudio, readOnlyTools: [{ packageId: "runtime.intrinsic", name: "agent.list_skills" }] }
    });
    runtime.extensionHost.mountPackage({
      manifest: {
        manifest_version: "2.0.0", extension_id: modelPackage, version: "1", author: "fixture", display_name: "Question model",
        carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id], permissions: {
          read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, {
          capabilities: { tools: true, structuredOutput: false },
          async *model({ messages, tools }) {
            calls++;
            const answer = messages.find(message => message.role === "tool" && message.name === "agent.ask_user");
            if (answer) {
              expect(answer).toMatchObject({ callId: "question-call", result: { status: "verified", value: { answers: [{ id: "review", selected: ["proceed"] }] } } });
              answerEntered();
              await answerReleased;
              yield { kind: "delta", text: "Owner answer received." };
            } else if (!messages.some(message => message.role === "tool" && message.name === "agent.list_skills")) {
              firstStepEntered();
              await firstStepReleased;
              yield { kind: "tool", id: "list-call", name: "agent.list_skills", input: {} };
            } else {
              expect(tools.map(tool => tool.name)).toContain("agent.ask_user");
              expect(messages).toEqual(expect.arrayContaining([{ role: "user", content: "Record the result in this channel" }]));
              yield { kind: "tool", id: "question-call", name: "agent.ask_user", input: { questions: [{ id: "review", question: "Apply the plan?", detail: "The plan under review", options: [{ id: "proceed", label: "Proceed" }, { id: "revise", label: "Revise" }], intent: { kind: "plan_review", approveOptionId: "proceed" } }] } };
            }
            yield { kind: "finish" };
          }
        });
      }
    });
    return runtime;
  };
  let runtime = start();
  try {
    let unexpected: unknown;
    const handleTurn = runtime.handleChannelTurn.bind(runtime);
    runtime.handleChannelTurn = (...args) => handleTurn(...args).catch(error => {
      if (!(error instanceof ChannelTurnSuspended)) unexpected = error;
      throw error;
    });
    let app = createUnifiedDaemonHttpApp(runtime);
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    const status = () => app.request(`/api/channel-runs/${id}?mode=live`, { headers });
    const started = await post("/api/channel-runs", { mode: "live", requestId: id, text: "Review the plan" });
    expect(started.status).toBe(200);
    await readingFirstStep;
    expect((await post(`/api/channel-runs/${id}/steer`, { mode: "live", channelId: "test.other-channel", text: "Wrong channel" })).status).toBe(409);
    expect((await post(`/api/channel-runs/${id}/steer`, { mode: "live", text: "Record the result in this channel" })).status).toBe(202);
    releaseFirstStep();
    expect(await started.text(), String(unexpected)).toContain('"stage":"suspended_for_approval"');
    expect(await (await status()).json()).toMatchObject({ eventId, status: "suspended_for_approval", suspensionKind: "user_question" });
    const pending = await (await app.request("/api/admin/v1/runtime/approvals", { headers })).json();
    expect(pending.approvals).toMatchObject([{ suspensionKind: "user_question", questions: [{ id: "review" }] }]);
    const endpoint = `/api/admin/v1/runtime/approvals/${pending.approvals[0].checkpointId}`;
    runtime.close();
    runtime = start();
    app = createUnifiedDaemonHttpApp(runtime);
    expect((await post(endpoint, { action: "approve" })).status).toBe(409);
    expect((await post(endpoint, { action: "answer_questions", answers: [{ id: "review", selected: ["Unknown"] }] })).status).toBe(409);
    const answer = { action: "answer_questions", answers: [{ id: "review", selected: ["proceed"] }] };
    const submitted = post(endpoint, answer);
    await readingAnswer;
    const duplicate = post(endpoint, answer);
    expect((await post(endpoint, { action: "answer_questions", answers: [{ id: "review", selected: ["revise"] }] })).status).toBe(409);
    releaseAnswer();
    const [original, repeated] = await Promise.all([submitted, duplicate]);
    expect(original.status).toBe(200);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(await original.json());
    expect(await (await status()).json()).toMatchObject({ eventId, status: "delivering", text: "Owner answer received.", deliveryFinished: true });
    expect(await (await post(`/api/channel-runs/${id}/receipt`, { mode: "live", spokenCharOffset: 22 })).json()).toMatchObject({ status: "completed" });
    expect((await app.request(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(answer) })).status).toBe(401);
    expect((await post(`${endpoint}?target_instance=sandbox%3Aconsole`, answer)).status).toBe(404);
    runtime.storage.sqlite.prepare("UPDATE event_log SET redacted_at_ts_ms = 1 WHERE event_id = ?").run(eventId);
    expect((await post(endpoint, answer)).status).toBe(404);
    expect(calls).toBe(3);
  } finally {
    releaseAnswer();
    releaseFirstStep();
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("routes session inputs from the original channel event and queues a followup without starting a second active turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-channel-session-inputs-"));
  const token = "channel-session-inputs-owner";
  const modelPackage = "fixture.channel-session-inputs";
  const channelId = "test.session-inputs";
  const rid = "51eef06c-b4f7-439b-b42b-54f7c12a81de";
  const thread = "original-thread";
  const headers = { "x-kernelbrand-owner-token": token, "content-type": "application/json", "x-kernelbrand-channel-id": channelId };
  const runtime = createDefaultDaemonRuntime({ instanceDir: join(root, "owner.agent"), ownerMasterToken: token, dialogueModelPackageId: modelPackage });
  let entered!: () => void;
  let release!: () => void;
  const firstActive = new Promise<void>(resolve => { entered = resolve; });
  const firstHeld = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [];
  runtime.extensionHost.mountPackage({
    manifest: { manifest_version: "2.0.0", extension_id: modelPackage, version: "1", author: "fixture", display_name: "Session model",
      carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id], permissions: {
        read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false
      } },
    activate(scope) {
      scope.contributeFacet(agentModelAdapterFacet, {
        capabilities: { tools: true, structuredOutput: false },
        async *model({ messages }) {
          const current = messages.filter(message => message.role === "user").at(-1);
          if (!current || current.role !== "user" || typeof current.content !== "string") throw new Error("Missing current user input");
          seen.push(current.content);
          if (current.content === "Original turn") { entered(); await firstHeld; }
          if (current.content === "Start from idle") expect(messages).toEqual(expect.arrayContaining([
            { role: "untrusted_observation", content: "Host background note" }
          ]));
          yield { kind: "delta", text: `Received: ${current.content}` };
        }
      });
    }
  });
  try {
    const app = createUnifiedDaemonHttpApp(runtime);
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    const inputsPath = `/api/channel-runs/${rid}/inputs`;
    const kickoff = await post("/api/channel-runs", { mode: "live", requestId: rid, text: "Original turn", thread });
    await firstActive;
    expect((await post(inputsPath, { mode: "live", action: "followup", text: "Wrong thread", thread: "other" })).status).toBe(400);
    expect((await post(inputsPath, { mode: "live", action: "inject", text: "Wrong session", sessionId: "foreign" })).status).toBe(400);
    const followup = await post(inputsPath, { mode: "live", action: "followup", text: "Queued followup" });
    expect(followup.status).toBe(202);
    const followupId = (await followup.json()).requestId as string;
    expect(seen).toEqual(["Original turn"]);
    release();
    await kickoff.text();
    const delivered = async (id: string, text: string) => {
      await vi.waitFor(async () => {
        const response = await app.request(`/api/channel-runs/${id}?mode=live`, { headers });
        expect(await response.json()).toMatchObject({ status: "delivering", text, deliveryFinished: true });
      });
      expect(JSON.parse(runtime.storage.getEventById(`evt_channel_${id}`)!.payload_json)).toMatchObject({ thread, session_key: thread });
    };
    await delivered(followupId, "Received: Queued followup");
    const injected = await post(inputsPath, { mode: "live", action: "inject", text: "Host background note" });
    expect(injected.status).toBe(202);
    expect(seen).toEqual(["Original turn", "Queued followup"]);
    const steered = await post(inputsPath, { mode: "live", action: "steer", text: "Start from idle" });
    expect(steered.status).toBe(202);
    await delivered((await steered.json()).requestId, "Received: Start from idle");
  } finally {
    release();
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});
