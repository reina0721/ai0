import { agentToolProviderFacet, consoleConfigSchemaFacet, defineExtensionPackage, perceptionSourceFacet } from "@ai0/sdk";
import { resolveConfiguredWorkspaceRoot } from "./sandbox-path.js";
import type { AgentToolDefinition, Ai0ExtensionManifest } from "@ai0/protocol";
import rawManifest from "../ai0.extension.json" with { type: "json" };
import { createReadTools } from "./read-tools.js";
import { createGitTool } from "./git-tool.js";
import { createWriteTools } from "./write-tools.js";
import { createCommandTool } from "./command-tool.js";
import { createWorkspaceObserver } from "./workspace-observer.js";
import { createChangeSetTools, WorkspaceChangeSets } from "./change-set-tools.js";
import { createTerminalTools } from "./terminal-tools.js";
import { WorkspaceTerminalSessions } from "./terminal-sessions.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";
import { createLspTools } from "./lsp-tools.js";
import type { WorkspaceDockerConfig } from "./docker-terminal.js";

export { resolveConfiguredWorkspaceRoot, resolveSandboxedWorkspacePath, WorkspaceSandboxError } from "./sandbox-path.js";

export interface WorkspaceToolsConfig extends WorkspaceDockerConfig {
  readonly workspace_root?: string;
  readonly max_read_bytes?: number;
  readonly enable_write_edit?: boolean;
  readonly enable_command_execution?: boolean;
  readonly command_timeout_ms?: number;
  readonly watch_workspace_changes?: boolean;
}

export function createWorkspaceToolDefinitions(config: WorkspaceToolsConfig, onDispose?: (dispose: () => void | Promise<void>) => void): AgentToolDefinition[] {
  const workspaceRoot = resolveConfiguredWorkspaceRoot(config.workspace_root);
  if (!workspaceRoot) return [];

  const maxReadBytes = Math.max(1024, Math.min(1_048_576, Number(config.max_read_bytes ?? 65_536)));
  const enableWriteEdit = config.enable_write_edit !== false;
  const enableCommand = config.enable_command_execution === true;
  const defaultTimeoutMs = Math.max(500, Math.min(300_000, Number(config.command_timeout_ms ?? 15_000)));
  const transaction = new WorkspaceTransaction(workspaceRoot);
  const changeSets = enableWriteEdit ? new WorkspaceChangeSets(workspaceRoot, transaction) : undefined;
  const terminals = enableCommand ? new WorkspaceTerminalSessions(workspaceRoot, config, changeSets) : undefined;
  if (changeSets) {
    try { transaction.recover(); } catch {
      // A conflicting recovery remains available to the next write attempt for an exact path report.
    }
  }
  if (terminals) onDispose?.(() => terminals.dispose());

  return [
    ...createReadTools(workspaceRoot, maxReadBytes),
    createGitTool(workspaceRoot, maxReadBytes),
    ...createLspTools(workspaceRoot, onDispose),
    ...(changeSets ? [...createWriteTools(workspaceRoot, transaction), ...createChangeSetTools(changeSets)] : []),
    ...(terminals ? [createCommandTool(workspaceRoot, defaultTimeoutMs), ...createTerminalTools(terminals, enableWriteEdit)] : [])
  ];
}

const typedManifest = rawManifest as unknown as Omit<Ai0ExtensionManifest, "manifest_version">;

export const workspaceToolsPackage = defineExtensionPackage({
  manifest: typedManifest,
  activate(scope, rawConfig) {
    const config = (rawConfig ?? {}) as WorkspaceToolsConfig;
    scope.contributeFacet(consoleConfigSchemaFacet, {
      fields: typedManifest.console_contributions?.config_fields ?? []
    });

    const tools = createWorkspaceToolDefinitions(config, dispose => scope.onDispose(dispose));
    if (tools.length > 0) {
      scope.contributeFacet(agentToolProviderFacet, { tools });
    }

    const workspaceRoot = resolveConfiguredWorkspaceRoot(config.workspace_root);
    if (workspaceRoot && config.watch_workspace_changes === true) {
      scope.contributeFacet(perceptionSourceFacet, createWorkspaceObserver(workspaceRoot));
    }
  }
});

export default workspaceToolsPackage;
