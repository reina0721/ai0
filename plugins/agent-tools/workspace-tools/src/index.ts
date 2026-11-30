import { agentContextContributorFacet, agentToolProviderFacet, consoleConfigSchemaFacet, defineExtensionPackage, perceptionSourceFacet } from "@kernelbrand/sdk";
import { resolveConfiguredWorkspaceRoot } from "./sandbox-path.js";
import { sameAgentToolScope, type AgentToolDefinition, type AgentToolScope, type KernelBrandExtensionManifest } from "@kernelbrand/protocol";
import rawManifest from "../kernelbrand.extension.json" with { type: "json" };
import { WorkspaceInstructions } from "./workspace-instructions.js";
import { createMediaTool } from "./read-media.js";
import { createReadTools } from "./read-tools.js";
import { workspaceEvidence } from "./file-mentions.js";
import { createGitHistoryTools } from "./git-history.js";
import { createGitTool } from "./git-tool.js";
import { createWriteTools } from "./write-tools.js";
import { createCommandTool } from "./command-tool.js";
import { createWorkspaceObserver } from "./workspace-observer.js";
import { createChangeSetTools, WorkspaceChangeSets } from "./change-set-tools.js";
import { createTerminalTools } from "./terminal-tools.js";
import { WorkspaceTerminalSessions } from "./terminal-sessions.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";
import { configuredLspAdapters, createLspTools } from "./lsp-tools.js";
import type { WorkspaceDockerConfig } from "./docker-terminal.js";
import { prepareSubagentWorkspace } from "./subagent-workspace.js";

export { resolveConfiguredWorkspaceRoot, resolveSandboxedWorkspacePath, WorkspaceSandboxError } from "./sandbox-path.js";

export interface WorkspaceToolsConfig extends WorkspaceDockerConfig {
  readonly workspace_root?: string;
  readonly max_read_bytes?: number;
  readonly enable_write_edit?: boolean;
  readonly enable_command_execution?: boolean;
  readonly command_timeout_ms?: number;
  readonly command_default_timeout_ms?: number;
  readonly lsp_servers_json?: string;
  readonly watch_workspace_changes?: boolean;
}

export function createWorkspaceToolDefinitions(config: WorkspaceToolsConfig, onDispose?: (dispose: () => void | Promise<void>) => void, instructions?: WorkspaceInstructions,
  onCloseScope?: (callback: (scope: AgentToolScope) => Promise<void>) => void): AgentToolDefinition[] {
  const workspaceRoot = resolveConfiguredWorkspaceRoot(config.workspace_root);
  if (!workspaceRoot) return [];

  const maxReadBytes = Math.max(1024, Math.min(1_048_576, Number(config.max_read_bytes ?? 65_536)));
  const enableWriteEdit = config.enable_write_edit !== false;
  const enableCommand = config.enable_command_execution === true;
  const maxCommandTimeoutMs = Math.max(500, Math.min(300_000, Number(config.command_timeout_ms ?? 300_000)));
  const defaultTimeoutMs = Math.max(500, Math.min(300_000, Number(config.command_default_timeout_ms ?? 15_000)));
  const transaction = new WorkspaceTransaction(workspaceRoot);
  const changeSets = enableWriteEdit ? new WorkspaceChangeSets(workspaceRoot, transaction) : undefined;
  const terminals = enableCommand ? new WorkspaceTerminalSessions(workspaceRoot, config, changeSets) : undefined;
  if (changeSets) {
    try { transaction.recover(); } catch {
      // A conflicting recovery remains available to the next write attempt for an exact path report.
    }
  }
  if (terminals) {
    onDispose?.(() => terminals.dispose());
    onCloseScope?.(owner => terminals.closeScope(owner));
  }

  return [
    ...createReadTools(workspaceRoot, maxReadBytes),
    createMediaTool(workspaceRoot),
    createGitTool(workspaceRoot, maxReadBytes),
    ...createGitHistoryTools(workspaceRoot, maxReadBytes),
    ...createLspTools(workspaceRoot, onDispose, configuredLspAdapters(config.lsp_servers_json), onCloseScope, changeSets),
    ...(changeSets ? [...createWriteTools(workspaceRoot, transaction), ...createChangeSetTools(changeSets)] : []),
    ...(terminals ? [
      createCommandTool(workspaceRoot, config, defaultTimeoutMs, maxCommandTimeoutMs, onDispose, changeSets, onCloseScope),
      ...createTerminalTools(terminals, enableWriteEdit)
    ] : [])
  ].map(tool => instructions?.wrap(tool, changeSets) ?? tool);
}

const typedManifest = rawManifest as unknown as Omit<KernelBrandExtensionManifest, "manifest_version">;

