import { spawn } from "node:child_process";
import { zodValueSchema } from "@ai0/sdk";
import { z } from "zod";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { sanitizeEnvironment, terminateChildTree } from "./child-process.js";
import type { AgentToolDefinition } from "@ai0/protocol";

const RunCommandInputSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional()
});
const RunCommandResultSchema = z.object({
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative()
});

export function createCommandTool(workspaceRoot: string, defaultTimeoutMs: number): AgentToolDefinition {
  return {
  name: "workspace.run_command",
  description: "Execute a shell command inside the configured workspace with scrubbed environment, timeout, and cancellation.",
  capabilityRisk: "high_side_effect_privileged",
  inputSchema: zodValueSchema(RunCommandInputSchema, {
    type: "object",
    required: ["command"],
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      timeoutMs: { type: "integer", minimum: 100, maximum: 300000 }
    },
    additionalProperties: false
  }),
  resultSchema: zodValueSchema(RunCommandResultSchema, {
    type: "object",
    required: ["exitCode", "stdout", "stderr", "timedOut", "durationMs"],
    properties: {
      exitCode: { type: ["integer", "null"] },
      stdout: { type: "string" },
      stderr: { type: "string" },
      timedOut: { type: "boolean" },
      durationMs: { type: "number" }
    }
  }),
  execute(call, signal) {
    return new Promise((resolvePromise, rejectPromise) => {
      let cwdPath = workspaceRoot;
      let parsedInput: z.infer<typeof RunCommandInputSchema>;
      try {
        parsedInput = RunCommandInputSchema.parse(call.input);
        if (parsedInput.cwd) {
          cwdPath = resolveSandboxedWorkspacePath(workspaceRoot, parsedInput.cwd, true).absolutePath;
        }
      } catch (error) {
        resolvePromise({ status: "failed", error: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (signal.aborted) {
        rejectPromise(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }

      const startedAt = Date.now();
      const timeoutMs = Math.min(defaultTimeoutMs, parsedInput.timeoutMs ?? defaultTimeoutMs);
      const maxCapture = 32_768;
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const child = spawn(parsedInput.command, {
        cwd: cwdPath,
        shell: true,
        windowsHide: true,
        env: sanitizeEnvironment(process.env)
      });

      let aborted = false;
      let killDone: Promise<void> = Promise.resolve();
      const finishAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void killDone.finally(() => {
          rejectPromise(signal.reason ?? new DOMException("Command aborted", "AbortError"));
        });
      };

      const onAbort = () => {
        if (settled || aborted) return;
        aborted = true;
        clearTimeout(timer);
        killDone = terminateChildTree(child.pid, () => child.kill("SIGTERM"));
        void killDone.then(() => setTimeout(finishAbort, 50).unref());
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killDone = terminateChildTree(child.pid, () => child.kill("SIGTERM"));
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < maxCapture) {
          stdout += chunk.toString("utf8").slice(0, maxCapture - stdout.length);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < maxCapture) {
          stderr += chunk.toString("utf8").slice(0, maxCapture - stderr.length);
        }
      });

      child.on("error", (err) => {
        if (aborted) {
          finishAbort();
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolvePromise({ status: "failed", error: err.message });
      });

      child.on("close", (code) => {
        if (aborted) {
          finishAbort();
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const durationMs = Math.max(0, Date.now() - startedAt);
        if (timedOut) {
          resolvePromise({ status: "failed", error: `Command timed out after ${timeoutMs}ms` });
          return;
        }
        if (code !== 0) {
          resolvePromise({
            status: "failed",
            error: (stderr.trim() || stdout.trim() || `Command exited with code ${String(code)}`).slice(0, 500)
          });
          return;
        }
        resolvePromise({
          status: "verified",
          value: { exitCode: code, stdout, stderr, timedOut: false, durationMs }
        });
      });
    });
  },
  project: (value) => value
};
}
