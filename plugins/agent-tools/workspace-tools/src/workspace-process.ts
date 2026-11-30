import { sanitizeEnvironment } from "./child-process.js";
import { startDockerTerminal, type DockerTerminal, type WorkspaceDockerConfig } from "./docker-terminal.js";
import { spawnTerminalProcess, type TerminalProcess, type TerminalSpawn } from "./terminal-process.js";

type WorkspaceProcessOptions = Pick<TerminalSpawn, "mode" | "columns" | "rows" | "output" | "exit" | "outputBytes" | "closeInput"> & {
  backend: "host" | "docker";
  sessionId: string;
  root: string;
  cwd: string;
  relativeCwd: string;
  command?: string;
  signal: AbortSignal;
};

export async function startWorkspaceProcess(config: WorkspaceDockerConfig, options: WorkspaceProcessOptions): Promise<{
  process: TerminalProcess;
  docker?: DockerTerminal;
}> {
  options.signal.throwIfAborted();
  if (options.backend === "docker") {
    const docker = await startDockerTerminal(config, options);
    return { process: docker.process, docker };
  }

  const windows = process.platform === "win32";
  return {
    process: await spawnTerminalProcess({
      ...options,
      env: { ...sanitizeEnvironment(process.env), TERM: "xterm-256color" },
      file: windows ? (process.env.ComSpec || "cmd.exe") : "/bin/sh",
      args: windows
        ? ["/d", "/q", ...(options.command ? ["/s", "/c", `"${options.command}"`] : [])]
        : (options.command ? ["-c", options.command] : []),
      windowsVerbatimArguments: windows
    })
  };
}
