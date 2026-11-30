import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { IsolatedWorkspaceCopy } from "./container-workspace.js";
import { spawnTerminalProcess, type TerminalProcess, type TerminalSpawn } from "./terminal-process.js";
import { sanitizeEnvironment } from "./child-process.js";

const exec = promisify(execFile);
const leaseSeconds = 30 * 60;

export interface WorkspaceDockerConfig {
  readonly docker_image?: string;
  readonly docker_wsl_distribution?: string;
}

type DockerTerminalOptions = Pick<TerminalSpawn, "mode" | "columns" | "rows" | "output" | "exit" | "outputBytes" | "closeInput"> & {
  sessionId: string;
  root: string;
  relativeCwd: string;
  command?: string;
  signal: AbortSignal;
};

function dockerEnvironment(): NodeJS.ProcessEnv {
  const env = sanitizeEnvironment(process.env);
  for (const key of Object.keys(env)) {
    if (/^DOCKER_/iu.test(key)) delete env[key];
  }
  if (process.platform === "win32") env.WSL_UTF8 = "1";
  return env;
}

class DockerClient {
  constructor(private readonly distribution?: string) {}

  invocation(args: string[]) {
    const localArgs = ["--context", "default", ...args];
    if (!this.distribution) return { file: "docker", args: localArgs };
    return { file: "wsl.exe", args: ["-d", this.distribution, "--exec", "docker", ...localArgs] };
  }

  async run(args: string[], signal?: AbortSignal, timeout = 30_000): Promise<string> {
    const invocation = this.invocation(args);
    try {
      const { stdout } = await exec(invocation.file, invocation.args, {
        windowsHide: true, encoding: "utf8", env: dockerEnvironment(), signal, timeout, maxBuffer: 65_536
      });
      return stdout.trim();
    } catch (error) {
      signal?.throwIfAborted();
      const { stderr, message } = error as { stderr?: string; message?: string };
      throw new Error(`Docker ${args[0]} failed: ${stderr?.trim() || message || String(error)}`, { cause: error });
    }
  }

  async hostPath(path: string, signal?: AbortSignal): Promise<string> {
    if (!this.distribution) return path.replaceAll("\\", "/");
    const result = await exec("wsl.exe", ["-d", this.distribution, "--exec", "wslpath", "-a", "-u", path], {
      windowsHide: true, encoding: "utf8", env: dockerEnvironment(), signal, timeout: 15_000
    });
    return result.stdout.trim();
  }
}

export interface DockerTerminal {
  readonly process: TerminalProcess;
  stop(): Promise<void>;
  changes(signal: AbortSignal): Promise<ReturnType<IsolatedWorkspaceCopy["changes"]>>;
  dispose(): Promise<void>;
}

export async function startDockerTerminal(config: WorkspaceDockerConfig, options: DockerTerminalOptions): Promise<DockerTerminal> {
  const image = config.docker_image?.trim() || "node:24-alpine";
  if (!/^[a-z0-9][a-z0-9./:@_-]{0,254}$/u.test(image)) throw new Error("Invalid Docker image reference");
  const distribution = config.docker_wsl_distribution?.trim();
  if (distribution && (process.platform !== "win32" || !/^[\w.-]{1,100}$/u.test(distribution))) {
    throw new Error("Invalid Windows WSL Docker distribution");
  }
  const client = new DockerClient(distribution);
  const imageId = await client.run(["image", "inspect", "--format", "{{.Id}}", image], options.signal);
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) throw new Error("Docker returned an invalid local image ID");
  const copy = new IsolatedWorkspaceCopy(options.root);
  const name = `kernelbrand-workspace-${options.sessionId}`;
  let connection: TerminalProcess | undefined;
  let created = false;
  let disposed: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  const dispose = () => {
    disposed ??= (async () => {
      try {
        if (created) await client.run(["rm", "--force", "--volumes", name]).catch(error => {
          if (!(error instanceof Error) || !error.message.includes("No such container")) throw error;
        });
      } finally {
        try {
          await connection?.close();
        } finally {
          copy.dispose();
        }
      }
    })();
    return disposed;
  };
  try {
    const cwd = options.relativeCwd === "." ? "/workspace" : `/workspace/${options.relativeCwd}`;
    const shellArgs = options.command ? ["-c", options.command] : [];
    const create = [
      "create", "--interactive", ...(options.mode === "pty" ? ["--tty"] : []),
      "--pull", "never", "--name", name, "--label", "kernelbrand.workspace-terminal=true",
      "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--pids-limit", "128", "--memory", "512m", "--cpus", "2",
      "--workdir", cwd, "--env", "TERM=xterm-256color",
      "--entrypoint", "/bin/sh", imageId, "-c",
      'case "$(timeout --help 2>&1)" in *--foreground*) exec timeout --foreground -k 3 "$@";; esac; exec timeout -k 3 "$@"',
      "kernelbrand-terminal", String(leaseSeconds), "/bin/sh", ...shellArgs
    ];
    // Do not interrupt create after issuing it. Cleanup needs to know whether Docker retained the container.
    options.signal.throwIfAborted();
    created = true;
    await client.run(create);
    options.signal.throwIfAborted();
    const seed = await client.hostPath(copy.seed, options.signal);
    await client.run(["cp", seed + "/.", name + ":/workspace"], options.signal);
    const invocation = client.invocation(["start", "--attach", "--interactive", name]);
    connection = await spawnTerminalProcess({ ...options, ...invocation, cwd: tmpdir(), env: dockerEnvironment() });
    return {
      process: connection,
      stop() {
        stopped ??= client.run(["stop", "--time", "1", name]).then(() => undefined);
        return stopped;
      },
      async changes(signal) {
        mkdirSync(copy.output, { recursive: true });
        const destination = await client.hostPath(copy.output, signal);
        await client.run(["cp", name + ":/workspace/.", destination], signal);
        return copy.changes();
      },
      dispose
    };
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}
