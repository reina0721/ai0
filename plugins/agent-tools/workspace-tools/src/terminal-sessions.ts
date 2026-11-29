import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { sameAgentToolScope, type AgentToolScope, type WorkspaceTerminalHandle as StartedTerminal, type WorkspaceTerminalOutput as OutputChunk, type WorkspaceTerminalPage } from "@ai0/protocol";
import { sanitizeEnvironment } from "./child-process.js";
import type { WorkspaceChangeSets } from "./change-set-tools.js";
import { startDockerTerminal, type DockerTerminal, type WorkspaceDockerConfig } from "./docker-terminal.js";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { spawnTerminalProcess, type TerminalMode, type TerminalOutputStream, type TerminalProcess } from "./terminal-process.js";

type Backend = StartedTerminal["backend"];
type Status = WorkspaceTerminalPage["status"];

export interface TerminalStart {
  backend: Backend;
  mode: TerminalMode;
  cwd?: string;
  command?: string;
  columns?: number;
  rows?: number;
}

interface TerminalSession {
  scope: AgentToolScope;
  status: Status;
  exitCode?: number | null;
  output: OutputChunk[];
  outputSize: number;
  cursor: number;
  process?: TerminalProcess;
  docker?: DockerTerminal;
  detached: () => void;
  stopping?: Promise<void>;
  extracting?: boolean;
  expiry: ReturnType<typeof setTimeout>;
}

const sessionLifetimeMs = 30 * 60 * 1000;
const maximumSessions = 16;
const maximumOutput = 128 * 1024;
const chunkCodeUnits = 4096;
const maximumReadChunks = 16;

export class WorkspaceTerminalSessions {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly starting = new Set<Promise<StartedTerminal>>();
  private readonly closing = new Set<Promise<void>>();
  private readonly lifetime = new AbortController();

  constructor(private readonly root: string, private readonly config: WorkspaceDockerConfig,
    private readonly changeSets?: WorkspaceChangeSets) {}

  start(scope: AgentToolScope, input: TerminalStart, signal: AbortSignal): Promise<StartedTerminal> {
    const starting = this.startSession(scope, input, signal).finally(() => this.starting.delete(starting));
    this.starting.add(starting);
    return starting;
  }

  private async startSession(scope: AgentToolScope, input: TerminalStart, signal: AbortSignal): Promise<StartedTerminal> {
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    signal.throwIfAborted();
    if (this.sessions.size >= maximumSessions) throw new Error("Too many terminal sessions");
    const { absolutePath: cwd, relativePosixPath: relativeCwd } = resolveSandboxedWorkspacePath(this.root, input.cwd ?? ".", true);
    if (!statSync(cwd).isDirectory()) throw new Error("Terminal working directory must be a workspace directory");
    const sessionId = randomUUID();
    const abort = () => { void this.expire(sessionId).catch(() => {}); };
    const session: TerminalSession = {
      scope: { ...scope }, status: "running", output: [], outputSize: 0, cursor: 0,
      expiry: setTimeout(abort, sessionLifetimeMs).unref(),
      detached: () => signal.removeEventListener("abort", abort)
    };
    this.sessions.set(sessionId, session);
    const options = {
      mode: input.mode, columns: input.columns ?? 80, rows: input.rows ?? 24,
      output: (stream: TerminalOutputStream, text: string) => this.recordOutput(session, stream, text),
      exit: (code: number | null) => {
        if (session.status === "running") session.status = "exited";
        session.exitCode = code;
      }
    };
    try {
      if (input.backend === "docker") {
        session.docker = await startDockerTerminal(this.config, {
          ...options, sessionId, root: this.root, relativeCwd, command: input.command, signal
        });
        session.process = session.docker.process;
      } else {
        const windows = process.platform === "win32";
        session.process = await spawnTerminalProcess({
          ...options, cwd, env: { ...sanitizeEnvironment(process.env), TERM: "xterm-256color" },
          file: windows ? (process.env.ComSpec || "cmd.exe") : "/bin/sh",
          args: windows
            ? ["/d", "/q", ...(input.command ? ["/s", "/c", `"${input.command}"`] : [])]
            : (input.command ? ["-c", input.command] : []),
          windowsVerbatimArguments: windows
        });
      }
      signal.throwIfAborted();
      if (this.sessions.get(sessionId) !== session) throw new Error("Terminal session expired during startup");
      signal.addEventListener("abort", abort, { once: true });
      return { sessionId, backend: input.backend, mode: input.mode };
    } catch (error) {
      clearTimeout(session.expiry);
      this.sessions.delete(sessionId);
      try {
        if (session.docker) await session.docker.dispose();
        else await session.process?.close();
      } catch {
        // Preserve the startup failure.
      }
      throw error;
    }
  }

