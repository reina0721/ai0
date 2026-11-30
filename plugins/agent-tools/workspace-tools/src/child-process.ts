import { spawn } from "node:child_process";

const SENSITIVE_ENV_KEY = /(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|VAULT|CREDENTIAL)/iu;

export function sanitizeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !SENSITIVE_ENV_KEY.test(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

export function terminateChildTree(pid: number | undefined, killChild: () => void): Promise<void> {
  if (process.platform === "win32" && pid !== undefined) {
    return new Promise((resolveDone) => {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore"
        });
        killer.on("close", () => {
          try { killChild(); } catch { /* ignore */ }
          resolveDone();
        });
        killer.on("error", () => {
          try { killChild(); } catch { /* ignore */ }
          resolveDone();
        });
      } catch {
        try { killChild(); } catch { /* ignore */ }
        resolveDone();
      }
    });
  }
  try {
    killChild();
  } catch {
    // Ignore already exited child
  }
  return Promise.resolve();
}

export async function terminateProcessGroup(pid: number | undefined, killChild: () => void): Promise<void> {
  if (process.platform === "win32" || pid === undefined) {
    await terminateChildTree(pid, killChild);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
