import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { AgentBackgroundJobSpec, AgentToolScope } from "@kernelbrand/protocol";
import { WorkspaceChangeSets } from "./change-set-tools.js";
import { createCommandTool } from "./command-tool.js";
import { WorkspaceTerminalSessions } from "./terminal-sessions.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";

const owner: AgentToolScope = {
  instanceId: "test-instance", target: "live", sessionId: "owner-session", principalId: "owner",
  principalTrust: "owner_verified", audience: "only_owner"
};
const signal = new AbortController().signal;
const other = { ...owner, sessionId: "other-session" };
const dockerDistribution = process.env.KERNELBRAND_TEST_DOCKER_WSL ?? (process.platform === "win32" ? "Ubuntu-24.04" : undefined);
const dockerImage = process.env.KERNELBRAND_TEST_DOCKER_IMAGE ?? installedFixture();

function installedFixture(): string | undefined {
  const image = "kernelbrand-terminal-fixture:local";
  try {
    docker(["image", "inspect", "--format", "{{.Id}}", image]);
    return image;
  } catch { return undefined; }
}

function docker(args: string[]) {
  const localArgs = ["--context", "default", ...args];
  return execFileSync(dockerDistribution ? "wsl.exe" : "docker",
    dockerDistribution ? ["-d", dockerDistribution, "--exec", "docker", ...localArgs] : localArgs,
    { encoding: "utf8", windowsHide: true, timeout: 30_000,
      env: dockerDistribution ? { ...process.env, WSL_UTF8: "1" } : process.env });
}

function dockerHasTerminal(sessionId: string): boolean {
  return Boolean(docker(["ps", "-aq", "--filter", `name=^/kernelbrand-workspace-${sessionId}$`]).trim());
}

async function until<T>(read: () => T, accept: (value: T) => boolean, timeout = 4000): Promise<T> {
  const deadline = Date.now() + timeout;
  let value = read();
  while (!accept(value)) {
    if (Date.now() >= deadline) throw new Error(`Timed out. Last terminal value ${JSON.stringify(value)}`);
    await delay(20);
    value = read();
  }
  return value;
}

