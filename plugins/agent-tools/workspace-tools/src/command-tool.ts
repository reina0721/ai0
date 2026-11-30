import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { zodValueSchema } from "@kernelbrand/sdk";
import { z } from "zod";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { startWorkspaceProcess } from "./workspace-process.js";
import type { WorkspaceDockerConfig } from "./docker-terminal.js";
import type { WorkspaceChangeSets } from "./change-set-tools.js";
import { sameAgentToolScope, type AgentToolDefinition, type AgentToolScope } from "@kernelbrand/protocol";

const RunCommandInputSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
  backend: z.enum(["host", "docker"]).optional(),
  runInBackground: z.boolean().optional(),
  previewChanges: z.boolean().optional()
});
const changedWorkspaceSchema = z.object({
  changeSetId: z.string().optional(),
  fileCount: z.number().int().nonnegative()
});
const RunCommandResultSchema = z.object({
  exitCode: z.number().int().nullable(),
  execution: z.enum(["exited", "timeout", "unknown"]),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative(),
  stdoutBytes: z.number().int().nonnegative(),
  stderrBytes: z.number().int().nonnegative(),
  stdoutDroppedBytes: z.number().int().nonnegative(),
  stderrDroppedBytes: z.number().int().nonnegative(),
  preview: changedWorkspaceSchema.optional(),
  previewError: z.string().optional()
});
const RunCommandStartedSchema = z.object({ jobId: z.string() });
const resultSchema = {
  type: "object",
  required: ["exitCode", "execution", "stdout", "stderr", "timedOut", "durationMs", "stdoutBytes", "stderrBytes", "stdoutDroppedBytes", "stderrDroppedBytes"],
  properties: {
    exitCode: { type: ["integer", "null"] },
    execution: { enum: ["exited", "timeout", "unknown"] },
    stdout: { type: "string" },
    stderr: { type: "string" },
    timedOut: { type: "boolean" },
    durationMs: { type: "number" },
    stdoutBytes: { type: "integer" },
    stderrBytes: { type: "integer" },
    stdoutDroppedBytes: { type: "integer" },
    stderrDroppedBytes: { type: "integer" },
    preview: { type: "object", required: ["fileCount"], properties: { changeSetId: { type: "string" }, fileCount: { type: "integer" } } },
    previewError: { type: "string" }
  }
};
const maxCaptureBytes = 128 * 1024;

type Stream = "stdout" | "stderr";
type OutputSink = (stream: Stream, chunk: Buffer) => void;

function captureOutput(limit: number) {
  const head = Buffer.alloc(Math.ceil(limit / 2));
  const tail = Buffer.alloc(limit - head.length);
  let headLength = 0;
  let tailLength = 0;
  let next = 0;
  let received = 0;
  return {
    write(chunk: Buffer) {
      received += chunk.length;
      const copied = chunk.copy(head, headLength, 0, Math.min(chunk.length, head.length - headLength));
      headLength += copied;
      const rest = chunk.subarray(copied);
      if (!tail.length || !rest.length) return;
      if (rest.length >= tail.length) {
        rest.copy(tail, 0, rest.length - tail.length);
        next = 0;
        tailLength = tail.length;
        return;
      }
      const first = Math.min(tail.length - next, rest.length);
      rest.copy(tail, next, 0, first);
      rest.copy(tail, 0, first);
      next = (next + rest.length) % tail.length;
      tailLength = Math.min(tailLength + rest.length, tail.length);
    },
    read() {
      const first = head.subarray(0, headLength);
      const last = tailLength < tail.length ? tail.subarray(0,tailLength) : Buffer.concat([tail.subarray(next),tail.subarray(0,next)]);
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      if (received <= limit) return { text: decoder.decode(first,{stream:true}) + decoder.decode(last), received, dropped: 0 };
      const end = Math.max(0,utf8CompletePrefix(first));
      let start = 0;
      while (start < last.length && (last[start]! & 0xc0) === 0x80) start++;
      const dropped = received - end - (last.length - start);
      const text = limit ? decoder.decode(first.subarray(0,end)) + "\n[... " + dropped + " bytes omitted ...]\n" + decoder.decode(last.subarray(start)) : "";
      return { text, received, dropped };
    }
  };
}

