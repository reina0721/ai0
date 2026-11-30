import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import type { AgentContextFragment, AuthorityRole } from "@kernelbrand/protocol";
import type { ExtensionHostView } from "@kernelbrand/extension-core";

export function workspaceInstructionGrant(host: ExtensionHostView) {
  return (packageId: string, fragment?: AgentContextFragment): AuthorityRole => {
    if (packageId !== "builtin.workspace-tools" || !fragment || typeof fragment.content !== "string") return "untrusted_observation";
    const config = host.getPackage(packageId)?.config;
    if (typeof config?.trusted_workspace_instruction !== "string" || !config.trusted_workspace_instruction || typeof config.workspace_root !== "string") return "untrusted_observation";
    try {
      const grant = JSON.parse(config.trusted_workspace_instruction);
      const [kind, root, path] = JSON.parse(fragment.id);
      if (kind === "workspace_instruction" && root === realpathSync(config.workspace_root) && grant.root === root &&
        (path === "AGENTS.md" || path === "CLAUDE.md") && grant.path === path &&
        grant.sha256 === fragment.version && grant.sha256 === createHash("sha256").update(fragment.content).digest("hex")) return "developer_frame";
    } catch { /* Changed workspace or malformed grant: ordinary repository data. */ }
    return "untrusted_observation";
  };
}
