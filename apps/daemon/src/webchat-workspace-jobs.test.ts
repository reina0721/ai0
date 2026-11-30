import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentModelAdapterFacet } from "@kernelbrand/sdk";
import { writeExtensionRuntimeConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

it("steers and resumes an Owner WebChat run across daemon restart, then observes and acknowledges one real background command", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-webchat-job-"));
  const instance = join(directory, "acceptance.agent");
  const workspace = join(directory, "workspace");
  const token = "webchat-job-fixture-owner";
  const readOnlyReply = "Read only.";
  const commandReply = "Command exited 7; both output streams were retained.";
  const steerText = "Keep both output streams.";
  const command = 'node -e "process.stdout.write(\'fixture stdout\');process.stderr.write(\'fixture stderr\');process.exitCode=7"';
  const revokedCommand = 'node -e "require(\'node:fs\').writeFileSync(\'revoked-marker\', \'ran\')"';
  const modelPackage = "fixture.webchat-jobs";
  mkdirSync(workspace);
  writeExtensionRuntimeConfig(instance, "builtin.workspace-tools", {
    workspace_root: workspace, enable_command_execution: true
  }, { facets: ["agent.tool_provider", "agent.context_contributor", "console.config_schema"], enabled: true });
  const boot = () => createDefaultDaemonRuntime({ instanceDir: instance, ownerMasterToken: token, dialogueModelPackageId: modelPackage });
  const ownerHeaders = { "x-kernelbrand-owner-token": token, "content-type": "application/json" };
  let firstStepEntered!: () => void;
  let releaseFirstStep!: () => void;
  const firstStep = new Promise<void>(resolve => { firstStepEntered = resolve; });
  const released = new Promise<void>(resolve => { releaseFirstStep = resolve; });
  let modelCalls = 0;
  let jobId: string | undefined;
  let phase: "restricted" | "direct" | "revoked" = "restricted";
  const mountModel = (runtime: ReturnType<typeof boot>) => runtime.extensionHost.mountPackage({
    manifest: {
      manifest_version: "2.0.0", extension_id: modelPackage, version: "1", author: "fixture", display_name: "WebChat model",
      carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id],
      permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
    },
    activate(scope) {
      scope.contributeFacet(agentModelAdapterFacet, {
        capabilities: { tools: true, structuredOutput: false },
        async *model({ messages, rounds, tools }) {
          modelCalls++;
          const names = tools.map(tool => tool.name);
          if (phase === "restricted") {
            expect(names).not.toContain("workspace.run_command");
            yield { kind: "delta", text: readOnlyReply };
            return;
          }
          const receipts = rounds.flatMap(round => round.receipts);
          const result = (name: string) => receipts.find(receipt => receipt.call.name === name)?.result;
          if (phase === "revoked") {
            if (!rounds.length) {
              expect(names).toContain("workspace.run_command");
              yield { kind: "tool", id: "revoked-command", name: "workspace.run_command", input: { command: revokedCommand, runInBackground: true } };
            } else {
              expect(names).not.toContain("workspace.run_command");
              expect(result("workspace.run_command")).toMatchObject({ status: "failed" });
              yield { kind: "delta", text: readOnlyReply };
            }
            return;
          }
          if (rounds.length) expect(messages).toContainEqual({ role: "user", content: steerText });
          if (!rounds.length) {
            firstStepEntered();
            expect(names).toEqual(expect.arrayContaining(["workspace.run_command", "workspace.list_directory", "agent.ask_user", "agent.list_jobs"]));
            expect(names).not.toContain("workspace.write_file");
            await released;
            yield { kind: "tool", id: "list-before", name: "agent.list_jobs", input: {} };
          } else if (!result("agent.ask_user")) {
            yield { kind: "tool", id: "ask-plan", name: "agent.ask_user", input: {
              questions: [{ id: "review", question: "Use the local fixture?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }]
            } };
          } else if (!result("workspace.run_command")) {
            expect(result("agent.ask_user")).toMatchObject({ value: { answers: [{ id: "review", selected: ["yes"] }] } });
            yield { kind: "tool", id: "run-command", name: "workspace.run_command", input: { command, runInBackground: true } };
          } else if (!result("agent.wait_job")) {
            const receipt = result("workspace.run_command");
            expect(receipt).toMatchObject({ status: "verified", value: { jobId: expect.any(String) } });
            jobId = (receipt as { value: { jobId: string } }).value.jobId;
            yield { kind: "tool", id: "wait-command", name: "agent.wait_job", input: { jobId, timeoutMs: 10_000 } };
          } else {
            expect(result("agent.wait_job")).toMatchObject({
              status: "verified",
              value: {
                jobId, status: "failed", outcome: { exitCode: 7, timedOut: false },
                chunks: expect.arrayContaining([{ stream: "stdout", text: "fixture stdout" }, { stream: "stderr", text: "fixture stderr" }])
              }
            });
            yield { kind: "delta", text: commandReply };
          }
          yield { kind: "finish" };
        }
      });
    }
  });
  let runtime = boot();
  try {
    const connect = async () => {
      mountModel(runtime);
      await runtime.refreshCapabilities();
      const app = createUnifiedDaemonHttpApp(runtime);
      const minted = await app.request("/api/plugins/builtin.webchat/stage-token?mode=live", { method: "POST", headers: ownerHeaders });
      const stage = await minted.json();
      expect(minted.status, JSON.stringify(stage)).toBe(200);
      return { app, headers: { authorization: "Bearer " + stage.token, "content-type": "application/json" } };
    };
    let { app, headers } = await connect();
    const path = "/protocol/v0/channel/runs";
    const post = (url: string, body: unknown, admin = false) =>
      app.request(url, { method: "POST", headers: admin ? ownerHeaders : headers, body: JSON.stringify(body) });
    const start = (requestId: string, thread?: string) => post(path, { requestId, mode: "live", thread, text: "Review the command plan." });
    const configPath = "/api/admin/v1/extensions/builtin.workspace-tools/config";
    const before = await app.request(configPath, { headers: ownerHeaders });
    expect(before.status).toBe(200);
    const current = await before.json();
    expect(current.config_fields).toContainEqual(expect.objectContaining({ key: "owner_webchat_tools", default: "" }));
    const defaultId = randomUUID();
    expect(await (await start(defaultId)).text()).toContain(readOnlyReply);
    await post(`${path}/${defaultId}/receipt`, { mode: "live", spokenCharOffset: readOnlyReply.length });
    const configureWorkspaceTools = async (rev: number, tools: string) => {
      const response = await app.request(configPath, { method: "PUT", headers: ownerHeaders, body: JSON.stringify({
        expected_rev: rev, config: { ...current.config, owner_webchat_tools: tools }
      }) });
      const state = await response.json();
      expect(response.status, JSON.stringify(state)).toBe(200);
    };
    await configureWorkspaceTools(current.rev, "workspace.run_command, workspace.list_directory");
    runtime.liveAgent.setToolRoutingMode("dual_speed_w1_w2");
    const w1Id = randomUUID();
    expect(await (await start(w1Id)).text()).toContain(readOnlyReply);
    await post(`${path}/${w1Id}/receipt`, { mode: "live", spokenCharOffset: readOnlyReply.length });
    runtime.liveAgent.setToolRoutingMode("direct_inline");
    phase = "direct";
    const id = randomUUID();
    const eventId = `evt_channel_${id}`;
    const status = async () => (await app.request(`${path}/${id}?mode=live`, { headers })).json();
    const stream = await start(id);
    expect(stream.status).toBe(200);
    await firstStep;
    expect((await post(`${path}/${id}/steer`, { mode: "live", text: steerText })).status).toBe(202);
    releaseFirstStep();
    expect(await stream.text()).toContain('"stage":"suspended_for_approval"');
    const approvals = async () => (await (await app.request("/api/admin/v1/runtime/approvals", { headers: ownerHeaders })).json()).approvals;
    const [question] = await approvals();
    expect(question).toMatchObject({ suspensionKind: "user_question" });
    expect(await status()).toMatchObject({ eventId, status: "suspended_for_approval", suspensionKind: "user_question" });

    await runtime.close();
    runtime = boot();
    ({ app, headers } = await connect());
    const persisted = await (await app.request(configPath, { headers: ownerHeaders })).json();
    expect(persisted).toMatchObject({ config: { owner_webchat_tools: "workspace.run_command, workspace.list_directory" } });
    expect(await status()).toMatchObject({ eventId, status: "suspended_for_approval", suspensionKind: "user_question" });
    expect(await approvals()).toMatchObject([{ checkpointId: question.checkpointId, sessionId: question.sessionId }]);

    const approvalUrl = (checkpointId: string) => "/api/admin/v1/runtime/approvals/" + checkpointId;
    const answer = { action: "answer_questions", answers: [{ id: "review", selected: ["yes"] }] };
    const differentAnswer = { action: "answer_questions", answers: [{ id: "review", selected: ["no"] }] };
    const answerUrl = approvalUrl(question.checkpointId);
    const answered = await post(answerUrl, answer, true);
    expect(answered.status).toBe(200);
    const answerResult = await answered.json();
    expect(answerResult).toMatchObject({ eventId, status: "suspended_for_approval" });
    expect(jobId).toBeUndefined();
    const [pending] = await approvals();
    expect(pending).toMatchObject({ checkpointId: answerResult.checkpointId, toolName: "workspace.run_command", sessionId: question.sessionId });
    const repeatWhilePending = await post(answerUrl, answer, true);
    expect(repeatWhilePending.status).toBe(200);
    expect(await repeatWhilePending.json()).toEqual(answerResult);
    expect((await post(answerUrl, differentAnswer, true)).status).toBe(409);
    const commandApprovalUrl = approvalUrl(pending.checkpointId);
    const approve = { action: "approve" };
    const approval = await post(commandApprovalUrl, approve, true);
    expect(approval.status).toBe(200);
    const approvalResult = await approval.json();
    expect(approvalResult).toMatchObject({ status: "finished", eventId });
    expect(jobId).toEqual(expect.any(String));
    const delivered = await status();
    expect(delivered).toMatchObject({ eventId, status: "delivering", text: commandReply, deliveryFinished: true });
    const sessionJobs = `/api/admin/v1/runtime/jobs?sessionId=${encodeURIComponent(pending.sessionId)}`;
    const observer = await app.request(`${sessionJobs}&jobId=${jobId}`, { headers: ownerHeaders });
    expect(await observer.json()).toMatchObject({ jobId, status: "failed", chunks: expect.arrayContaining([{ stream: "stderr", text: "fixture stderr" }]) });
    const other = await app.request(`/api/admin/v1/runtime/jobs?sessionId=other&jobId=${jobId}`, { headers: ownerHeaders });
    expect(other.status).toBe(404);

    const receipt = { mode: "live", spokenCharOffset: commandReply.length };
    const confirmed = { eventId, status: "completed", traceId: delivered.traceId, receipt: { status: "completed", spokenCharOffset: receipt.spokenCharOffset } };
    expect(await (await post(`${path}/${id}/receipt`, receipt)).json()).toMatchObject(confirmed);
    const callsAfterDelivery = modelCalls;

    await runtime.close();
    runtime = boot();
    ({ app, headers } = await connect());
    const duplicate = await start(id);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.text()).toContain(`"traceId":"${delivered.traceId}"`);
    expect(await (await post(`${path}/${id}/receipt`, receipt)).json()).toMatchObject(confirmed);
    expect(await status()).toMatchObject(confirmed);
    const repeatAnswer = await post(answerUrl, answer, true);
    expect(repeatAnswer.status).toBe(200);
    expect(await repeatAnswer.json()).toEqual(answerResult);
    expect((await post(answerUrl, differentAnswer, true)).status).toBe(409);
    const repeatApproval = await post(commandApprovalUrl, approve, true);
    expect(repeatApproval.status).toBe(200);
    expect(await repeatApproval.json()).toEqual(approvalResult);
    expect((await post(commandApprovalUrl, { action: "reject" }, true)).status).toBe(409);
    expect((await post(commandApprovalUrl, { ...approve, modifiedInput: { command: revokedCommand } }, true)).status).toBe(409);
    expect(modelCalls).toBe(callsAfterDelivery);
    expect(await approvals()).toEqual([]);
    const jobs = await (await app.request(sessionJobs, { headers: ownerHeaders })).json();
    expect(jobs.jobs.map((job: { jobId: string }) => job.jobId)).toEqual([jobId]);

    phase = "revoked";
    const revokedId = randomUUID();
    expect(await (await start(revokedId, "workspace-revocation")).text()).toContain('"stage":"suspended_for_approval"');
    const [revoked] = await approvals();
    expect(revoked).toMatchObject({ toolName: "workspace.run_command" });
    const beforeRevoke = await (await app.request(configPath, { headers: ownerHeaders })).json();
    await configureWorkspaceTools(beforeRevoke.rev, "");
    const rejected = await post(approvalUrl(revoked.checkpointId), { action: "approve" }, true);
    expect(await rejected.json()).toMatchObject({ status: "finished", eventId: "evt_channel_" + revokedId });
    expect(existsSync(join(workspace, "revoked-marker"))).toBe(false);
  } finally {
    releaseFirstStep();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}, 15_000);
