import { execFileSync } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { loadProductConfig } from "./product-config.mjs";

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function findPrivateIndexPaths(root) {
  const data = loadProductConfig({ root }).dataDir;
  const configured = relative(root, data).split(sep).join("/");
  const inside = configured && configured !== ".." && !configured.startsWith("../") && !isAbsolute(configured);
  const normalize = (value) => process.platform === "win32" ? value.toLowerCase() : value;
  const dataPrefix = normalize(configured);
  const tracked = git(root, ["ls-files", "--cached", "-z"]).split("\0").filter(Boolean);
  return tracked.filter((entry) => {
    const path = normalize(entry);
    if (inside && (path === dataPrefix || path.startsWith(dataPrefix + "/"))) return true;
    if (/^(?:\.local-data|\.product|agents|souls|user-plugins)(?:\/|$)/iu.test(path)) return true;
    if (/(?:^|\/)\.env(?:\.[^/]*)?$/iu.test(path) && !/(?:^|\/)\.env\.example$/iu.test(path)) return true;
    // Runtime layout also identifies forced additions under a custom data root in CI.
    return /(?:^|\/)(?:agents\/host|[^/]+\.agent\/(?:state|attachments|\.snapshots)|vault\/provider_keys\.json)(?:\/|$)/iu.test(path);
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    const blocked = findPrivateIndexPaths(root);
    if (blocked.length) {
      console.error("Private application data is in the Git index. Unstage these paths:");
      for (const path of blocked) console.error(JSON.stringify(path));
      process.exitCode = 1;
    }
  } catch (error) {
    console.error("Could not verify private data exclusions:", error.message);
    process.exitCode = 1;
  }
}
