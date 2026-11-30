import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConsoleStudioConfig, readInstanceArchiveConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { deriveChannelSessionId } from "./channel-turn.js";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

it("tracks delivered lore matches across restart and restricts outbound history to the active branch", async ctx => {
  const requests: string[] = [];
  const model = "gpt-4.1";
  const answer = "Character reply.";
  const upstream = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "OK" } }] }));
      return;
    }
    requests.push(JSON.stringify(body.messages));
    const frame = (delta: Record<string, unknown>, finish_reason: string | null) => JSON.stringify({
      id: "chat-completion",
      object: "chat.completion.chunk",
      model,
      created: 1,
      choices: [{ index: 0, delta, finish_reason }]
    });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${frame({ content: answer }, null)}\n\ndata: ${frame({}, "stop")}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port + "/v1";
  ctx.onTestFinished(() => new Promise<void>(resolve => upstream.close(() => resolve())));

  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-lore-history-"));
  const instancesRoot = join(directory, "agents");
  mkdirSync(instancesRoot);
  const ownerMasterToken = randomUUID();
  const createRuntime = () => createDefaultDaemonRuntime({ instancesRoot, ownerMasterToken, allowDeterministicSandbox: false });
  let runtime = createRuntime();
  let app = createUnifiedDaemonHttpApp(runtime);
  ctx.onTestFinished(async () => {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function post(path: string, json: Record<string, unknown>, status = 200) {
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kernelbrand-owner-token": ownerMasterToken },
      body: JSON.stringify(json)
    });
    const content = await response.text();
    expect(response.status, content).toBe(status);
    return content;
  }
  const channel = "builtin.webchat";
  const primaryThread = "lore-primary";
  const submit = (text: string, thread: string, requestId: string) => post("/protocol/v0/channel/runs", {
    channelId: channel, thread, mode: "live", text, requestId
  });
  const receipt = (requestId: string) => post(`/protocol/v0/channel/runs/${requestId}/receipt`, {
    channelId: channel, mode: "live", spokenCharOffset: [...answer].length
  });
  async function turn(text: string, { thread = primaryThread, deliver = true, id = randomUUID() } = {}) {
    const before = requests.length;
    const stream = await submit(text, thread, id);
    expect(requests.length, stream.slice(-1200)).toBe(before + 1);
    expect(stream).not.toContain('"type":"error"');
    if (deliver) expect(JSON.parse(await receipt(id))).toMatchObject({ receipt: { status: "completed" } });
    const eventId = /"eventId":"([^"]+)"/u.exec(stream)?.[1];
    expect(eventId).toEqual(expect.any(String));
    return { id, eventId, sent: requests.at(-1)! };
  }
  const preview = async (text: string, thread = primaryThread) => runtime.previewChannelRequest({
    text, mode: "live", channel_id: channel, thread, principalId: "owner:local",
    venue_type: "private_1on1", audience_scope: "only_owner"
  }, readConsoleStudioConfig(runtime.instanceDir));

  await post("/api/admin/v1/host/claim", {});
  const { models } = JSON.parse(await post("/api/admin/v1/integrations/sources", {
    id: "lore-history-http", label: "Local HTTP", vendor: "OpenAI compatible", adapterType: "openai_compatible",
    baseUrl: upstreamUrl, initialModels: [model], initialApiKey: "local-history-test"
  }, 201));
  await post(`/api/admin/v1/integrations/models/${models[0].id}/test`, {});
  const { cardId } = JSON.parse(await post("/api/admin/v1/cards", {
    card: {
      name: "Scoped lore",
      character_book: { scan_depth: 1, entries: [
        { id: "keep", keys: ["meteor"], content: "@@keep_activate_after_match\nSTICKY-LORE" },
        { id: "stop", keys: ["meteor"], content: "@@dont_activate_after_match\nSTOPS-AFTER-TWO" },
        { id: "timed", constant: true, content: "@@activate_only_after 2\n@@activate_only_every 2\nTIMED-LORE" },
        { id: "rewind", keys: ["abandoned-key"], content: "@@scan_depth 10\nABANDONED-LORE" },
        { id: "legacy", keys: ["legacy-key"], content: "@@scan_depth 10\nLEGACY-LORE" }
      ] }
    }
  }, 201));
  await post("/api/admin/v1/instances/instantiate", { cardId }, 201);

  const initialPreview = await preview("meteor");
  expect(initialPreview.promptText).toContain("STICKY-LORE");
  expect(initialPreview.promptText).toContain("STOPS-AFTER-TWO");
  expect(initialPreview.promptText).not.toContain("TIMED-LORE");
  expect(requests).toHaveLength(0);

  expect((await turn("meteor", { deliver: false })).sent).toContain("STICKY-LORE");
  const first = await turn("meteor");
  expect(first.sent).toContain("STOPS-AFTER-TWO");
  const beforeDuplicate = requests.length;
  await submit("meteor", primaryThread, first.id);
  expect(JSON.parse(await receipt(first.id))).toMatchObject({ receipt: { status: "completed" } });
  expect(requests).toHaveLength(beforeDuplicate);
  const afterOne = await preview("quiet");
  expect(afterOne.promptText).not.toMatch(/STICKY-LORE|STOPS-AFTER-TWO|TIMED-LORE/);
  const second = await turn("meteor");
  expect(second.sent).toContain("STOPS-AFTER-TWO");
  expect(second.sent).not.toContain("TIMED-LORE");

  await runtime.close();
  runtime = createRuntime();
  app = createUnifiedDaemonHttpApp(runtime);
  const recovered = await turn("quiet");
  expect(recovered.sent.match(/STICKY-LORE/g)).toHaveLength(1);
  expect(recovered.sent.match(/TIMED-LORE/g)).toHaveLength(1);
  expect(recovered.sent).not.toMatch(/STOPS-AFTER-TWO|@@keep|@@activate/);
  const nextKey = await turn("meteor");
  expect(nextKey.sent).toContain("STICKY-LORE");
  expect(nextKey.sent).not.toMatch(/STOPS-AFTER-TWO|TIMED-LORE/);

  const independent = await turn("quiet", { thread: "different-thread" });
  expect(independent.sent).not.toMatch(/STICKY-LORE|STOPS-AFTER-TWO|TIMED-LORE/);
  expect((await turn("meteor", { thread: "different-thread" })).sent).toContain("STOPS-AFTER-TWO");

  await post("/api/admin/v1/memory/hard-forget", { target_instance: "live", target_event_ids: [first.eventId, second.eventId] });
  expect((await turn("quiet")).sent).not.toContain("STICKY-LORE");
  expect((await turn("meteor")).sent).toContain("STOPS-AFTER-TWO");

  const rewindThread = "rewind-thread";
  const anchorTurn = await turn("branch-anchor", { thread: rewindThread });
  const sessionGraph = runtime.liveAgent.sessionGraph;
  const instanceId = readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id;
  const sessionId = deriveChannelSessionId(instanceId, "live", channel, rewindThread);
  const anchor = sessionGraph.getSession(sessionId)?.headCheckpointId;
  expect(anchor).toEqual(expect.any(String));
  const abandoned = await turn("abandoned-key", { thread: rewindThread });
  expect((await preview("quiet", rewindThread)).promptText).toContain("ABANDONED-LORE");
  const memoryClock = runtime.virtualClock.nowMs();
  runtime.storage.insertMemoryWithLineage({
    memory_id: "mem_rewind_derived",
    memory_tier: "episodic_experience",
    epistemic_type: "observed_firsthand",
    attributed_principal: "owner:local",
    visibility_scope: "only_owner",
    taint_level: "trusted_owner",
    content_text: "secondary episodic recall DERIVED-ABANDONED-MEMORY",
    base_importance: 1,
    created_virtual_ts: memoryClock,
    last_recalled_ts: memoryClock,
    valid_from_virtual_ts: memoryClock,
    created_at_rev: runtime.storage.getEventById(abandoned.eventId!)!.state_rev_after
  }, [{ parent_type: "memory", parent_id: "mem_" + abandoned.eventId, relation_type: "derived_from" }]);
  expect((await preview("secondary episodic recall", rewindThread)).promptText).toContain("DERIVED-ABANDONED-MEMORY");
  sessionGraph.rewindSession(sessionId, anchor!);

  const anchorEvent = runtime.storage.getEventById(anchorTurn.eventId!)!;
  const legacyId = "evt_legacy_lore";
  runtime.storage.appendEvent({ ...anchorEvent, event_id: legacyId, summary_text: "legacy-key" });
  runtime.selectTarget("live").coordinator.submitProposal({
    proposal_id: "legacy-lore-fixture",
    domain: "D1_WORKING_TURN",
    base_rev: runtime.selectTarget("live").coordinator.getSnapshot().domain_revs.D1_WORKING_TURN,
    source_event_ids: [legacyId],
    payload: { append_turn: { event_id: legacyId, role: "user", text: "legacy-key" } }
  });
  expect(runtime.storage.checkpointedSessionSources([legacyId]).size).toBe(0);
  const rewound = await turn("secondary episodic recall", { thread: rewindThread });
  expect(rewound.sent).toContain("branch-anchor");
  expect(rewound.sent).toContain("legacy-key");
  expect(rewound.sent).toContain("LEGACY-LORE");
  expect(rewound.sent).not.toMatch(/abandoned-key|ABANDONED-LORE|DERIVED-ABANDONED-MEMORY/);
});