async function fixture(run: (root: string, sessions: WorkspaceTerminalSessions, changeSets: WorkspaceChangeSets) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-terminal-probe-")));
  const state = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-terminal-state-")));
  const transaction = new WorkspaceTransaction(root, { stateRoot: state });
  const changeSets = new WorkspaceChangeSets(root, transaction);
  const sessions = new WorkspaceTerminalSessions(root, { docker_image: dockerImage, docker_wsl_distribution: dockerDistribution }, changeSets);
  try {
    await run(root, sessions, changeSets);
  } finally {
    await sessions.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    rmSync(state, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe("workspace terminal lifecycle", () => {
  it.skipIf(!dockerImage)("runs a one-shot command in the isolated Docker backend and keeps its exit code", async () => fixture(async root => {
    writeFileSync(join(root, "subject.txt"), "host");
    const tool = createCommandTool(root, { docker_image: dockerImage, docker_wsl_distribution: dockerDistribution }, 20_000, 20_000);
    const result = await tool.execute({
      kind: "tool", id: "command", name: tool.name,
      input: { backend: "docker", command: "printf container > subject.txt; cat subject.txt; printf problem >&2; exit 7" }
    }, signal);
    expect(result).toMatchObject({ status: "verified", value: {
      exitCode: 7, stdout: "container", stderr: "problem", timedOut: false
    } });
    expect(readFileSync(join(root, "subject.txt"), "utf8")).toBe("host");
  }), 30_000);

  it.skipIf(!dockerImage)("settles a background Docker command with a scoped change preview and leaves host files untouched", async () => fixture(async (root, _sessions, changeSets) => {
    writeFileSync(join(root, "subject.txt"), "host");
    const tool = createCommandTool(root, { docker_image: dockerImage, docker_wsl_distribution: dockerDistribution }, 20_000, 20_000, undefined, changeSets);
    let spec: AgentBackgroundJobSpec | undefined;
    const result = await tool.execute({
      kind: "tool", id: "command", name: tool.name,
      input: { backend: "docker", command: "printf staged > subject.txt; printf done", previewChanges: true, runInBackground: true }
    }, signal, {
      scope: owner, audience: owner.audience,
      backgroundJobs: { start(job) { spec = job; return { jobId: "job_docker" }; } }
    });
    expect(result).toEqual({ status: "verified", value: { jobId: "job_docker" } });
    const outcome = await spec!.run({ signal, write() {} }) as { preview: { changeSetId: string } };
    expect(outcome).toMatchObject({
      exitCode: 0, execution: "exited", stdoutBytes: 4, stderrBytes: 0,
      preview: { changeSetId: expect.any(String), fileCount: 1 }
    });
    const changeSet = changeSets.inspect(owner, outcome.preview.changeSetId);
    expect(changeSet.files).toEqual([expect.objectContaining({ path: "subject.txt" })]);
    expect(() => changeSets.inspect(other, outcome.preview.changeSetId)).toThrow();
    expect(readFileSync(join(root, "subject.txt"), "utf8")).toBe("host");
  }), 30_000);

  it("resumes scoped pipe output and supports separated streams and cancellation", async () => fixture(async (_, sessions) => {
    const abort = new AbortController();
    const { sessionId } = await sessions.start(owner, { backend: "host", mode: "pipe" }, abort.signal);
    await sessions.input(owner, sessionId, "echo PIPE_STDOUT\necho PIPE_STDERR 1>&2\n");
    const first = await until(() => sessions.read(owner, sessionId, 0),
      result => result.output.some(chunk => chunk.text.includes("PIPE_STDERR") && chunk.stream === "stderr"));
    expect(first.output.some(chunk => chunk.text.includes("PIPE_STDOUT") && chunk.stream === "stdout")).toBe(true);
    expect(sessions.read(owner, sessionId, first.nextCursor).output).toEqual([]);
    expect(() => sessions.resize(owner, sessionId, 97, 31)).toThrow("Only PTY");
    expect(() => sessions.read(other, sessionId, 0)).toThrow("unavailable");
    abort.abort();
    expect(() => sessions.read(owner, sessionId, first.nextCursor)).toThrow("unavailable");
  }));

  it("uses a real native PTY for interactive input, terminal resize and cancellation", async () => fixture(async (_, sessions) => {
    const abort = new AbortController();
    const { sessionId } = await sessions.start(owner, {
      backend: "host", mode: "pty", columns: 88, rows: 29,
      command: 'node -e "process.stdout.write(\'READY:\'+process.stdout.isTTY+\'\\n\');process.stdin.setRawMode(true);process.stdin.on(\'data\',()=>process.stdout.write(\'SIZE:\'+process.stdout.columns+\'x\'+process.stdout.rows+\'\\n\'))"'
    }, abort.signal);
    const read = (cursor = 0) => sessions.read(owner, sessionId, cursor);
    const ready = await until(() => read(), result => result.output.map(c => c.text).join("").includes("READY:true"));
    expect(ready.output.every(chunk => chunk.stream === "pty")).toBe(true);
    sessions.resize(owner, sessionId, 102, 37);
    // Windows delivers the size change asynchronously through ConPTY.
    await delay(150);
    await sessions.input(owner, sessionId, "x");
    const resized = await until(() => read(ready.nextCursor), result => result.output.map(c => c.text).join("").includes("SIZE:102x37"));
    expect(resized.nextCursor).toBeGreaterThan(ready.nextCursor);
    abort.abort();
    expect(() => read()).toThrow("unavailable");
  }));

  it("releases terminal capacity and invalidates the handle on every explicit close", async () => fixture(async (_, sessions) => {
    for (let index = 0; index < 18; index += 1) {
      const { sessionId } = await sessions.start(owner, { backend: "host", mode: "pipe", command: "exit 0" }, signal);
      await until(() => sessions.read(owner, sessionId, 0), result => result.status === "exited");
      await expect(sessions.close(other, sessionId)).rejects.toThrow("unavailable");
      await sessions.close(owner, sessionId);
      expect(() => sessions.read(owner, sessionId, 0)).toThrow("unavailable");
    }
  }), 20_000);

  it.skipIf(!dockerImage)("uses the real Docker engine for isolated edits, PTY resize, preview and confirmed writeback", async () => fixture(async (root, sessions, changeSets) => {
    writeFileSync(join(root, "subject.ts"), "export const version = 1;\n");
    writeFileSync(join(root, ".env"), "SECRET=never_copy");
    const abort = new AbortController();
    const { sessionId } = await sessions.start(owner, { backend: "docker", mode: "pty", columns: 88, rows: 29 }, abort.signal);
    const read = (cursor = 0) => sessions.read(owner, sessionId, cursor);
    await sessions.input(owner, sessionId, "test ! -e .env && printf 'SECRET_' && printf 'SKIPPED\\n'\r");
    const initial = await until(() => read(), r => r.output.map(c => c.text).join("").includes("SECRET_SKIPPED"), 12_000);
    sessions.resize(owner, sessionId, 103, 38);
    await delay(250);
    await sessions.input(owner, sessionId, "printf 'SIZE='; stty size\r");
    const sized = await until(() => read(initial.nextCursor), r => r.output.map(c => c.text).join("").includes("SIZE=38 103"), 12_000);
    await sessions.input(owner, sessionId, "printf 'export const version = 2;\\n' > subject.ts; printf 'EDIT_' && printf 'DONE\\n'\r");
    const edited = await until(() => read(sized.nextCursor), r => r.output.map(c => c.text).join("").includes("EDIT_DONE"), 12_000);
    expect(edited.nextCursor).toBeGreaterThan(sized.nextCursor);
    expect(readFileSync(join(root, "subject.ts"), "utf8")).toBe("export const version = 1;\n");
    await expect(sessions.previewChanges(other, sessionId, signal)).rejects.toThrow("unavailable");
    const preview = await sessions.previewChanges(owner, sessionId, signal);
    expect(preview.files).toMatchObject([{ kind: "modify", path: "subject.ts", diff: expect.stringContaining("+export const version = 2;") }]);
    expect(read(edited.nextCursor).status).toBe("closed");
    if (!("changeSetId" in preview) || !preview.changeSetId) throw new Error("Missing change-set preview");
    changeSets.apply(owner, preview.changeSetId, signal);
    expect(readFileSync(join(root, "subject.ts"), "utf8")).toBe("export const version = 2;\n");
    abort.abort();
    expect(() => read()).toThrow("unavailable");
  }), 60_000);

  it.skipIf(!dockerImage)("reaps a canceled Docker pipe session without restarting its handle", async () => fixture(async (_, sessions) => {
    const abort = new AbortController();
    const { sessionId } = await sessions.start(owner, { backend: "docker", mode: "pipe" }, abort.signal);
    expect(dockerHasTerminal(sessionId)).toBe(true);
    expect(docker(["inspect", "--format", "{{.HostConfig.NetworkMode}}", `kernelbrand-workspace-${sessionId}`]).trim()).toBe("none");
    await sessions.input(owner, sessionId, "printf 'PIPE_%s\\n' READY\n");
    await until(() => sessions.read(owner, sessionId, 0),
      result => result.output.some(chunk => chunk.text.includes("PIPE_READY") && chunk.stream === "stdout"), 8000);
    abort.abort();
    expect(() => sessions.read(owner, sessionId, 0)).toThrow("unavailable");
    await until(() => dockerHasTerminal(sessionId), exists => !exists, 12_000);
  }), 30_000);

  it.skipIf(!dockerImage)("removes the active Docker process and copy before disposal returns", async () => fixture(async (_, sessions) => {
    const explicit = await sessions.start(owner, { backend: "docker", mode: "pipe" }, signal);
    expect(dockerHasTerminal(explicit.sessionId)).toBe(true);
    await sessions.close(owner, explicit.sessionId);
    expect(dockerHasTerminal(explicit.sessionId)).toBe(false);
    expect(() => sessions.read(owner, explicit.sessionId, 0)).toThrow("unavailable");

    const { sessionId } = await sessions.start(owner, { backend: "docker", mode: "pipe" }, signal);
    expect(dockerHasTerminal(sessionId)).toBe(true);
    await sessions.dispose();
    expect(() => sessions.read(owner, sessionId, 0)).toThrow("unavailable");
    expect(dockerHasTerminal(sessionId)).toBe(false);
  }), 30_000);
});
