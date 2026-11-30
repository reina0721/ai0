import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { loadProductConfig } from "./product-config.mjs";

function contains(root, candidate) {
  const rel = relative(root, candidate);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function existingParent(path) {
  let current = path;
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = dirname(current);
    if (parent === current) throw new Error("数据目录的父目录不可用。");
    current = parent;
  }
  return current;
}

function worktree(path) {
  let current = path;
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function gitStatus(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync("git", ["-C", root, ...args], {
    env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"]
  });
  if (result.error || result.status === null) throw new Error("无法验证数据目录的 Git 状态。");
  return result;
}

/** Check the entire directory even before it exists. Never print its contents or Git output. */
export function validateDataDirectory(input, projectRoot) {
  if (typeof input !== "string" || !input.trim() || /[\x00-\x1f]/u.test(input)) {
    throw new Error("请输入有效的本地数据目录。");
  }
  const project = realpathSync(projectRoot);
  const candidate = resolve(project, input);
  const parent = existingParent(candidate);
  const physicalParent = realpathSync(parent);
  const physical = resolve(physicalParent, relative(parent, candidate));
  if (!lstatSync(physicalParent).isDirectory() || contains(physical, project) ||
      physical === parse(physical).root || physical.split(sep).some(part => part.toLowerCase() === ".git")) {
    throw new Error("不能将项目目录、其上级目录、文件或 Git 元数据目录用作数据目录。");
  }
  // A link in an ignored checkout directory must not redirect writes to tracked files.
  if (relative(candidate, physical) !== "") throw new Error("数据目录路径不能经过符号链接或目录联接。");
  if (contains(project, physical)) {
    const first = relative(project, physical).split(sep)[0].toLowerCase();
    if ([".product", "apps", "packages", "plugins", "scripts", "config", "node_modules"].includes(first)) {
      throw new Error("源码、构建输入和生成工作区内不能保存运行数据。");
    }
  }
  const repo = worktree(parent);
  if (repo) {
    const path = relative(repo, physical).split(sep).join("/");
    if (!path || gitStatus(repo, ["check-ignore", "--no-index", "-q", "--", "./" + path + "/"]).status !== 0) {
      throw new Error("仓库中的数据目录必须整目录被 Git 忽略。");
    }
    const tracked = gitStatus(repo, ["--literal-pathspecs", "ls-files", "--cached", "-z", "--", path]);
    if (tracked.status !== 0 || tracked.stdout.length) throw new Error("所选目录包含 Git 已跟踪的文件，或其状态无法验证。");
  } else if (contains(project, physical) && !contains(join(project, ".local-data"), physical)) {
    throw new Error("未检测到 Git 工作区，项目内仅允许使用 .local-data 下的数据目录。");
  }
  accessSync(physicalParent, constants.W_OK);
  return physical;
}

let defaultDirectory;
/** The running process keeps its initial directory until restart. */
export function resolveProductDataDirectory() {
  if (!defaultDirectory) {
    const product = loadProductConfig();
    defaultDirectory = validateDataDirectory(product.dataDir, product.projectRoot);
  }
  return defaultDirectory;
}

/** Private files must not alias tracked files elsewhere via junctions, symlinks or hard links. */
export function checkPrivateTree(directory) {
  if (!lstatSync(directory, { throwIfNoEntry: false })) return;
  const pending = [directory];
  while (pending.length) {
    const path = pending.pop();
    const entry = lstatSync(path, { throwIfNoEntry: false });
    // Another running instance may finish an atomic save during this scan.
    if (!entry) continue;
    if (entry.isSymbolicLink() || (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))) {
      throw new Error("运行数据中存在链接或特殊文件，无法确认写入只发生在数据目录中。");
    }
    if (entry.isDirectory()) {
      let children;
      try { children = readdirSync(path); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      for (const name of children) {
        if (name.toLowerCase() === ".git") throw new Error("运行数据中不能包含嵌套 Git 仓库。");
        pending.push(join(path, name));
      }
    }
  }
}