  read(scope: AgentToolScope, sessionId: string, cursor: number): WorkspaceTerminalPage {
    const session = this.session(scope, sessionId);
    const firstAvailable = session.output[0]?.cursor ?? session.cursor + 1;
    if (cursor > session.cursor) throw new Error("Terminal output cursor is ahead of the session");
    const output = session.output.filter(chunk => chunk.cursor > cursor).slice(0, maximumReadChunks);
    return {
      sessionId, nextCursor: output.at(-1)?.cursor ?? cursor, dropped: cursor + 1 < firstAvailable,
      output, status: output.at(-1)?.cursor === session.cursor || output.length === 0 ? session.status : "running",
      exitCode: session.exitCode
    };
  }

  async input(scope: AgentToolScope, sessionId: string, text: string) {
    await this.running(scope, sessionId).write(text);
    return { sessionId };
  }

  resize(scope: AgentToolScope, sessionId: string, columns: number, rows: number) {
    this.running(scope, sessionId).resize(columns, rows);
    return { sessionId };
  }

  async close(scope: AgentToolScope, sessionId: string) {
    this.session(scope, sessionId);
    await this.expire(sessionId);
    return { sessionId };
  }

  async previewChanges(scope: AgentToolScope, sessionId: string, signal: AbortSignal) {
    const session = this.session(scope, sessionId);
    if (!session.docker || !this.changeSets) throw new Error("Container workspace writeback is unavailable for this session");
    if (session.extracting) throw new Error("Container workspace preview is already in progress");
    session.extracting = true;
    try {
      await this.stop(session);
      const { changes, expected } = await session.docker.changes(AbortSignal.any([signal, this.lifetime.signal]));
      if (this.sessions.get(sessionId) !== session) throw new Error("Terminal session was closed during preview");
      if (changes.length === 0) return { files: [] };
      return this.changeSets.preview(scope, changes, expected);
    } finally {
      session.extracting = false;
    }
  }

  async dispose(): Promise<void> {
    this.lifetime.abort();
    await Promise.allSettled([...this.sessions.keys()].map(id => this.expire(id)));
    await Promise.allSettled([...this.starting, ...this.closing]);
  }

  private session(scope: AgentToolScope, sessionId: string): TerminalSession {
    const session = this.sessions.get(sessionId);
    if (!session || !sameAgentToolScope(scope, session.scope)) throw new Error("Terminal session is unavailable in this scope");
    return session;
  }

  private running(scope: AgentToolScope, sessionId: string): TerminalProcess {
    const session = this.session(scope, sessionId);
    if (session.status !== "running" || !session.process) throw new Error("Terminal session is no longer running");
    return session.process;
  }

  private async expire(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.detached();
    clearTimeout(session.expiry);
    const closing = session.docker ? session.docker.dispose() : this.stop(session);
    this.closing.add(closing);
    try {
      await closing;
    } finally {
      this.closing.delete(closing);
    }
  }

  private stop(session: TerminalSession): Promise<void> {
    session.stopping ??= (async () => {
      session.status = "closed";
      if (session.docker) await session.docker.stop();
      else await session.process?.close();
    })();
    return session.stopping;
  }

  private recordOutput(session: TerminalSession, stream: TerminalOutputStream, text: string): void {
    for (let index = 0; index < text.length;) {
      let next = Math.min(index + chunkCodeUnits, text.length);
      const codepoint = text.charCodeAt(next - 1);
      if (next < text.length && codepoint >= 0xd800 && codepoint <= 0xdbff) next += 1;
      const part = text.slice(index, next);
      session.output.push({ cursor: ++session.cursor, stream, text: part });
      session.outputSize += part.length;
      while (session.outputSize > maximumOutput) session.outputSize -= session.output.shift()!.text.length;
      index = next;
    }
  }
}
