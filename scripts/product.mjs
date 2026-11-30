import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { loadProductConfig, loadProductEnvironment } from "./product-config.mjs";
import { prepareProduct } from "./product-workspace.mjs";

function pnpmCommand() {
  const current = process.env.npm_execpath;
  if (current && /pnpm/i.test(basename(current))) {
    if (/\.[cm]?js$/i.test(current)) return [process.execPath, current];
    if (/\.exe$/i.test(current)) return [current];
  }
  if (process.platform === "win32") {
    for (const directory of (process.env.PATH || "").split(";")) {
      const binary = join(directory, "node_modules", "pnpm", "pnpm.exe");
      if (existsSync(binary)) return [binary];
      const script = join(directory, "node_modules", "pnpm", "bin", "pnpm.cjs");
      if (existsSync(script)) return [process.execPath, script];
    }
    const corepack = join(dirname(process.execPath), "node_modules", "corepack", "dist", "pnpm.js");
    if (existsSync(corepack)) return [process.execPath, corepack];
  }
  return ["pnpm"];
}

function runProcess(binary, args, cwd, env) {
  return new Promise((accept, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: "inherit" });
    const interrupt = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      if (code === 0) accept();
      else reject(Object.assign(new Error(`${basename(binary)} exited with ${signal || code}.`), { exitCode: code || 1 }));
    });
  });
}

function runPnpm(workspace, args, env = process.env) {
  const [binary, ...prefix] = pnpmCommand();
  return runProcess(binary, [...prefix, ...args], workspace, env);
}

async function installDependencies({ workspace, dependencyHash }, extra = []) {
  const marker = join(workspace, "node_modules", ".product-install");
  const lock = join(workspace, ".product-install.lock");
  for (;;) {
    try {
      if (!extra.length && readFileSync(marker, "utf8") === dependencyHash) return;
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    try {
      const fd = openSync(lock, "wx");
      try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
      break;
    } catch (error) { if (error.code !== "EEXIST") throw error; }
    try {
      const owner = Number(readFileSync(lock, "utf8"));
      if (owner > 0) process.kill(owner, 0);
    } catch (error) {
      if (error.code === "ESRCH") rmSync(lock, { force: true });
      else if (error.code !== "ENOENT" && error.code !== "EPERM") throw error;
    }
    await sleep(200);
  }
  try {
    await runPnpm(workspace, ["install", "--frozen-lockfile", ...extra]);
    writeFileSync(marker, dependencyHash);
  } finally { rmSync(lock, { force: true }); }
}

function runtimeEnvironment(config) {
  const merged = loadProductEnvironment();
  const result = { ...process.env };
  const prefix = config.envPrefix + "_";
  // The directory resolver reads .env itself so it can distinguish settings from process overrides.
  for (const [key, value] of Object.entries(merged)) {
    if (key.startsWith(prefix) && key !== prefix + "DATA_DIR") result[key] = value;
  }
  return result;
}

function watchSources(product) {
  const watchers = new Map();
  let timer;
  function update(current) {
    for (const [dir, watcher] of watchers) {
      if (!current.watched.has(dir)) { watcher.close(); watchers.delete(dir); }
    }
    for (const dir of current.watched) {
      if (watchers.has(dir)) continue;
      watchers.set(dir, watch(dir, (_type, name) => {
        if (!name || name.startsWith(".") || name === "node_modules" || name === "dist" || name.endsWith(".tsbuildinfo")) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          try {
            if (loadProductConfig().id !== product.config.id) throw new Error("Product ID changed. Restart development for the new identity.");
            update(prepareProduct());
          } catch (error) { console.error(error.message); }
        }, 100);
      }));
    }
  }
  update(product);
  return () => { clearTimeout(timer); for (const watcher of watchers.values()) watcher.close(); };
}

async function main([command, ...args]) {
  const config = loadProductConfig();
  if (command === "info") {
    console.log(JSON.stringify({ name: config.name, id: config.id, envPrefix: config.envPrefix, dataDir: config.dataDir }, null, 2));
    return;
  }
  if (command === "path") { console.log(join(config.projectRoot, ".product", config.id)); return; }
  if (!["prepare", "install", "run", "exec"].includes(command)) throw new Error("Expected prepare, install, run, exec, path or info.");
  const product = prepareProduct();
  if (command === "prepare") { console.log(product.workspace); return; }
  if (command === "install") { await installDependencies(product, args); return; }
  const [task] = args;
  if (!task) throw new Error("Supply a workspace task or executable.");
  if (command === "run" && task === "start" && !existsSync(join(product.workspace, "apps/daemon/dist/cli.js"))) {
    throw new Error(`No build exists for PRODUCT_ID "${config.id}". Run pnpm build for this product before starting it.`);
  }
  await installDependencies(product);
  if (command === "run" && task === "agent") {
    const loader = createRequire(join(product.workspace, "package.json")).resolve("tsx");
    const caller = process.env.INIT_CWD;
    const cwd = caller && isAbsolute(caller) ? caller : process.cwd();
    await runProcess(process.execPath, ["--conditions=development", "--import", pathToFileURL(loader).href,
      join(product.workspace, "apps/daemon/src/agent-cli.ts"), ...args.slice(1)], cwd, runtimeEnvironment(config));
    return;
  }
  const stop = command === "run" && (task === "dev" || task.startsWith("dev:")) ? watchSources(product) : undefined;
  try { await runPnpm(product.workspace, [command, ...args], runtimeEnvironment(config)); }
  finally { stop?.(); }
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = error.exitCode || 1; }
