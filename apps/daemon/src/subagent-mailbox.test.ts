import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, PreparedAgentRequest } from "@kernelbrand/protocol";
import { agentModelAdapterFacet, defineExtensionPackage } from "@kernelbrand/sdk";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime } from "./index.js";

const modelPackageId = "fixture.subagent-model";
const sessionId = "session:parent";
const ownerMasterToken = "mailbox-fixture-owner";

it("admits scoped mail once in order and cold-resumes the same child with its settled history", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-subagent-e2e-"));
  const runtime = createDefaultDaemonRuntime({ instanceDir: join(directory, "mailbox.agent"), ownerMasterToken });
  let releaseChild!: () => void;
  const pauseChild = new Promise<void>(resolve => { releaseChild = resolve; });
  const requests: Pick<PreparedAgentRequest, "prompt" | "messages" | "manifest">[] = [];
  const resumed: Pick<PreparedAgentRequest, "prompt" | "messages">[] = [];
  let subagentId: string;
  const admin = (method: string, path: string, body?: object, authenticated = true) => runtime.adminServer.handleRequest({
    method, path: `/api/admin/v1/runtime/${path}`,
    headers: authenticated ? { "x-kernelbrand-owner-token": ownerMasterToken } : {}, body,
    query: method === "GET" ? (body as Record<string, string>) : undefined
  });
  const turn = async (text: string, session = sessionId) => {
    const response = await admin("POST", "agent", { modelPackageId, text, sessionId: session });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return (response.body as { rounds: { receipts: { result: AgentToolResult }[] }[] }).rounds[0]!.receipts.map(({ result }) => result);
  };
  const list = async (session = sessionId) => {
    const response = await admin("GET", "subagents", { sessionId: session });
    expect(response.status).toBe(200);
    return (response.body as { subagents: { status: string; inbox: unknown[] }[] }).subagents;
  };

  try {
    runtime.extensionHost.mountPackage(defineExtensionPackage({
      manifest: {
        extension_id: modelPackageId,
        version: "1", author: "fixture", display_name: "Subagent fixture model",
        carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id],
        permissions: {
          read_blackboard_domains: [], propose_mutation_domains: [],
          max_audience_scope: "only_owner", network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, {
          capabilities: { tools: true, structuredOutput: false },
          async *model({ prompt, step, signal, messages, manifest }) {
            const [intent] = prompt.users;
            if (intent === "child-task") {
              requests.push({ prompt, messages, manifest });
              if (step === 0) await pauseChild;
              signal.throwIfAborted();
              if (step < 2) yield { kind: "tool", name: "agent.list_skills", id: `child-${step}`, input: {} };
              else yield { kind: "delta", text: "Subagent complete" };
            } else if (prompt.users.includes("follow-up") || prompt.users.includes("retry follow-up")) {
              resumed.push({ prompt, messages });
              yield { kind: "delta", text: "Subagent continued" };
            } else if (intent === "unaccepted note") {
              yield { kind: "error", message: "Fixture model rejected the request" };
              return;
            } else if (step === 0 && intent === "start") {
              yield { kind: "tool", name: "agent.spawn_background_subagent", id: "spawn", input: { task: "child-task" } };
            } else if (step === 0 && intent === "send") {
              yield { kind: "tool", name: "agent.send_subagent_message", id: "send-first", input: { subagentId, message: "first note" } };
              yield { kind: "tool", name: "agent.send_subagent_message", id: "send-second", input: { subagentId, message: "second note" } };
            } else if (step === 0 && intent === "inspect-and-cancel") {
              yield { kind: "tool", name: "agent.check_subagents", id: "check", input: { subagentId, message: "must be ignored" } };
              yield { kind: "tool", name: "agent.cancel_subagent", id: "cancel", input: { subagentId } };
            } else if (step === 0 && (intent === "wake" || intent === "fail-child" || intent === "retry-child")) {
              const message = { wake: "follow-up", "fail-child": "unaccepted note", "retry-child": "retry follow-up" }[intent];
              yield { kind: "tool", name: "agent.send_subagent_message", id: intent, input: { subagentId, message } };
            }
            yield { kind: "finish" };
          }
        });
      }
    }));

    const [spawned] = await turn("start");
    expect(spawned?.status).toBe("verified");
    subagentId = (spawned as { value: { subagentId: string } }).value.subagentId;
    expect((await admin("GET", "subagents", { sessionId }, false)).status).toBe(401);
    expect(await list("session:someone-else")).toEqual([]);
    const [checked, rejected] = await turn("inspect-and-cancel", "session:someone-else");
    expect(checked).toMatchObject({ status: "verified", value: { count: 0 } });
    expect(rejected?.status).toBe("failed");
    expect((await turn("send", "session:someone-else")).every(result => result.status === "failed")).toBe(true);
    expect((await turn("send")).every(result => result.status === "verified")).toBe(true);
    const [queued] = await list();
    expect(queued).toMatchObject({ status: "running", inbox: [{ content: "first note" }, { content: "second note" }] });
    expect(queued?.inbox[0]).not.toHaveProperty("enteredRequestAtMs");

    releaseChild();
    await expect.poll(async () => (await list())[0]?.status).toBe("completed");
    expect(requests.map(request => request.prompt.users)).toEqual([
      ["child-task"], ["child-task", "first note", "second note"], ["child-task", "first note", "second note"]
    ]);
    expect(requests.map(request => request.manifest.fragments.filter(fragment => fragment.source === "agent.subagent_mailbox").length))
      .toEqual([0, 2, 2]);
    const lastMessages = requests[2]!.messages;
    const at = (content: string) => lastMessages.findIndex(message => message.role === "user" && message.content === content);
    const tool = (callId: string) => lastMessages.findIndex(message => message.role === "tool" && message.callId === callId);
    expect(tool("child-0")).toBeGreaterThanOrEqual(0);
    expect(at("first note")).toBeGreaterThan(tool("child-0"));
    expect(at("second note")).toBeGreaterThan(at("first note"));
    expect(tool("child-1")).toBeGreaterThan(at("second note"));
    expect((await list())[0]?.inbox).toMatchObject([
      { content: "first note", enteredRequestAtMs: expect.any(Number) },
      { content: "second note", enteredRequestAtMs: expect.any(Number) }
    ]);
    expect((await turn("wake"))[0]).toMatchObject({ status: "verified", value: { subagentId } });
    await expect.poll(async () => (await list())[0]?.status).toBe("completed");
    expect(resumed[0]?.prompt.users).toEqual(["follow-up"]);
    expect(resumed[0]?.messages).toContainEqual({ role: "untrusted_observation", content: "child-task\n\nfirst note\n\nsecond note" });
    expect(resumed[0]?.messages).toContainEqual(expect.objectContaining({ role: "assistant", content: "Subagent complete" }));
    expect((await list())[0]?.inbox[2]).toMatchObject({ content: "follow-up", enteredRequestAtMs: expect.any(Number) });
    expect((await turn("fail-child"))[0]).toMatchObject({ status: "verified", value: { subagentId } });
    await expect.poll(async () => (await list())[0]?.status).toBe("failed");
    expect((await list())[0]?.inbox[3]).toMatchObject({ content: "unaccepted note" });
    expect((await list())[0]?.inbox[3]).not.toHaveProperty("enteredRequestAtMs");
    expect((await turn("retry-child"))[0]).toMatchObject({ status: "verified", value: { subagentId } });
    await expect.poll(async () => (await list())[0]?.status).toBe("completed");
    expect(resumed[1]?.prompt.users).toEqual(["unaccepted note", "retry follow-up"]);
    expect((await list())[0]?.inbox.slice(3)).toMatchObject([
      { content: "unaccepted note", enteredRequestAtMs: expect.any(Number) },
      { content: "retry follow-up", enteredRequestAtMs: expect.any(Number) }
    ]);
  } finally {
    releaseChild();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
