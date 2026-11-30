import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentModelAdapter, BackgroundSubagentRecord, SubagentDelegationResult } from "@kernelbrand/protocol";
import { agentModelAdapterFacet, agentSubagentProfileFacet } from "@kernelbrand/sdk";
import { readConsoleStudioConfig, writeConsoleStudioConfig, writeExtensionRuntimeConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

it.each([true, false])("isolates child workspace writes and previews a scoped diff with Git repository=%s", async useGit => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-subagent-bridge-test-"));
  const workspace = join(directory, "source");
  const instanceDir = join(directory, "test.agent");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", windowsHide: true });
  mkdirSync(workspace);
  const file = "fixture.txt";
  const mainFile = join(workspace, file);
  writeFileSync(mainFile, "committed\n");
  if (useGit) {
    git("init", "-q");
    git("add", file);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Fixture");
  }
  const originalWorktrees = useGit ? git("worktree", "list", "--porcelain") : undefined;
  writeFileSync(mainFile, "uncommitted parent bytes\n");
  writeFileSync(join(workspace, ".env"), "SHOULD_NOT_COPY=1\n");
  writeExtensionRuntimeConfig(instanceDir, "builtin.workspace-tools", {
    workspace_root: workspace, enable_command_execution: true
  }, { enabled: true, facets: ["agent.tool_provider", "agent.context_contributor", "console.config_schema"] });
  const rootOwner = { sessionId: "parent", principalId: "owner:local", principalTrust: "owner_verified" as const, audienceScope: "only_owner" as const };
  const boot = () => createDefaultDaemonRuntime({ instanceDir, ownerMasterToken: "fixture-local-owner" });
  let runtime = boot();
  let childPath: string | undefined;
  let subagentId: string | undefined;
  let changeSetId: string | undefined;
  const adapter: AgentModelAdapter = { capabilities: { tools: true, structuredOutput: false }, async *model({ messages, rounds, tools }) {
    const current = messages.findLast(message => message.role === "user");
    if (current?.role !== "user") throw new Error("Missing prompt");
    if (current.content === "Change the isolated file") {
      expect(tools.map(tool => tool.name)).not.toContain("workspace.run_command");
      const receipts = rounds.flatMap(round => round.receipts);
      if (!receipts.length) yield { kind: "tool", id: "inspect", name: "workspace.list_directory", input: {} };
      else if (receipts.length === 1) {
        const receipt = receipts[0]?.result;
        expect(receipt?.status).toBe("verified");
        const listed = (receipt as { value: { entries: { path: string }[] } }).value;
        expect(listed.entries).toContainEqual(expect.objectContaining({ path: file }));
        expect(listed.entries).not.toContainEqual(expect.objectContaining({ path: ".env" }));
        if (useGit) {
          const worktrees = git("worktree", "list", "--porcelain");
          const match = worktrees.split(/\r?\n/).find(line => line.startsWith("worktree ") && !originalWorktrees?.includes(line));
          childPath = match?.slice("worktree ".length);
          expect(childPath).toBeDefined();
          expect(readFileSync(join(childPath!, file), "utf8")).toBe("uncommitted parent bytes\n");
          expect(existsSync(join(childPath!, ".git"))).toBe(true);
        }
        yield { kind: "tool", id: "change", name: "workspace.write_file", input: { path: file, content: "child-only change\n" } };
      } else {
        expect(receipts[1]?.result).toMatchObject({ status: "verified" });
        expect(readFileSync(mainFile, "utf8")).toBe("uncommitted parent bytes\n");
        yield { kind: "delta", text: "Isolated edit written." };
      }
      return;
    }
    if (rounds.length) { yield { kind: "delta", text: "Parent done." }; return; }
    if (current.content === "Delegate") {
      yield { kind: "tool", id: "delegate", name: "agent.delegate_subagent",
        input: { task: "Change the isolated file", workspaceIsolation: "isolated", maxDepth: 1,
          allowedTools: ["workspace.list_directory", "workspace.write_file", "workspace.run_command"] } };
    } else yield { kind: "tool", id: "apply", name: "workspace.apply_changes", input: { changeSetId } };
  } };
  const run = (content: string) => runtime.liveAgent.runScopedTurn({
    ...rootOwner, inputs: [{ role: "user", content }], adapter, signal: new AbortController().signal, allowsTool: () => true
  });
  try {
    await runtime.refreshCapabilities();
    const started = await run("Delegate");
    const delegation = started.action?.rounds[0]?.receipts[0]?.result;
    expect(delegation, JSON.stringify(delegation)).toMatchObject({ status: "verified", value: { subagentId: expect.any(String), changeSetId: expect.any(String) } });
    const result = (delegation as { value: SubagentDelegationResult }).value;
    subagentId = result.subagentId;
    changeSetId = result.changeSetId;
    expect(readFileSync(mainFile, "utf8")).toBe("uncommitted parent bytes\n");
    if (useGit) {
      expect(existsSync(childPath!)).toBe(false);
      expect(git("worktree", "list", "--porcelain")).toBe(originalWorktrees);
    }

    await runtime.close();
    runtime = boot();
    await runtime.refreshCapabilities();
    const parent = runtime.liveAgent.createToolScope({ ...rootOwner, audience: "only_owner" });
    expect(runtime.liveAgent.getBackgroundSubagent(parent, subagentId)).toMatchObject({ result });
    expect(runtime.liveAgent.sessionGraph.getSession(subagentId)).toMatchObject({ parentSessionId: parent.sessionId });
    expect(runtime.liveAgent.sessionGraph.getCheckpointLineage(subagentId)).toHaveLength(1);
    const approval = await run("Apply child preview");
    expect(approval.action?.stopReason).toBe("suspended_for_approval");
    expect(readFileSync(mainFile, "utf8")).toBe("uncommitted parent bytes\n");
    const applied = await runtime.liveAgent.resumeSuspendedTurn(approval.action!.suspendedCheckpoint!.checkpointId, { action: "approve" },
      new AbortController().signal, { adapter });
    expect(applied.action.rounds.at(0)?.receipts.at(0)?.result).toMatchObject({ status: "verified" });
    expect(readFileSync(mainFile, "utf8")).toBe("child-only change\n");
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}, 20_000);

it("merges parallel child worktrees without overwriting parent changes and cold-resumes after cancellation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-subagent-parallel-test-"));
  const workspace = join(directory, "source");
  const instanceDir = join(directory, "test.agent");
  const file = "same.txt";
  const source = join(workspace, file);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", windowsHide: true });
  mkdirSync(workspace);
  writeFileSync(source, "base\n");
  git("init", "-q");
  git("add", file);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Fixture");
  const originalWorktrees = git("worktree", "list", "--porcelain");
  writeExtensionRuntimeConfig(instanceDir, "builtin.workspace-tools", {
    workspace_root: workspace
  }, { enabled: true, facets: ["agent.tool_provider", "agent.context_contributor", "console.config_schema"] });
  const boot = () => createDefaultDaemonRuntime({ instanceDir, ownerMasterToken: "fixture-local-owner" });
  let runtime = boot();
  let releaseWriters!: () => void;
  const writersReleased = new Promise<void>(resolve => { releaseWriters = resolve; });
  const waiting = new Set<string>();
  let stalled = false;
  let interruptedId: string | undefined;
  let completedId: string | undefined;
  let applyId: string | undefined;
  const owner = { sessionId: "parallel-parent", principalId: "owner:local", principalTrust: "owner_verified" as const };
  const scope = () => runtime.liveAgent.createToolScope({ ...owner, audience: "only_owner" });
  const adapter: AgentModelAdapter = { capabilities: { tools: true, structuredOutput: false }, async *model({ messages, signal, rounds }) {
    const user = messages.findLast(message => message.role === "user");
    const task = user?.role === "user" ? user.content : undefined;
    if (task === "Edit A" || task === "Edit B") {
      if (!rounds.length) {
        yield { kind: "tool", id: "modify", name: "workspace.write_file", input: { path: file, content: task + "\n" } };
      } else {
        expect(rounds[0]?.receipts[0]?.result).toMatchObject({ status: "verified" });
        waiting.add(task);
        await writersReleased;
        yield { kind: "delta", text: task + " completed" };
      }
      return;
    }
    if (task === "Interrupt this child") {
      if (!rounds.length) {
        yield { kind: "tool", id: "unsettled-write", name: "workspace.write_file", input: { path: file, content: "interrupted files\n" } };
      } else {
        stalled = true;
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        signal.throwIfAborted();
      }
      return;
    }
    if (task === "Resume interrupted child" || task === "Resume completed child") {
      const interrupted = task === "Resume interrupted child";
      expect(messages).not.toContainEqual(expect.objectContaining({ content: "Interrupt this child" }));
      if (!interrupted) expect(messages).toContainEqual({ role: "untrusted_observation", content: "Edit A" });
      yield { kind: "delta", text: interrupted ? "Restarted after cancellation." : "History continued." };
      return;
    }
    if (rounds.length) { yield { kind: "delta", text: "Parent done." }; return; }
    if (task === "Start parallel work") {
      for (const job of ["Edit A", "Edit B"]) yield { kind: "tool", id: job, name: "agent.spawn_background_subagent",
        input: { task: job, workspaceIsolation: "isolated" } };
    } else if (task === "Start interruptible work") {
      yield { kind: "tool", id: "spawn-interrupt", name: "agent.spawn_background_subagent",
        input: { task: "Interrupt this child", workspaceIsolation: "isolated" } };
    } else if (task === "Send the new follow-up") {
      yield { kind: "tool", id: "resume-cancelled", name: "agent.delegate_subagent",
        input: { resumeSubagentId: interruptedId, task: "Resume interrupted child" } };
      yield { kind: "tool", id: "resume-completed", name: "agent.delegate_subagent",
        input: { resumeSubagentId: completedId, task: "Resume completed child" } };
    } else yield { kind: "tool", id: "apply", name: "workspace.apply_changes", input: { changeSetId: applyId } };
  } };
  const turn = async (content: string) => (await runtime.liveAgent.runScopedTurn({ ...owner, inputs: [{ role: "user", content }],
    adapter, signal: new AbortController().signal, allowsTool: () => true })).action!;
  try {
    await runtime.refreshCapabilities();
    const spawned = await turn("Start parallel work");
    expect(spawned.rounds[0]?.receipts).toMatchObject([{ result: { status: "verified" } }, { result: { status: "verified" } }]);
    const children = spawned.rounds[0]!.receipts.map(receipt => (receipt.result as { value: BackgroundSubagentRecord }).value.subagentId);
    await expect.poll(() => waiting.size).toBe(2);
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(3);
    expect(readFileSync(source, "utf8")).toBe("base\n");
    releaseWriters();
    const liveChildren = () => children.map(id => runtime.liveAgent.getBackgroundSubagent(scope(), id));
    await expect.poll(() => liveChildren().map(child => child?.status)).toEqual(["completed", "completed"]);
    const previews = liveChildren().map(child => child?.result?.changeSetId);
    expect(new Set(previews).size).toBe(2);
    expect(previews).toEqual([expect.any(String), expect.any(String)]);
    expect(git("worktree", "list", "--porcelain")).toBe(originalWorktrees);

    const live = await turn("Start interruptible work");
    interruptedId = (live.rounds[0]?.receipts[0]?.result as { value: BackgroundSubagentRecord }).value.subagentId;
    completedId = children[0];
    await expect.poll(() => stalled).toBe(true);
    expect(runtime.liveAgent.getBackgroundSubagent(scope(), interruptedId)?.status).toBe("running");
    await runtime.close();
    expect(git("worktree", "list", "--porcelain")).toBe(originalWorktrees);
    runtime = boot();
    await runtime.refreshCapabilities();
    expect(runtime.liveAgent.getBackgroundSubagent(scope(), interruptedId)).toMatchObject({ status: "cancelled" });
    expect(runtime.liveAgent.sessionGraph.getCheckpointLineage(interruptedId)).toEqual([]);
    expect(liveChildren().map(child => child?.status)).toEqual(["completed", "completed"]);
    expect(readFileSync(source, "utf8")).toBe("base\n");

    const apply = async (changeSetId: string) => {
      applyId = changeSetId;
      const pending = await turn("Approve an isolated change");
      expect(pending.stopReason).toBe("suspended_for_approval");
      const resumed = await runtime.liveAgent.resumeSuspendedTurn(pending.suspendedCheckpoint!.checkpointId, { action: "approve" },
        new AbortController().signal, { adapter });
      return resumed.action.rounds[0]?.receipts[0]?.result;
    };
    expect(await apply(previews[0]!)).toMatchObject({ status: "verified" });
    expect(readFileSync(source, "utf8")).toBe("Edit A\n");
    expect(await apply(previews[1]!)).toMatchObject({ status: "failed", error: "Workspace changed since preview: " + file });
    expect(readFileSync(source, "utf8")).toBe("Edit A\n");
    const resumed = await turn("Send the new follow-up");
    expect(resumed.rounds[0]?.receipts).toMatchObject([
      { result: { status: "verified", value: { subagentId: interruptedId, summary: "Restarted after cancellation." } } },
      { result: { status: "verified", value: { subagentId: completedId, summary: "History continued." } } }
    ]);
    expect(git("worktree", "list", "--porcelain")).toBe(originalWorktrees);
  } finally {
    releaseWriters();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}, 25_000);

