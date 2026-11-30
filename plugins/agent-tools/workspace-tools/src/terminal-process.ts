import { spawn, type SpawnOptionsWithoutStdio } from "node:child_process";
import { createRequire } from "node:module";
import type * as NodePty from "@lydell/node-pty";
import { terminateChildTree, terminateProcessGroup } from "./child-process.js";

export type TerminalOutputStream = "stdout" | "stderr" | "pty";
export type TerminalMode = "pipe" | "pty";

export interface TerminalProcess {
  write(text: string): Promise<void>;
  resize(columns: number, rows: number): void;
  close(): Promise<void>;
}

export interface TerminalSpawn {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  mode: TerminalMode;
  columns: number;
  rows: number;
  windowsVerbatimArguments?: boolean;
  closeInput?: boolean;
  outputBytes?: (stream: "stdout" | "stderr", chunk: Buffer) => void;
  output: (stream: TerminalOutputStream, text: string) => void;
  exit: (code: number | null) => void;
}

const require = createRequire(import.meta.url);

export async function spawnTerminalProcess(options: TerminalSpawn): Promise<TerminalProcess> {
  const { file, args, cwd, env, mode, output, exit } = options;
  if (mode === "pty") {
    const pty = require("@lydell/node-pty") as typeof NodePty;
    const terminal = pty.spawn(file, options.windowsVerbatimArguments ? args.join(" ") : args, {
      cwd, env, name: "xterm-256color", cols: options.columns, rows: options.rows
    });
    let resolveExit!: () => void;
    let running = true;
    const exited = new Promise<void>(resolve => { resolveExit = resolve; });
    terminal.onData(text => output("pty", text));
    terminal.onExit(({ exitCode }) => {
      running = false;
      exit(exitCode);
      resolveExit();
    });
    return {
      async write(text) { terminal.write(text); },
      resize(columns, rows) { terminal.resize(columns, rows); },
      async close() {
        if (running) await terminateChildTree(terminal.pid, () => { if (running) terminal.kill("SIGKILL"); });
        await waitForExit(exited);
      }
    };
  }

  const spawnOptions: SpawnOptionsWithoutStdio = {
    cwd, env, windowsHide: true, detached: process.platform !== "win32",
    windowsVerbatimArguments: options.windowsVerbatimArguments
  };
  const child = spawn(file, args, spawnOptions);
  let running = true;
  const { outputBytes } = options;
  if (outputBytes) {
    child.stdout.on("data", (chunk: Buffer) => outputBytes("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => outputBytes("stderr", chunk));
  } else {
    child.stdout.setEncoding("utf8").on("data", (text: string) => output("stdout", text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => output("stderr", text));
  }
  child.stdin.on("error", () => {});
  if (options.closeInput) child.stdin.end();
  const exited = new Promise<void>(resolve => {
    child.once("close", code => {
      running = false;
      exit(code);
      resolve();
    });
    child.once("error", () => {
      running = false;
      exit(null);
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return {
    write(text) {
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(text, error => error ? reject(error) : resolve());
      });
    },
    resize() { throw new Error("Only PTY sessions can be resized"); },
    async close() {
      if (!child.pid || !running) return;
      await terminateProcessGroup(child.pid, () => child.kill());
      await waitForExit(exited);
    }
  };
}

async function waitForExit(exited: Promise<void>): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Terminal process did not exit")), 5000).unref();
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
