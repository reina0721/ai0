import { spawn } from "node:child_process";
import { zodValueSchema } from "@kernelbrand/sdk";
import { z } from "zod";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { sanitizeEnvironment, terminateChildTree } from "./child-process.js";
import type { AgentToolDefinition } from "@kernelbrand/protocol";

const GitStatusDiffInputSchema = z.object({
  path: z.string().optional(),
  staged: z.boolean().optional(),
  maxDiffBytes: z.number().int().min(512).max(262_144).optional()
});
const GitStatusDiffResultSchema = z.object({
  branch: z.string(),
  statusLines: z.array(z.string()),
  diff: z.string(),
  truncated: z.boolean()
});

export function runGitReadOnly(
  workspaceRoot: string,
  args: readonly string[],
  signal: AbortSignal,
  maxBytes = 65_536
): Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    signal.throwIfAborted();
    const child = spawn("git", ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
      cwd: workspaceRoot,
      shell: false,
      windowsHide: true,
      env: { ...sanitizeEnvironment(process.env), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      void terminateChildTree(child.pid, () => child.kill("SIGTERM"));
    }, 10_000);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void terminateChildTree(child.pid, () => child.kill("SIGTERM")).then(() =>
        rejectPromise(signal.reason ?? new DOMException("Aborted", "AbortError"))
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (totalBytes < maxBytes) {
        const slice = chunk.subarray(0, Math.max(0, maxBytes - totalBytes));
        chunks.push(slice);
        totalBytes += slice.byteLength;
        if (slice.byteLength < chunk.byteLength) truncated = true;
      } else {
        truncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8").slice(0, 4096 - stderr.length);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolvePromise({ code: 1, stdout: "", stderr: err.message, truncated: false });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolvePromise({
        code,
        stdout: Buffer.concat(chunks).toString("utf8"),
        stderr,
        truncated
      });
    });
  });
}

export function createGitTool(workspaceRoot: string, maxReadBytes: number): AgentToolDefinition {
  return {
  name: "workspace.git_status_diff",
  description:
    "Inspect read-only Git branch, working-tree porcelain status, and bounded diff inside the workspace without shell execution.",
  capabilityRisk: "read_only_safe",
  inputSchema: zodValueSchema(GitStatusDiffInputSchema, {
    type: "object",
    properties: {
      path: { type: "string" },
      staged: { type: "boolean" },
      maxDiffBytes: { type: "integer", minimum: 512, maximum: 262144 }
    },
    additionalProperties: false
  }),
  resultSchema: zodValueSchema(GitStatusDiffResultSchema, {
    type: "object",
    required: ["branch", "statusLines", "diff", "truncated"],
    properties: {
      branch: { type: "string" },
      statusLines: { type: "array", items: { type: "string" } },
      diff: { type: "string" },
      truncated: { type: "boolean" }
    }
  }),
  async execute(call, signal) {
    try {
      const input = GitStatusDiffInputSchema.parse(call.input ?? {});
      const scopedTarget = resolveSandboxedWorkspacePath(workspaceRoot, input.path ?? ".", true);
      const maxDiff = Math.min(262_144, input.maxDiffBytes ?? maxReadBytes);
      const pathFilter = scopedTarget.relativePosixPath === "." ? [] : ["--", scopedTarget.relativePosixPath];

      const insideRes = await runGitReadOnly(
        workspaceRoot,
        ["rev-parse", "--is-inside-work-tree"],
        signal,
        1024
      );
      if (insideRes.code !== 0 || insideRes.stdout.trim() !== "true") {
        return {
          status: "failed",
          error: (insideRes.stderr.trim() || "Not a git repository or git unavailable").slice(0, 300)
        };
      }
      const symRefRes = await runGitReadOnly(
        workspaceRoot,
        ["symbolic-ref", "--short", "HEAD"],
        signal,
        1024
      );
      const revParseRes =
        symRefRes.code === 0
          ? symRefRes
          : await runGitReadOnly(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"], signal, 1024);
      const branchName = revParseRes.code === 0 && revParseRes.stdout.trim() ? revParseRes.stdout.trim() : "HEAD";
      const statusRes = await runGitReadOnly(
        workspaceRoot,
        ["status", "--porcelain=v1", ...pathFilter],
        signal,
        32_768
      );
      const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", ...(input.staged ? ["--cached"] : []), ...pathFilter];
      const diffRes = await runGitReadOnly(workspaceRoot, diffArgs, signal, maxDiff);

      return {
        status: "verified",
        value: {
          branch: branchName,
          statusLines: statusRes.stdout
            .split(/\r?\n/u)
            .map((l) => l.trimEnd())
            .filter(Boolean),
          diff: diffRes.stdout,
          truncated: diffRes.truncated
        }
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  },
  project: (value) => value
};
}