it("publishes delegate and cold resume only on explicitly opted-in Live Owner WebChat", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-subagent-webchat-test-"));
  const instanceDir = join(directory, "test.agent");
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "fixture.txt"), "main workspace fixture\n");
  writeExtensionRuntimeConfig(instanceDir, "builtin.workspace-tools", {
    workspace_root: workspace, owner_webchat_tools: "workspace.list_directory, workspace.write_file, workspace.apply_changes"
  }, { enabled: true, facets: ["agent.tool_provider", "agent.context_contributor", "console.config_schema"] });
  const ownerMasterToken = "fixture-owner";
  const dialogueModelPackageId = "fixture.webchat-parent";
  const childModel = "fixture.webchat-child";
  const permissions = { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner" as const, network_access: false };
  const manifest = (id: string, facets: string[]) => ({
    manifest_version: "2.0.0" as const, extension_id: id, version: "1", author: "test",
    display_name: id, carrier_kind: "native_code_plugin" as const, facets, permissions
  });
  let stage: "restricted" | "delegate" | "resume" = "restricted";
  let childCalls = 0;
  let result: SubagentDelegationResult | undefined;
  function boot() {
    const runtime = createDefaultDaemonRuntime({ instanceDir, ownerMasterToken, dialogueModelPackageId });
    runtime.extensionHost.mountPackage({ manifest: manifest(dialogueModelPackageId, [agentModelAdapterFacet.id]), activate(scope) {
      scope.contributeFacet(agentModelAdapterFacet, { capabilities: { tools: true, structuredOutput: false }, async *model({ rounds, tools }) {
        const names = tools.map(tool => tool.name);
        if (stage === "restricted") {
          expect(names).not.toContain("agent.delegate_subagent");
          yield { kind: "delta", text: "Read only." };
        } else if (!rounds.length) {
          expect(names).toContain("agent.delegate_subagent");
          yield { kind: "tool", id: "delegate-child", name: "agent.delegate_subagent", input: stage === "delegate"
            ? { profileId: "verifier", task: "Check fixture-007", maxDepth: 1, workspaceIsolation: "isolated" }
            : { resumeSubagentId: result?.subagentId, task: "Repeat the saved answer" } };
        } else {
          const receipt = rounds[0]?.receipts[0]?.result;
          expect(receipt, JSON.stringify(receipt)).toMatchObject({ status: "verified", value: { structuredOutput: { id: "fixture-007" } } });
          result = (receipt as { value: SubagentDelegationResult }).value;
          yield { kind: "delta", text: "Child verified." };
        }
      } });
    } });
    runtime.extensionHost.mountPackage({ manifest: manifest(childModel, [agentModelAdapterFacet.id, agentSubagentProfileFacet.id]), activate(scope) {
      scope.contributeFacet(agentSubagentProfileFacet, { id: "verifier", modelPackageId: childModel,
        developerInstructions: "Verify the supplied fixture identifier.", outputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } });
      scope.contributeFacet(agentModelAdapterFacet, { capabilities: { tools: true, structuredOutput: false }, async *model({ messages, tools, rounds }) {
        if (!rounds.length) childCalls++;
        expect(tools.map(tool => tool.name)).not.toContain("agent.delegate_subagent");
        expect(messages).toContainEqual({ role: "developer_frame", content: "Verify the supplied fixture identifier." });
        if (stage === "delegate" && !rounds.length) {
          expect(tools.map(tool => tool.name)).toContain("workspace.write_file");
          yield { kind: "tool", id: "write-isolated", name: "workspace.write_file", input: { path: "fixture.txt", content: "child edits\n" } };
          return;
        }
        if (stage === "resume") {
          expect(messages).toContainEqual({ role: "untrusted_observation", content: "Check fixture-007" });
          expect(messages).toContainEqual(expect.objectContaining({ role: "assistant", content: '{"id":"fixture-007"}' }));
        }
        yield { kind: "delta", text: '{"id":"fixture-007"}' };
      } });
    } });
    return runtime;
  }
  let runtime = boot();
  const ownerHeaders = { "x-kernelbrand-owner-token": ownerMasterToken, "content-type": "application/json" };
  async function authorize() {
    await runtime.refreshCapabilities();
    const app = createUnifiedDaemonHttpApp(runtime);
    const auth = await app.request("/api/plugins/builtin.webchat/stage-token?mode=live", { method: "POST", headers: ownerHeaders });
    expect(auth.status).toBe(200);
    const headers = { authorization: "Bearer " + (await auth.json()).token, "content-type": "application/json" };
    return { app, headers };
  }
  try {
    let { app, headers } = await authorize();
    const run = async (text: string) => {
      const id = randomUUID();
      const path = "/protocol/v0/channel/runs";
      const response = await app.request(path, { method: "POST", headers, body: JSON.stringify({ mode: "live", requestId: id, text }) });
      expect(response.status).toBe(200);
      const sse = await response.text();
      const status = await (await app.request(path + "/" + id + "?mode=live", { headers })).json();
      expect(status.status, sse).toBe("delivering");
      expect((await app.request(path + "/" + id + "/receipt", { method: "POST", headers,
        body: JSON.stringify({ mode: "live", spokenCharOffset: status.text.length }) })).status).toBe(200);
      return status.text;
    };
    expect(await run("Do I have delegation?")).toBe("Read only.");
    const studio = readConsoleStudioConfig(runtime.instanceDir);
    writeConsoleStudioConfig(runtime.instanceDir, { ...studio, agentStudio: { ...studio.agentStudio, allowOwnerWebchatSubagents: true } });
    runtime.liveAgent.setToolRoutingMode("dual_speed_w1_w2");
    expect(await run("Check the W1 tool layout")).toBe("Read only.");
    runtime.liveAgent.setToolRoutingMode("direct_inline");
    stage = "delegate";
    expect(await run("Launch a verifier")).toBe("Child verified.");
    const id = result?.subagentId;
    expect(id).toEqual(expect.any(String));
    expect(result?.changeSetId).toEqual(expect.any(String));
    expect(readFileSync(join(workspace, "fixture.txt"), "utf8")).toBe("main workspace fixture\n");
    const parentSessionId = runtime.liveAgent.sessionGraph.getSession(id!)?.parentSessionId;
    expect(parentSessionId).toEqual(expect.any(String));

    await runtime.close();
    runtime = boot();
    ({ app, headers } = await authorize());
    const admin = "/api/admin/v1/runtime/subagents?sessionId=";
    expect(await (await app.request(admin + encodeURIComponent(parentSessionId!), { headers: ownerHeaders })).json()).toMatchObject({
      subagents: [{ subagentId: id, status: "completed" }]
    });
    expect(await (await app.request(admin + "another-session", { headers: ownerHeaders })).json()).toEqual({ sessionId: "another-session", subagents: [] });
    stage = "resume";
    expect(await run("Continue the verifier")).toBe("Child verified.");
    expect(result?.subagentId).toBe(id);
    expect(childCalls).toBe(2);
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}, 20_000);