export const workspaceToolsPackage = defineExtensionPackage({
  manifest: typedManifest,
  activate(scope, rawConfig) {
    const config = (rawConfig ?? {}) as WorkspaceToolsConfig;
    scope.contributeFacet(consoleConfigSchemaFacet, {
      fields: typedManifest.console_contributions?.config_fields ?? []
    });

    const configuredRoot = resolveConfiguredWorkspaceRoot(config.workspace_root);
    const instructions = configuredRoot ? new WorkspaceInstructions(configuredRoot) : undefined;
    const isolates = new Map<string, {
      owner: AgentToolScope;
      root: string;
      tools: ReadonlyMap<string, AgentToolDefinition>;
      instructions: WorkspaceInstructions;
      dispose(): Promise<void>;
    }>();
    const isolationFor = (owner?: AgentToolScope) => {
      const isolated = owner && isolates.get(owner.sessionId);
      if (isolated && !sameAgentToolScope(isolated.owner, owner!)) throw new Error("WORKSPACE_ISOLATION_SCOPE_MISMATCH");
      return isolated;
    };
    if (instructions) {
      scope.contributeFacet(agentContextContributorFacet, {
        contribute: step => (isolationFor(step.scope)?.instructions ?? instructions).contribute(step),
        isCurrent: (item, owner, runId) => (isolationFor(owner)?.instructions ?? instructions).isCurrent(item, owner, runId),
        onRequest: (owner, runId) => (isolationFor(owner)?.instructions ?? instructions).onRequest(owner, runId),
        onIncluded: (item, owner, runId) => (isolationFor(owner)?.instructions ?? instructions).onIncluded(item, owner, runId)
      });
    }
    const cleanups: ((scope: AgentToolScope) => Promise<void>)[] = [];
    const tools = createWorkspaceToolDefinitions(config, dispose => scope.onDispose(dispose), instructions, callback => cleanups.push(callback));
    if (configuredRoot && tools.length > 0) {
      scope.onDispose(async () => { await Promise.all([...isolates.values()].map(entry => entry.dispose())); });
      const routedTools = tools.map(tool => ({
        ...tool,
        execute(call: Parameters<AgentToolDefinition["execute"]>[0], signal: AbortSignal, context?: Parameters<AgentToolDefinition["execute"]>[2]) {
          const isolated = isolationFor(context?.scope);
          if (!isolated) return tool.execute(call, signal, context);
          const admitted = isolated.tools.get(tool.name);
          return admitted ? admitted.execute(call, signal, context) : { status: "failed" as const, error: "WORKSPACE_TOOL_UNAVAILABLE_IN_ISOLATION" };
        }
      }));
      scope.contributeFacet(agentToolProviderFacet, {
        tools: routedTools,
        workspaceEvidence: owner => workspaceEvidence(isolationFor(owner)?.root ?? configuredRoot),
        async closeScope(owner) {
          await Promise.all(cleanups.map(close => close(owner)));
          await isolationFor(owner)?.dispose();
        },
        async isolateWorkspace({ parentScope, childScope, signal }) {
          if (config.enable_write_edit === false || isolates.has(childScope.sessionId)) throw new Error("SUBAGENT_WORKSPACE_ISOLATION_UNAVAILABLE");
          const parentRoot = isolationFor(parentScope)?.root ?? configuredRoot;
          const changes = new WorkspaceChangeSets(parentRoot, new WorkspaceTransaction(parentRoot));
          const workspace = await prepareSubagentWorkspace(parentRoot, parentScope, changes, signal);
          const disposers: (() => void | Promise<void>)[] = [];
          const dispose = async () => {
            try { await Promise.all(disposers.map(close => close())); }
            finally {
              isolates.delete(childScope.sessionId);
              await workspace.dispose();
            }
          };
          try {
            signal.throwIfAborted();
            const childInstructions = new WorkspaceInstructions(workspace.root);
            const childTools = createWorkspaceToolDefinitions({
              ...config, workspace_root: workspace.root, enable_command_execution: false
            }, close => disposers.push(close), childInstructions);
            isolates.set(childScope.sessionId, {
              owner: childScope, root: workspace.root, instructions: childInstructions, dispose,
              tools: new Map(childTools.map(tool => [tool.name, tool]))
            });
            return { preview: workspace.preview, dispose };
          } catch (error) {
            await dispose();
            throw error;
          }
        }
      });
    }

    const workspaceRoot = resolveConfiguredWorkspaceRoot(config.workspace_root);
    if (workspaceRoot && config.watch_workspace_changes === true) {
      scope.contributeFacet(perceptionSourceFacet, createWorkspaceObserver(workspaceRoot));
    }
  }
});

export default workspaceToolsPackage;