function utf8CompletePrefix(bytes: Buffer) {
  let start = bytes.length - 1;
  while (start >= 0 && bytes.length - start < 4 && (bytes[start]! & 0xc0) === 0x80) start--;
  const lead = bytes[start] ?? 0;
  const width = lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 && lead < 0xf0 ? 3 : lead >= 0xc2 && lead < 0xe0 ? 2 : 1;
  return bytes.length - start < width ? start : bytes.length;
}

export function createCommandTool(
  workspaceRoot: string,
  config: WorkspaceDockerConfig,
  defaultTimeoutMs: number,
  maxCommandTimeoutMs: number,
  onDispose?: (dispose: () => Promise<void>) => void,
  changeSets?: WorkspaceChangeSets,
  onCloseScope?: (callback: (scope: AgentToolScope) => Promise<void>) => void
): AgentToolDefinition {
  const lifetime = new AbortController();
  const active = new Map<Promise<unknown>, {scope?: AgentToolScope; controller: AbortController}>();
  onCloseScope?.(async owner => {
    const matching = [...active].filter(([,command]) => command.scope && sameAgentToolScope(command.scope,owner));
    for (const [,command] of matching) command.controller.abort(new Error("Workspace session closed"));
    await Promise.allSettled(matching.map(([pending]) => pending));
  });
  onDispose?.(async () => {
    lifetime.abort();
    await Promise.allSettled(active.keys());
  });

  async function run(
    input: z.infer<typeof RunCommandInputSchema>,
    cwd: ReturnType<typeof resolveSandboxedWorkspacePath>,
    timeoutMs: number,
    signal: AbortSignal,
    scope: AgentToolScope | undefined,
    onOutput?: OutputSink
  ): Promise<z.infer<typeof RunCommandResultSchema>> {
    signal = AbortSignal.any([signal, lifetime.signal]);
    signal.throwIfAborted();
    const deadline = AbortSignal.timeout(timeoutMs);
    const executionSignal = AbortSignal.any([signal, deadline]);
    const startedAt = performance.now();
    const streams = {
      stdout: captureOutput(onOutput ? 0 : maxCaptureBytes),
      stderr: captureOutput(onOutput ? 0 : maxCaptureBytes)
    };
    let finish!: (code: number | null | undefined) => void;
    const exited = new Promise<number | null | undefined>(resolve => { finish = resolve; });
    const onAbort = () => finish(undefined);
    executionSignal.addEventListener("abort", onAbort, { once: true });
    let started: Awaited<ReturnType<typeof startWorkspaceProcess>> | undefined;
    try {
      started = await startWorkspaceProcess(config, {
        backend: input.backend ?? "host",
        sessionId: randomUUID(),
        root: workspaceRoot,
        cwd: cwd.absolutePath,
        relativeCwd: cwd.relativePosixPath,
        command: input.command,
        signal: executionSignal,
        mode: "pipe",
        columns: 80,
        rows: 24,
        closeInput: true,
        output() {},
        outputBytes(stream, chunk) {
          streams[stream].write(chunk);
          if (!executionSignal.aborted) onOutput?.(stream, chunk);
        },
        exit: finish
      });
      const code = await exited;
      const result = outcome(code);
      if (input.previewChanges && typeof code === "number" && started.docker && scope && changeSets) {
        try {
          const { changes, expected } = await started.docker.changes(signal);
          if (!changes.length) return { ...result, preview: { fileCount: 0 } };
          const preview = changeSets.preview(scope, changes, expected);
          return { ...result, preview: { changeSetId: preview.changeSetId, fileCount: preview.files.length } };
        } catch (error) {
          signal.throwIfAborted();
          return { ...result, previewError: String(error instanceof Error ? error.message : error).slice(0, 2048) };
        }
      }
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (error === deadline.reason && deadline.aborted) return outcome(undefined);
      throw error;
    } finally {
      executionSignal.removeEventListener("abort", onAbort);
      if (started?.docker) await started.docker.dispose();
      else await started?.process.close();
    }

    function outcome(code: number | null | undefined): z.infer<typeof RunCommandResultSchema> {
      signal.throwIfAborted();
      const stdout = streams.stdout.read();
      const stderr = streams.stderr.read();
      return {
        exitCode: code ?? null,
        execution: code === undefined ? "timeout" : code === null ? "unknown" : "exited",
        timedOut: code === undefined,
        durationMs: Math.max(0, performance.now() - startedAt),
        stdoutBytes: stdout.received,
        stderrBytes: stderr.received,
        stdoutDroppedBytes: stdout.dropped,
        stderrDroppedBytes: stderr.dropped,
        stdout: stdout.text,
        stderr: stderr.text
      };
    }
  }

  function execute(
    input: z.infer<typeof RunCommandInputSchema>,
    cwd: ReturnType<typeof resolveSandboxedWorkspacePath>,
    timeoutMs: number,
    signal: AbortSignal,
    scope: AgentToolScope | undefined,
    onOutput?: OutputSink
  ) {
    const controller = new AbortController();
    const pending = run(input, cwd, timeoutMs, AbortSignal.any([signal,controller.signal]), scope, onOutput).finally(() => active.delete(pending));
    active.set(pending,{scope,controller});
    return pending;
  }

  return {
    name: "workspace.run_command",
    description: "Run a shell command in the configured workspace. Inspect exitCode for command success. Docker uses an offline copy which is discarded. Set previewChanges to save a reviewable change set before disposal.",
    capabilityRisk: "high_side_effect_privileged",
    inputSchema: zodValueSchema(RunCommandInputSchema, {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "integer", minimum: 100, maximum: 300000 },
        backend: { enum: ["host", "docker"] },
        runInBackground: { type: "boolean" },
        previewChanges: { type: "boolean", description: "Save a reviewable change set from the Docker copy. Applying it requires approval." }
      },
      additionalProperties: false
    }),
    resultSchema: zodValueSchema(z.union([RunCommandResultSchema, RunCommandStartedSchema]), {
      anyOf: [resultSchema, { type: "object", required: ["jobId"], properties: { jobId: { type: "string" } } }]
    }),
    async execute(call, signal, context) {
      try {
        signal.throwIfAborted();
        lifetime.signal.throwIfAborted();
        const input = RunCommandInputSchema.parse(call.input);
        const scope = context?.scope;
        if (input.previewChanges && (input.backend !== "docker" || !changeSets || !scope)) {
          return { status: "failed", error: "Docker change previews require the Docker backend and scoped workspace write access" };
        }
        const cwd = resolveSandboxedWorkspacePath(workspaceRoot, input.cwd ?? ".", true);
        if (!(await stat(cwd.absolutePath)).isDirectory()) throw new Error("Command working directory must be a workspace directory");
        signal.throwIfAborted();
        const timeoutMs = Math.min(maxCommandTimeoutMs, input.timeoutMs ?? defaultTimeoutMs);
        if (input.runInBackground) {
          const jobs = context?.backgroundJobs;
          if (!jobs) return { status: "failed", error: "BACKGROUND_JOBS_UNAVAILABLE: This host does not support background commands" };
          return {
            status: "verified",
            value: jobs.start({
              name: call.name,
              async run(job) {
                const result = await execute(input, cwd, timeoutMs, job.signal, scope, (stream, chunk) => job.write(stream, chunk));
                return {
                  exitCode: result.exitCode, execution: result.execution, timedOut: result.timedOut, durationMs: result.durationMs,
                  stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes,
                  ...(result.preview ? { preview: result.preview } : {}),
                  ...(result.previewError ? { previewError: result.previewError } : {})
                };
              }
            })
          };
        }
        const value = await execute(input, cwd, timeoutMs, signal, scope);
        return { status: value.exitCode === null ? "unverified" : "verified", operationSucceeded: value.exitCode === 0 && !value.timedOut, value };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    },
    project(value) {
      if (!value || typeof value !== "object" || !("exitCode" in value)) return value;
      const result = RunCommandResultSchema.parse(value);
      // Keep the disposition in the head of an offloaded receipt.
      const { stdout, stderr, ...summary } = result;
      return { ...summary, stdout, stderr };
    }
  };
}
