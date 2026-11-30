import type { AgentToolDefinition } from "@kernelbrand/protocol";
import { zodValueSchema } from "@kernelbrand/sdk";
import { z } from "zod";
import { buildWorkspaceChangePlan, readWorkspaceImage, resolveWorkspaceMutationPath, type WorkspaceChange } from "./workspace-change-plan.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";

const path = z.string().min(1);
const text = { type: "string" };
const editSchema = z.object({ target: z.string().min(1), replacement: z.string() });
const editProperties = { target: text, replacement: text };
const outputProperties = { path: text, bytesWritten: { type: "integer" }, sha256: text };
const output = z.object({ path, bytesWritten: z.number().int().nonnegative(), sha256: z.string() });

interface SingleFileTool<Input extends { path: string }> {
  name: string;
  description: string;
  schema: z.ZodType<Input, z.ZodTypeDef, unknown>;
  properties: Record<string, unknown>;
  build: (input: Input, fileExists: boolean) => WorkspaceChange;
  appliedEdits?: (input: Input) => number;
}

export function createWriteTools(workspaceRoot: string, transaction: WorkspaceTransaction): AgentToolDefinition[] {
  function tool<Input extends { path: string }>(spec: SingleFileTool<Input>): AgentToolDefinition {
    const resultProperties = {
      ...outputProperties,
      ...(spec.appliedEdits ? { appliedEdits: { type: "integer" } } : {})
    };
    return {
      name: spec.name,
      description: spec.description,
      capabilityRisk: "low_read_and_scoped_write",
      inputSchema: zodValueSchema(spec.schema, {
        type: "object", required: Object.keys(spec.properties), properties: spec.properties, additionalProperties: false
      }),
      resultSchema: zodValueSchema(
        spec.appliedEdits ? output.extend({ appliedEdits: z.number().int().positive() }) : output,
        { type: "object", required: Object.keys(resultProperties), properties: resultProperties }
      ),
      execute(call, signal) {
        signal.throwIfAborted();
        try {
          const input = spec.schema.parse(call.input);
          transaction.recover();
          const { relativePosixPath } = resolveWorkspaceMutationPath(workspaceRoot, input.path);
          const existing = spec.name === "workspace.write_file" && Boolean(readWorkspaceImage(workspaceRoot, relativePosixPath));
          const plan = buildWorkspaceChangePlan(workspaceRoot, [spec.build(input, existing)], undefined, false);
          const operation = plan.operations[0]!;
          transaction.commit(plan.operations, signal);
          return {
            status: "verified",
            value: {
              path: operation.path, bytesWritten: Buffer.byteLength(operation.after!.content), sha256: operation.after!.sha256,
              ...(spec.appliedEdits ? { appliedEdits: spec.appliedEdits(input) } : {})
            }
          };
        } catch (error) {
          signal.throwIfAborted();
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: value => value
    };
  }

  return [
    tool({
      name: "workspace.write_file",
      description: "Atomically create or overwrite a UTF-8 file inside the configured workspace.",
      schema: z.object({ path, content: z.string() }),
      properties: { path: text, content: text },
      build: ({ path, content }, exists) => ({ kind: exists ? "modify" : "create", path, content })
    }),
    tool({
      name: "workspace.edit_file",
      description: "Replace one unique, exact target text block in an existing UTF-8 workspace file.",
      schema: editSchema.extend({ path }),
      properties: { path: text, ...editProperties },
      build: ({ path, target, replacement }) => ({ kind: "modify", path, edits: [{ target, replacement }] })
    }),
    tool({
      name: "workspace.apply_patch",
      description: "Apply multiple exact target/replacement hunks as one change to a UTF-8 workspace file.",
      schema: z.object({ path, edits: z.array(editSchema).min(1).max(30) }),
      properties: {
        path: text,
        edits: {
          type: "array",
          items: { type: "object", required: ["target", "replacement"], properties: editProperties }
        }
      },
      build: ({ path, edits }) => ({ kind: "modify", path, edits }),
      appliedEdits: ({ edits }) => edits.length
    })
  ];
}
