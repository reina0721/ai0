import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentBackgroundJobSpec, AgentToolExecutionContext } from "@kernelbrand/protocol";
import { expect, it } from "vitest";
import { createWorkspaceToolDefinitions } from "./index.js";
import { searchWorkspaceFiles } from "./workspace-search.js";

const signal = new AbortController().signal;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-execution-")));
  return { root, close: () => rmSync(root, { recursive: true, force: true }) };
}

it("retains both command streams on non-zero exit and uses the configured timeout ceiling", async () => {
  const { root, close } = fixture();
  const command = 'node -e "setTimeout(() => { process.stdout.write(String.fromCodePoint(0x1f63a).repeat(32999) + String.fromCharCode(84,65,73,76)); process.stderr.write(\'warning\'); process.exitCode = 3 }, 650)"';
  const invoke = (maxTimeoutMs: number, timeoutMs?: number) => {
    const tools = createWorkspaceToolDefinitions({
      workspace_root: root, enable_write_edit: false, enable_command_execution: true,
      command_timeout_ms: maxTimeoutMs, command_default_timeout_ms: 500
    });
    const tool = tools.find(({ name }) => name === "workspace.run_command")!;
    return tool.execute({ kind: "tool", name: tool.name, id: "command", input: { command, timeoutMs } }, signal);
  };
  try {
    const settled = await invoke(2_000, 2_000);
    expect(settled).toMatchObject({
      status: "verified", value: { exitCode: 3, execution: "exited", timedOut: false, stderr: "warning", stdoutBytes: 132000, stdoutDroppedBytes: 928 }
    });
    if (settled.status === "failed") throw new Error(settled.error);
    expect((settled.value as { stdout: string }).stdout).toBe("😺".repeat(16384) + "\n[... 928 bytes omitted ...]\n" + "😺".repeat(16383) + "TAIL");
    await expect(invoke(500, 2_000)).resolves.toMatchObject({ status: "unverified", value: { exitCode: null, execution: "timeout", timedOut: true } });
    await expect(invoke(2_000)).resolves.toMatchObject({ status: "unverified", value: { exitCode: null, timedOut: true } });
  } finally {
    close();
  }
}, 10_000);

it("uses the host job port for background commands and streams independently of the submitting turn", async () => {
  const { root, close } = fixture();
  const turn = new AbortController();
  const execution = new AbortController();
  let job: AgentBackgroundJobSpec | undefined;
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const context: AgentToolExecutionContext = {
    audience: "only_owner",
    backgroundJobs: {
      start(spec) {
        job = spec;
        return { jobId: "job_fixture" };
      }
    }
  };
  const tools = createWorkspaceToolDefinitions({ workspace_root: root, enable_command_execution: true, enable_write_edit: false });
  const command = tools.find(({ name }) => name === "workspace.run_command")!;
  const call = {
    kind: "tool" as const, name: command.name, id: "command",
    input: { command: 'node -e "process.stdout.write(\'out\');process.stderr.write(\'err\')"', runInBackground: true }
  };
  try {
    await expect(command.execute(call, turn.signal)).resolves.toMatchObject({ status: "failed", error: expect.stringContaining("BACKGROUND_JOBS_UNAVAILABLE") });
    await expect(command.execute(call, turn.signal, context)).resolves.toEqual({ status: "verified", value: { jobId: "job_fixture" } });
    turn.abort();
    expect(job).toBeDefined();
    const outcome = await job!.run({ signal: execution.signal, write: (stream, bytes) => output[stream].push(Buffer.from(bytes)) });
    expect(outcome).toMatchObject({ exitCode: 0, execution: "exited", timedOut: false, stdoutBytes: 3, stderrBytes: 3 });
    expect(outcome).not.toHaveProperty("stdoutDroppedBytes");
    expect(Buffer.concat(output.stdout).toString()).toBe("out");
    expect(Buffer.concat(output.stderr).toString()).toBe("err");
  } finally {
    execution.abort();
    close();
  }
});

it("uses the same scopes, ignore rules, regex semantics and context in both search paths", async () => {
  const { root, close } = fixture();
  try {
    mkdirSync(join(root, "sub"));
    mkdirSync(join(root, "excluded"));
    writeFileSync(join(root, ".gitignore"), "excluded/\n*.log\n!keep.log\n");
    writeFileSync(join(root, "excluded", "private.txt"), "Alpha.$");
    writeFileSync(join(root, "keep.log"), "preamble\nalpha.$\nfollowing");
    writeFileSync(join(root, "ignored.log"), "alpha.$");
    writeFileSync(join(root, ".env"), "alpha.$");
    writeFileSync(join(root, "sub", ".gitignore"), "hidden.txt\n");
    writeFileSync(join(root, "sub", "visible.txt"), "ALPHA.$");
    writeFileSync(join(root, "sub", "hidden.txt"), "alpha.$");
    writeFileSync(join(root, "sub", "binary.txt"), "alpha.$\0");
    writeFileSync(join(root,"unicode.txt"),"前文\n独立搜索\n后文\n");
    writeFileSync(join(root,"sub-.txt"),"排序样例");
    writeFileSync(join(root,"sub","first.txt"),"排序样例");
    writeFileSync(join(root,"sub.txt"),"排序样例");
    for (const query of ["alpha.$","独立搜索","排序样例"]) {
      const literalRequest = {contentQuery:query,isRegex:false,caseSensitive:true,contextLines:1};
      const expected = await searchWorkspaceFiles(root,literalRequest,100_000,signal,false);
      expect(expected.matches.length).toBeGreaterThan(0);
      expect(await searchWorkspaceFiles(root,literalRequest,100_000,signal)).toEqual(expected);
    }
    const input = { contentQuery: "alpha.$", isRegex: false, caseSensitive: false, contextLines: 1 };
    const direct = await searchWorkspaceFiles(root, input, 100_000, signal, false);
    expect(await searchWorkspaceFiles(root, input, 100_000, signal)).toEqual(direct);
    expect(direct).toEqual({
      matches: [
        { path: "keep.log", line: 2, preview: "alpha.$", context: [
          { line: 1, preview: "preamble" }, { line: 2, preview: "alpha.$" }, { line: 3, preview: "following" }
        ] },
        { path: "sub/visible.txt", line: 1, preview: "ALPHA.$", context: [{ line: 1, preview: "ALPHA.$" }] }
      ],
      truncated: false
    });
    expect(await searchWorkspaceFiles(root, { contentQuery: "(?<=alpha)\\.\\$" }, 100_000, signal)).toEqual({
      matches: [{ path: "keep.log", line: 2, preview: "alpha.$" }], truncated: false
    });
  } finally {
    close();
  }
});

it("honors cancellation while a JavaScript regular expression is matching", async () => {
  const { root, close } = fixture();
  const controller = new AbortController();
  const reason = new Error("Search cancelled");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    writeFileSync(join(root, "line.txt"), "a".repeat(1000) + "!");
    timer = setTimeout(() => controller.abort(reason), 500);
    const search = searchWorkspaceFiles(root, { path: "line.txt", contentQuery: "^(a+)+$" }, 10_000, controller.signal);
    await expect(search).rejects.toBe(reason);
  } finally {
    clearTimeout(timer);
    close();
  }
}, 3_000);
