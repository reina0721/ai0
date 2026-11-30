import type { AgentToolDefinition } from "@kernelbrand/protocol";
import { z } from "zod";
import { scopedWorkspaceTool } from "./scoped-workspace-tool.js";
import type { WorkspaceTerminalSessions } from "./terminal-sessions.js";

const text = { type: "string" };
const columns = z.number().int().min(2).max(500);
const rows = z.number().int().min(2).max(250);
const dimensions = {
  columns: { type: "integer", minimum: 2, maximum: 500 },
  rows: { type: "integer", minimum: 2, maximum: 250 }
};
const session = z.object({ sessionId: z.string().uuid() });
const sessionProps = { sessionId: text };
const mutationRisk = "high_side_effect_privileged";

export function createTerminalTools(sessions: WorkspaceTerminalSessions, canWriteBack: boolean): AgentToolDefinition[] {
  const tools: AgentToolDefinition[] = [
    scopedWorkspaceTool({
      name: "workspace.terminal_start",
      description: "Start a persistent, scoped host or network-isolated Docker terminal. Use pipe mode for separated stdout and stderr, or pty mode for interactive console and resize. The configured Docker image must already be present.",
      capabilityRisk: mutationRisk,
      requiresApproval: true,
      schema: z.object({
        backend: z.enum(["host", "docker"]), mode: z.enum(["pipe", "pty"]),
        cwd: z.string().min(1).max(1024).optional(), command: z.string().min(1).max(8192).optional(),
        columns: columns.optional(), rows: rows.optional()
      }).strict(),
      jsonSchema: {
        type: "object", required: ["backend", "mode"], additionalProperties: false,
        properties: {
          backend: { type: "string", enum: ["host", "docker"] },
          mode: { type: "string", enum: ["pipe", "pty"] },
          cwd: text, command: text, ...dimensions
        }
      },
      execute: (input, scope, signal) => sessions.start(scope, input, signal)
    }),
    scopedWorkspaceTool({
      name: "workspace.terminal_read",
      description: "Read retained terminal output after the supplied cursor. Advance to nextCursor when polling.",
      capabilityRisk: "read_only_safe",
      schema: session.extend({ cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0) }).strict(),
      jsonSchema: {
        type: "object", required: ["sessionId"], additionalProperties: false,
        properties: { ...sessionProps, cursor: { type: "integer", minimum: 0 } }
      },
      execute: (input, scope) => sessions.read(scope, input.sessionId, input.cursor)
    }),
    scopedWorkspaceTool({
      name: "workspace.terminal_input",
      description: "Send exact input characters to a running terminal in this session. Include a line terminator when submitting a command.",
      capabilityRisk: mutationRisk,
      requiresApproval: true,
      schema: session.extend({ text: z.string().min(1).max(16384) }).strict(),
      jsonSchema: {
        type: "object", required: ["sessionId", "text"], additionalProperties: false,
        properties: { ...sessionProps, text }
      },
      execute: (input, scope) => sessions.input(scope, input.sessionId, input.text)
    }),
    scopedWorkspaceTool({
      name: "workspace.terminal_resize",
      description: "Set the columns and rows of a running PTY terminal in this session.",
      capabilityRisk: "low_read_and_scoped_write",
      schema: session.extend({ columns, rows }).strict(),
      jsonSchema: {
        type: "object", required: ["sessionId", "columns", "rows"], additionalProperties: false,
        properties: { ...sessionProps, ...dimensions }
      },
      execute: (input, scope) => sessions.resize(scope, input.sessionId, input.columns, input.rows)
    }),
    scopedWorkspaceTool({
      name: "workspace.terminal_close",
      description: "Close a terminal, release its resources, and discard its isolated workspace. Use terminal_preview_changes to save changes for review before closing.",
      capabilityRisk: "low_read_and_scoped_write",
      schema: session.strict(),
      jsonSchema: {
        type: "object", required: ["sessionId"], additionalProperties: false, properties: sessionProps
      },
      execute: (input, scope) => sessions.close(scope, input.sessionId)
    })
  ];
  if (canWriteBack) {
    tools.push(scopedWorkspaceTool({
      name: "workspace.terminal_preview_changes",
      description: "Stop an isolated Docker terminal and preview its UTF-8 changes against the original workspace baseline. Applying an approved change set is a separate operation.",
      capabilityRisk: "low_read_and_scoped_write",
      schema: session.strict(),
      jsonSchema: {
        type: "object", required: ["sessionId"], additionalProperties: false, properties: sessionProps
      },
      execute: (input, scope, signal) => sessions.previewChanges(scope, input.sessionId, signal)
    }));
  }
  return tools;
}
