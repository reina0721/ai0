import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync
} from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { buildMarker, loadProductConfig, loadProductEnvironment } from "./product-config.mjs";

const sourceTrees = ["apps", "packages", "plugins", "scripts"];
const rootInputs = ["tsconfig.base.json", "turbo.json", "vitest.config.ts", "Dockerfile", ".dockerignore"];
const ignoredDirs = new Set(["dist", "node_modules", "test-results", "playwright-report", "coverage", "__pycache__"]);
const textExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json", ".md", ".yaml", ".yml",
  ".css", ".html", ".sh", ".svg", ".txt", ".toml"]);

function readOptional(path) {
  try { return readFileSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function writeChanged(path, bytes) {
  if (readOptional(path)?.equals(bytes)) return;
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function gitInputs(projectRoot) {
  if (!existsSync(join(projectRoot, ".git"))) return undefined;
  const result = execFileSync("git", ["-C", projectRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard",
    "--", ...sourceTrees], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))) });
  const paths = new Set();
  for (const file of result.split("\0").filter(Boolean)) {
    for (let path = file; !paths.has(path); ) {
      paths.add(path);
      const slash = path.lastIndexOf("/");
      if (slash < 0) break;
      path = path.slice(0, slash);
    }
  }
  return paths;
}

function safePath(workspace, name) {
  const destination = resolve(workspace, name);
  if (!destination.startsWith(workspace + sep)) throw new Error("Invalid generated file path: " + name);
  for (let path = destination; path !== workspace; path = dirname(path)) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error("Unexpected generated symlink: " + path);
  }
  return destination;
}

export function prepareProduct(options = {}) {
  const config = loadProductConfig(options);
  const { projectRoot, id, envPrefix, codeName, name } = config;
  const workspace = join(projectRoot, ".product", id);
  const watched = new Set([projectRoot, join(projectRoot, "config")]);
  const allowed = gitInputs(projectRoot);
  const files = [];
  const dependencyHash = createHash("sha256");
  const substitutions = { kernelbrand: id, KERNELBRAND: envPrefix, KernelBrand: codeName };
  const substitute = value => value.replace(/kernelbrand|KERNELBRAND|KernelBrand/g, token => substitutions[token]);
  const indexFile = join(workspace, ".product-inputs.json");
  for (const path of [dirname(workspace), workspace]) {
    if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) {
      throw new Error("Unsafe generated workspace location: " + path);
    }
  }
  const old = JSON.parse(readOptional(safePath(workspace, ".product-inputs.json"))?.toString("utf8") || "[]");
  function emit(output, bytes) {
    const path = safePath(workspace, output);
    if (output.endsWith("/package.json") || ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].includes(output)) {
      dependencyHash.update(output).update(bytes);
    }
    writeChanged(path, bytes);
    files.push(output);
  }
  function copy(input, output = input) {
    let bytes = readFileSync(safePath(projectRoot, input));
    if (textExtensions.has(extname(input))) bytes = Buffer.from(substitute(bytes.toString("utf8")));
    emit(substitute(output), bytes);
  }
  function visit(directory) {
    const absolute = safePath(projectRoot, directory);
    watched.add(absolute);
    for (const item of readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      if (item.name.startsWith(".") || item.name.endsWith(".tsbuildinfo") || ignoredDirs.has(item.name)) continue;
      const path = directory + "/" + item.name;
      if (allowed && !allowed.has(path)) continue;
      if (item.name.endsWith(".agent") || item.name.endsWith(".soul") ||
          /^(?:vault|sandboxes|user-plugins)$/.test(item.name) || /\.sqlite(?:$|-)/i.test(item.name)) continue;
      if (item.isDirectory()) visit(path);
      else if (item.isFile() && !["scripts/product.mjs", "scripts/product-workspace.mjs", "scripts/product-compose.mjs",
        "scripts/product-config.test.mjs"].includes(path)) copy(path);
    }
  }
  for (const tree of sourceTrees) visit(tree);
  for (const input of rootInputs) copy(input);
  copy("config/product-package.json", "package.json");
  copy("config/product-lock.yaml", "pnpm-lock.yaml");
  copy("config/product-workspace.yaml", "pnpm-workspace.yaml");
  const configuredId = loadProductEnvironment(options).PRODUCT_ID?.trim() || undefined;
  emit(buildMarker, Buffer.from(JSON.stringify({ version: 1, id, name, configuredId }, null, 2) + "\n"));
  emit("config/product.defaults.env", Buffer.from("# Public build defaults are recorded in .product-build.json.\n"));
  const current = new Set(files);
  for (const previous of old) {
    if (!current.has(previous)) rmSync(safePath(workspace, previous), { force: true });
  }
  writeChanged(indexFile, Buffer.from(JSON.stringify(files) + "\n"));
  return { workspace, config, watched, dependencyHash: dependencyHash.digest("hex") };
}
