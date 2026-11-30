import { createCompositionFixtures } from "./composition-fixtures.mjs";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const consoleDir = fileURLToPath(new URL("../", import.meta.url));
const consolePort = process.env.KERNELBRAND_TEST_CONSOLE_PORT ?? "4183";
const daemonPort = process.env.KERNELBRAND_TEST_DAEMON_PORT ?? "4184";
const buildDir = process.env.KERNELBRAND_TEST_BUILD_DIR ? resolve(process.env.KERNELBRAND_TEST_BUILD_DIR) : undefined;
if (buildDir && !existsSync(join(buildDir, "index.html"))) {
  throw new Error(`Console production build is missing index.html: ${buildDir}`);
}
const scratch = mkdtempSync(join(tmpdir(), "kernelbrand-playwright-"));
const instanceDir = process.env.KERNELBRAND_TEST_INSTANCE_DIR ? resolve(process.env.KERNELBRAND_TEST_INSTANCE_DIR) : join(scratch, "agents", "test.agent");
if (basename(dirname(instanceDir)) !== "agents" || !instanceDir.endsWith(".agent")) {
  throw new Error("The test instance path must end in agents/<name>.agent inside an isolated data directory.");
}
mkdirSync(instanceDir, { recursive: true });
const processes = [
  spawn(process.execPath, ["--conditions=development", "--import", "tsx", "apps/daemon/src/cli.ts",
    "--port", buildDir ? consolePort : daemonPort], {
    cwd: workspace,
    env: {
      ...process.env,
      KERNELBRAND_PLUGINS_DIR: [createCompositionFixtures(scratch), process.env.KERNELBRAND_PLUGINS_DIR].filter(Boolean).join(delimiter),
      KERNELBRAND_DATA_DIR: dirname(dirname(instanceDir)),
      KERNELBRAND_TEST_DETERMINISTIC_MODEL: "1",
      KERNELBRAND_OWNER_TOKEN: randomUUID(),
      KERNELBRAND_HOST: "127.0.0.1",
      ...(buildDir ? { KERNELBRAND_CONSOLE_DIST_DIR: buildDir } : {}),
      KERNELBRAND_LLM_API_KEY: "",
      OPENAI_API_KEY: "",
      DEEPSEEK_API_KEY: "",
      ANTHROPIC_API_KEY: ""
    },
    stdio: "inherit",
    windowsHide: true
  })
];
if (!buildDir) {
  processes.push(spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", consolePort, "--strictPort"], {
    cwd: consoleDir,
    env: { ...process.env, KERNELBRAND_DAEMON_URL: "http://127.0.0.1:" + daemonPort },
    stdio: "inherit",
    windowsHide: true
  }));
}

let closing = false;
async function close(code) {
  if (closing) return;
  closing = true;
  await Promise.all(processes.map((child) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
    return new Promise((resolve) => {
      child.once("exit", resolve);
      child.kill();
    });
  }));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  process.exit(code);
}

for (const child of processes) {
  child.on("error", (error) => { console.error(error); void close(1); });
  child.on("exit", (code) => { void close(code ?? 1); });
}
process.on("SIGINT", () => void close(0));
process.on("SIGTERM", () => void close(0));
