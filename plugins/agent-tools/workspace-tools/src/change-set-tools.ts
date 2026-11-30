import type { AgentToolDefinition, AgentToolScope, WorkspaceChangePreview } from "@kernelbrand/protocol";
import { z } from "zod";
import { scopedWorkspaceTool } from "./scoped-workspace-tool.js";
import { buildWorkspaceChangePlan, WorkspaceChangesSchema, type WorkspaceChange } from "./workspace-change-plan.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";

export class WorkspaceChangeSets {
  constructor(private readonly root: string, private readonly transaction: WorkspaceTransaction) {}

  preview(scope: AgentToolScope, changes: WorkspaceChange[], expected?: ReadonlyMap<string, string | null>): WorkspaceChangePreview {
    const plan = buildWorkspaceChangePlan(this.root, changes, expected);
    return this.transaction.savePreview(scope, plan);
  }

  inspect(scope: AgentToolScope, changeSetId: string): WorkspaceChangePreview {
    return this.transaction.viewPreview(scope, changeSetId);
  }

  apply(scope: AgentToolScope, changeSetId: string, signal: AbortSignal) {
    return this.transaction.applyPreview(scope, changeSetId, signal);
  }
}

export function createChangeSetTools(changeSets: WorkspaceChangeSets): AgentToolDefinition[] {
  const handleSchema = z.object({ changeSetId: z.string().uuid() }).strict();
  const handleJsonSchema = {
    type: "object", required: ["changeSetId"], additionalProperties: false,
    properties: { changeSetId: { type: "string" } }
  };
  return [
    scopedWorkspaceTool({
      name: "workspace.preview_changes",
      description: "Preview one coordinated set of UTF-8 file edits. Paths are relative. Modify uses either content or unique exact target/replacement edits. A rename takes a destination and optional new content.",
      capabilityRisk: "read_only_safe",
      schema: z.object({ changes: WorkspaceChangesSchema }).strict(),
      jsonSchema: {
        type: "object", required: ["changes"], additionalProperties: false,
        properties: {
          changes: {
            type: "array", minItems: 1, maxItems: 64,
            items: {
              type: "object", required: ["kind", "path"], additionalProperties: false,
              properties: {
                kind: { type: "string", enum: ["create", "modify", "delete", "rename"] },
                path: { type: "string" }, to: { type: "string" }, content: { type: "string" },
                edits: {
                  type: "array",
                  items: {
                    type: "object", required: ["target", "replacement"], additionalProperties: false,
                    properties: { target: { type: "string" }, replacement: { type: "string" } }
                  }
                }
              }
            }
          }
        }
      },
      execute: ({ changes }, scope) => changeSets.preview(scope, changes)
    }),
    scopedWorkspaceTool({
      name: "workspace.inspect_changes",
      description: "Review a saved workspace change-set preview in the same session.",
      capabilityRisk: "read_only_safe",
      schema: handleSchema,
      jsonSchema: handleJsonSchema,
      execute: ({ changeSetId }, scope) => changeSets.inspect(scope, changeSetId)
    }),
    scopedWorkspaceTool({
      name: "workspace.apply_changes",
      description: "Apply a previously previewed workspace change set. Requires owner approval and succeeds only with matching baseline files.",
      capabilityRisk: "low_read_and_scoped_write",
      requiresApproval: true,
      schema: handleSchema,
      jsonSchema: handleJsonSchema,
      execute: ({ changeSetId }, scope, signal) => changeSets.apply(scope, changeSetId, signal)
    })
  ];
}
