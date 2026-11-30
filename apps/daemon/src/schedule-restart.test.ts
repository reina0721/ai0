import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostScheduler } from "@kernelbrand/agent-runtime";
import type { AgentToolScope } from "@kernelbrand/protocol";
import { agentModelAdapterFacet } from "@kernelbrand/sdk";
import { CoordinatorStorageMutator } from "@kernelbrand/storage";
import { expect, it, vi } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

it("restarts a due schedule and delivers its occurrence into the same private channel thread once", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-schedule-resume-"));
  const packageId = "fixture.scheduling";
  const ownerMasterToken = "schedule-integration-owner";
  const channelId = "test.scheduling";
  const requestId = "b071d3b3-af9f-45ba-af9b-cefb5c95000e";
  const thread = "scheduling-thread";
  const headlessSession = "session:headless-schedule-restart";
  const headers = { "x-kernelbrand-owner-token": ownerMasterToken, "x-kernelbrand-channel-id": channelId, "content-type": "application/json" };
  let wakes = 0;
  let headlessWakes = 0;
  const startup = () => {
    const runtime = createDefaultDaemonRuntime({ instanceDir: join(root, "scheduled.agent"), ownerMasterToken, dialogueModelPackageId: packageId });
    runtime.extensionHost.mountPackage({
      manifest: { manifest_version: "2.0.0", extension_id: packageId, version: "1", author: "test", display_name: "Scheduling fixture",
        carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id], permissions: {
          read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false
        } },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, { capabilities: { tools: true, structuredOutput: false },
          async *model({ messages, tools, step }) {
            if (messages.some(message => message.role === "untrusted_observation" && typeof message.content === "string" && message.content.includes("[Scheduled Task: Review]"))) {
              wakes++;
              expect(tools.some(tool => tool.name === "workspace.run_command" || tool.name === "agent.schedule_create")).toBe(false);
              yield { kind: "delta", text: "The original conversation received the scheduled follow-up." };
            } else if (messages.some(message => message.role === "untrusted_observation" && typeof message.content === "string" && message.content.includes("[Scheduled Task: Headless]"))) {
              headlessWakes++;
              expect(messages.some(message => message.role === "user" && String(message.content).includes("Schedule the headless follow-up"))).toBe(true);
              expect(tools).toHaveLength(0);
              yield { kind: "delta", text: "The headless conversation received the scheduled follow-up." };
            } else if (!step) {
              expect(tools.some(tool => tool.name === "agent.schedule_create")).toBe(true);
              const title = messages.some(message => message.role === "user" && String(message.content).includes("Schedule the headless follow-up")) ? "Headless" : "Review";
              yield { kind: "tool", id: "create-schedule", name: "agent.schedule_create", input: {
                title, prompt: "Return the review status", rule: { kind: "after", afterSeconds: 3 }
              } };
            } else {
              expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", name: "agent.schedule_create", result: expect.objectContaining({ status: "verified" }) })]));
              yield { kind: "delta", text: "Schedule registered." };
            }
            yield { kind: "finish" };
          }
        });
      }
    });
    return runtime;
  };
  let runtime = startup();
  try {
    let app = createUnifiedDaemonHttpApp(runtime);
    const base = `/api/channel-runs/${requestId}/schedules?mode=live`;
    const visit = (path: string) => app.request(path, { headers });
    const response = await app.request("/api/channel-runs", { method: "POST", headers, body: JSON.stringify({ mode: "live", requestId, thread, text: "Schedule a review follow-up" }) });
    const sse = await response.text();
    const deltas = sse.split("\n").filter(line => line.startsWith('data: {"type":"text-delta"'));
    expect(deltas.map(line => JSON.parse(line.slice(6)).delta).join("")).toBe("Schedule registered.");
    const before = (await (await visit(base)).json()).schedules[0];
    expect(before).toMatchObject({ status: "active", title: "Review" });
    const headless = await app.request("/api/admin/v1/runtime/agent?target_instance=live", { method: "POST", headers,
      body: JSON.stringify({ sessionId: headlessSession, modelPackageId: packageId, text: "Schedule the headless follow-up" }) });
    expect(headless.status, await headless.clone().text()).toBe(200);
    await runtime.close();
    runtime = startup();
    app = createUnifiedDaemonHttpApp(runtime);
    expect((await app.request(`${base}&channelId=test.somewhere-else`, { headers })).status).toBe(404);
    let scheduledRunId = "";
    await vi.waitFor(async () => {
      const after = (await (await visit(base)).json()).schedules[0];
      expect(after).toMatchObject({ id: before.id, status: "completed", lastDelivery: { outcome: "delivered", runId: expect.any(String) } });
      const generated = await (await visit(`/api/channel-runs/${after.lastDelivery.runId}?mode=live`)).json();
      expect(generated).toMatchObject({ channelId, status: "delivering", text: "The original conversation received the scheduled follow-up." });
      const event = runtime.storage.getEventById(generated.eventId)!;
      expect(JSON.parse(event.payload_json)).toMatchObject({ thread, schedule_id: before.id, schedule_source_event_id: `evt_channel_${requestId}` });
      scheduledRunId = after.lastDelivery.runId;
      const scope = runtime.liveAgent.createToolScope({ sessionId: headlessSession, principalId: "owner:local",
        principalTrust: "owner_verified", audience: "only_owner" });
      expect(runtime.liveAgent.getSessionReplay(scope)).toEqual(expect.arrayContaining([
        expect.objectContaining({ user: "[Scheduled Task: Headless]\nReturn the review status", userRole: "untrusted_observation",
          rounds: [{ text: "The headless conversation received the scheduled follow-up.", receipts: [] }] })
      ]));
    }, { timeout: 9000, interval: 200 });
    expect(wakes).toBe(1);
    expect(headlessWakes).toBe(1);
    await runtime.hardForgetEngine.execute({ target_event_ids: [`evt_channel_${requestId}`] });
    expect(runtime.storage.getEventById(`evt_channel_${scheduledRunId}`)?.redacted_at_ts_ms).toEqual(expect.any(Number));
    expect((await visit(`/api/channel-runs/${scheduledRunId}?mode=live`)).status).toBe(404);
    expect((await visit(base)).status).toBe(404);
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it("coalesces missed intervals across SQLite restart and claims each occurrence from one scheduler", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-schedule-claim-"));
  const database = join(root, "schedules.db");
  const scope: AgentToolScope = { instanceId: "test", target: "live", sessionId: "session:original", principalId: "owner:local",
    principalTrust: "owner_verified", audience: "only_owner" };
  const sibling = { ...scope, sessionId: "session:other" };
  const begin = Date.parse("2026-01-01T00:00:00Z");
  let now = begin;
  const original = new CoordinatorStorageMutator(database);
  const initial = new HostScheduler(() => original.scheduleStore(), vi.fn(), () => now);
  const { id } = initial.create({ scope, sourceEventId: "evt_origin", channelId: "channel.headless", taint: "semi_trusted_friend" }, {
    title: "Carry over", prompt: "Resume the review", rule: { kind: "every", everySeconds: 60 }
  });
  expect(initial.list(sibling)).toEqual([]);
  expect(initial.delete(sibling, id)).toBe(false);
  expect(initial.update(scope, id, { title: "Revised" }, "trusted_owner").title).toBe("Revised");
  expect(original.scheduleStore().load(scope, id)?.taint).toBe("semi_trusted_friend");
  original.close();

  now = begin + 181_000;
  const restored = new CoordinatorStorageMutator(database);
  const competing = new CoordinatorStorageMutator(database);
  const deliver = vi.fn(async () => ({ runId: "first-missed-occurrence" }));
  const first = new HostScheduler(() => restored.scheduleStore(), deliver, () => now);
  const second = new HostScheduler(() => competing.scheduleStore(), deliver, () => now);
  try {
    first.start();
    second.start();
    await Promise.all([first.deliverDue(), second.deliverDue()]);
    expect(deliver).toHaveBeenCalledOnce();
    expect(first.list(scope)).toMatchObject([{ id, title: "Revised", status: "active", scheduledAt: "2026-01-01T00:04:00.000Z",
      lastDelivery: { scheduledAt: "2026-01-01T00:01:00.000Z", outcome: "delivered", runId: "first-missed-occurrence" } }]);
    expect(second.delete(scope, id)).toBe(true);
    expect(first.list(scope)).toEqual([]);
  } finally {
    await Promise.all([first.stop(), second.stop()]);
    restored.close();
    competing.close();
    rmSync(root, { recursive: true, force: true });
  }
});
