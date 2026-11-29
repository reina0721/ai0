import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";

export function resolveLspPath(root: string, path: string, allowRoot = false) {
  if (realpathSync(root) !== root) throw new Error("Language service workspace root changed");
  const result = resolveSandboxedWorkspacePath(root, path, allowRoot);
  if (realpathSync(root) !== root) throw new Error("Language service workspace root changed");
  return result;
}

const documentLimit = 4 * 1024 * 1024;
const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino;

export function readLspFile(path: string, authorize: () => string | undefined): Buffer {
  const initial = lstatSync(path);
  if (!initial.isFile()) throw new Error("Language service requires a regular file");
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const descriptor = openSync(path, flags);
  try {
    const opened = fstatSync(descriptor);
    const remainsAuthorized = () => authorize() === path && sameFile(opened, lstatSync(path));
    if (!opened.isFile() || !sameFile(initial, opened) || !remainsAuthorized()) {
      throw new Error("Language service file changed before it could be read");
    }
    if (opened.size > documentLimit) throw new Error("Document exceeds 4 MiB");
    const data = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < data.length) {
      const count = readSync(descriptor, data, length, data.length - length, length);
      if (count === 0) break;
      length += count;
    }
    const final = fstatSync(descriptor);
    if (length !== opened.size || final.mtimeMs !== opened.mtimeMs || !remainsAuthorized()) {
      throw new Error("Language service file changed while being read");
    }
    return data.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}
