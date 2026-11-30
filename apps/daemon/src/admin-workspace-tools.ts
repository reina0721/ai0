import { invokeWorkspaceTool, workspaceTools } from "./workspace-tool-dispatch.js";
import { AgentToolCallSchema, SuspendedTurnRecoveryContextSchema, sameAgentToolScope } from "@kernelbrand/protocol";
import { readInstanceArchiveConfig } from "@kernelbrand/storage";
import { bodyOf, selected, targetMode, type DaemonAdminHandlers } from "./admin-handler-context.js";

// Only operations with an explicit Owner control in the developer workspace are exposed.
const operations = new Set([
  "workspace.lsp_definition",
  "workspace.lsp_references",
  "workspace.lsp_hover",
  "workspace.lsp_diagnostics",
  "workspace.terminal_start",
  "workspace.terminal_read",
  "workspace.terminal_input",
  "workspace.terminal_resize",
  "workspace.terminal_close",
  "workspace.terminal_preview_changes",
  "workspace.preview_changes",
  "workspace.apply_changes",
  "workspace.git_status_diff"
]);

async function invokeTool(...args: Parameters<typeof invokeWorkspaceTool>) {
  try {
    return { value: await invokeWorkspaceTool(...args) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: message === "WORKSPACE_TOOL_UNAVAILABLE" ? 404 : 409, body: { error: message } };
  }
}
export function createWorkspaceAdminHandlers(): DaemonAdminHandlers {
  return {
    "workspace.developerTools": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      if (!runtime.hasActiveInstance) return { status: 409, body: { error: "NO_ACTIVE_INSTANCE" } };
      const instanceId = readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id;
      if (
        request.method !== "GET" &&
        (body.instanceId !== instanceId ||
          typeof body.clientId !== "string" ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(body.clientId))
      ) {
        return { status: 409, body: { error: "WORKSPACE_SESSION_CHANGED" } };
      }
      const target = targetMode(context.target_instance);
      const { agent, extensions: host } = selected(runtime, context.target_instance);
      const tools = workspaceTools(host)?.implementation.tools.filter((t) => operations.has(t.name)) ?? [];
      if (request.method === "GET") return { instanceId, tools: tools.map((t) => t.name) };
      const tool = tools.find((t) => t.name === body.tool);
      if (!tool) return { status: 404, body: { error: "WORKSPACE_TOOL_UNAVAILABLE" } };
      if (tool.name === "workspace.apply_changes" && body.confirmed !== true)
        return { status: 400, body: { error: "CONFIRM_CHANGE_SET" } };
      const signal = AbortSignal.any([
        runtime.targetSignal(target),
        ...(request.signal ? [request.signal] : [])
      ]);
      return invokeTool(
        host,
        tool.name,
        body.input,
        agent.createToolScope({
          principalId: "owner:local",
          principalTrust: "owner_verified",
          audience: "only_owner",
          sessionId: "console:workspace:" + body.clientId
        }),
        signal
      );
    },
    "workspace.approvalChanges": async (runtime, request, context) => {
      const { storage, agent, extensions } = selected(runtime, context.target_instance);
      if (request.query?.instanceId !== readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id)
        return { status: 409, body: { error: "WORKSPACE_SESSION_CHANGED" } };
      const json = storage.getSuspendedTurnCheckpointJson(context.params.checkpointId ?? "");
      if (!json) return { status: 404, body: { error: "APPROVAL_NOT_FOUND" } };
      const checkpoint = JSON.parse(json);
      const recovery = SuspendedTurnRecoveryContextSchema.safeParse(checkpoint.recoveryContext);
      const call = AgentToolCallSchema.safeParse(checkpoint.blockedCall);
      if (!recovery.success || !call.success || call.data.name !== "workspace.apply_changes")
        return { status: 404, body: { error: "NO_PENDING_WORKSPACE_CHANGE" } };
      const scope = recovery.data.toolScope;
      const { principalId, principalTrust, audienceScope: audience } = recovery.data.observation;
      if (
        !scope ||
        audience !== "only_owner" ||
        principalTrust !== "owner_verified" ||
        !sameAgentToolScope(
          scope,
          agent.createToolScope({ principalId, principalTrust, audience, sessionId: recovery.data.sessionId })
        )
      ) {
        return { status: 403, body: { error: "WORKSPACE_SCOPE_UNAVAILABLE" } };
      }
      const signal = AbortSignal.any([
        runtime.targetSignal(targetMode(context.target_instance)),
        ...(request.signal ? [request.signal] : [])
      ]);
      return invokeTool(extensions, "workspace.inspect_changes", call.data.input, scope, signal);
    }
  };
}
