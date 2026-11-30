import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseEnv } from "node:util";
import { loadProductConfig, type ProductConfigOptions } from "../../../scripts/product-config.mjs";
import { checkPrivateTree, resolveProductDataDirectory, validateDataDirectory } from "../../../scripts/data-directory.mjs";

function dotenvText(path: string): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return "";
  if (!entry.isFile() || entry.nlink !== 1) throw new Error("项目 .env 必须是独立的普通文件。");
  return readFileSync(path, "utf8");
}

// Match complete assignments (including multiline quoted values), leaving unrelated
// credentials, comments, line endings and file ordering intact.
const assignment = /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:'[^']*'|"[^"]*"|`[^`]*`|[^\r\n]*)(?:[^\r\n]*)(?:\r?\n|$)/gm;

export function validateRuntimePaths(dataDir: string, projectRoot: string, overrides: {
  instanceDir?: string; instancesRoot?: string; userPluginsDir?: string
} = {}) {
  const safe = (path: string) => validateDataDirectory(path, projectRoot);
  const explicit = overrides.instanceDir === undefined ? undefined : safe(resolve(overrides.instanceDir));
  const instancesRoot = safe(overrides.instancesRoot ? resolve(overrides.instancesRoot) : explicit ? dirname(explicit) : join(dataDir, "agents"));
  const hostDir = safe(join(explicit ? dirname(explicit) : instancesRoot, "host"));
  checkPrivateTree(hostDir);
  if (lstatSync(instancesRoot, { throwIfNoEntry: false })) {
    for (const entry of readdirSync(instancesRoot, { withFileTypes: true })) {
      if (entry.name.endsWith(".agent")) checkPrivateTree(join(instancesRoot, entry.name));
    }
  }
  if (explicit && dirname(explicit) !== instancesRoot) checkPrivateTree(explicit);
  const userPluginsDir = safe(overrides.userPluginsDir ? resolve(overrides.userPluginsDir) : join(dataDir, "user-plugins"));
  const tempRoot = safe(join(dataDir, "tmp"));
  safe(join(dataDir, "workspace-transactions"));
  return { explicitInstance: explicit, instancesRoot, hostDir, userPluginsDir, tempRoot };
}

export class DataDirectorySettings {
  readonly projectRoot: string;
  readonly activePath: string;
  readonly activeSource: "explicit" | "environment" | "dotenv" | "default";
  private readonly explicit: string | undefined;
  private readonly options: ProductConfigOptions;

  constructor(options: ProductConfigOptions = {}, explicit?: string) {
    const product = loadProductConfig(options);
    this.projectRoot = product.projectRoot;
    this.options = { ...options, root: product.projectRoot };
    this.activePath = explicit || options.root || options.env
      ? validateDataDirectory(explicit ?? product.dataDir, this.projectRoot)
      : resolveProductDataDirectory();
    this.explicit = explicit ? this.activePath : undefined;
    this.activeSource = explicit ? "explicit" : product.dataDirSource;
  }

  describe() {
    const product = loadProductConfig(this.options);
    const envKey = product.envPrefix + "_DATA_DIR";
    const configuredPath = this.explicit ?? product.dataDir;
    return {
      activePath: this.activePath, activeSource: this.activeSource, configuredPath,
      source: this.explicit ? "explicit" as const : product.dataDirSource, envKey,
      dotenvValue: parseEnv(dotenvText(join(this.projectRoot, ".env")))[envKey] ?? null,
      restartRequired: relative(configuredPath, this.activePath) !== ""
    };
  }

  setPath(value: string | null) {
    const product = loadProductConfig(this.options);
    const key = product.envPrefix + "_DATA_DIR";
    const path = value?.trim() || null;
    if (value && /[\r\n\0]/u.test(value)) throw new Error("目录必须是单行本地路径。");
    const destination = validateDataDirectory(path ?? resolve(this.projectRoot, ".local-data", product.id), this.projectRoot);
    validateRuntimePaths(destination, this.projectRoot);
    const file = join(this.projectRoot, ".env");
    const lockPath = file + ".settings-lock";
    const existing = lstatSync(lockPath, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.size !== 0)) throw new Error("配置锁路径不可用。");
    // The stable zero-byte inode contains no settings. The OS releases its SQLite
    // lock even if a process crashes; unlinking it could split concurrent writers.
    const lock = new DatabaseSync(lockPath);
    try {
      lock.exec("PRAGMA busy_timeout = 3000; BEGIN EXCLUSIVE");
      this.updateDotenv(file, key, path);
      return this.describe();
    } finally { lock.close(); }
  }

  private updateDotenv(file: string, key: string, path: string | null) {
    const original = dotenvText(file);
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    let output = original.replace(assignment, (text, _prefix: string, name: string) => name === key ? "" : text);
    if (path) {
      const quote = ["'", '"', "`"].find(character => !path.includes(character));
      if (!quote) throw new Error("当前路径包含无法保存在 .env 中的引号组合。");
      if (output && !output.endsWith("\n")) output += eol;
      output += key + "=" + quote + path + quote + eol;
      if (parseEnv(output)[key] !== path) throw new Error("当前路径无法原样保存在 .env 中。");
    }
    if (output !== original) {
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(temp, output, { mode: 0o600, flag: "wx" });
        if (dotenvText(file) !== original) throw new Error(".env 已发生变化，请重新保存。");
        renameSync(temp, file);
      } finally {
        if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
      }
    }
  }
}
