import { randomUUID } from "node:crypto";
import { agentToolProviderFacet, type ExtensionCoreHost } from "@kernelbrand/sdk";
import type { AgentToolScope } from "@kernelbrand/protocol";

export function workspaceTools(host: ExtensionCoreHost) {
  return host
    .listFacets(agentToolProviderFacet)
    .find(
      (e) =>
        e.packageId === "builtin.workspace-tools" &&
        host.allowsAudienceScope(e.packageId, "only_owner", e.facetId)
    );
}

export async function invokeWorkspaceTool(
  host: ExtensionCoreHost,
  name: unknown,
  rawInput: unknown,
  scope: AgentToolScope,
  lifetime: AbortSignal
) {
  const entry = workspaceTools(host);
  const tool = entry?.implementation.tools.find((t) => t.name === name);
  if (!entry || !tool) throw new Error("WORKSPACE_TOOL_UNAVAILABLE");
  const lease = host.leaseFacet(entry);
  try {
    const runId = randomUUID(),
      callId = randomUUID();
    const signal = AbortSignal.any([lease.signal, lifetime]);
    signal.throwIfAborted();
    const input = tool.inputSchema.parse(rawInput);
    const result = await tool.execute({ kind: "tool", name: tool.name, id: callId, input }, signal, {
      audience: scope.audience,
      activeTurnTaint: "trusted_owner",
      runId,
      callId,
      scope
    });
    signal.throwIfAborted();
    if (result.status === "failed") throw new Error(result.error);
    return tool.project(tool.resultSchema.parse(result.value));
  } finally {
    lease.dispose();
  }
}
