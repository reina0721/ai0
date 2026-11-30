import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateDataDirectory } from "./data-directory.mjs";
import { loadProductConfig, loadProductEnvironment } from "./product-config.mjs";
import { prepareProduct } from "./product-workspace.mjs";

export function composeLaunch({ workspace, config }, command, processEnv = process.env) {
  const { id, name, projectRoot, envPrefix, dataDir } = config;
  const baseArgs = ["compose", "--project-directory", projectRoot, "--project-name", id,
    "-f", join(projectRoot, "docker-compose.yml")];
  const productEnv = { ...processEnv, PRODUCT_NAME: name, PRODUCT_ID: id };
  if (command[0] === "down") {
    // Compose identifies running resources by project name. No build or writable bind mount is needed.
    return { args: [...baseArgs, ...command], env: productEnv };
  }
  const prefix = envPrefix + "_";
  const source = validateDataDirectory(dataDir, projectRoot);
  if (command[0] === "up" || command[0] === "run") {
    // Create the bind source as the invoking user before the Docker daemon can create it as root.
    mkdirSync(source, { recursive: true, mode: 0o700 });
  }
  const override = join(workspace, ".compose-process.json");
  const processKeys = Object.keys(processEnv).filter(key => key.startsWith(prefix) && /^[A-Z_0-9]+$/.test(key));
  writeFileSync(override, JSON.stringify({ services: { runtime: { environment: processKeys } } }));
  const args = [...baseArgs, "-f", override, ...command];
  const effective = loadProductEnvironment({ root: projectRoot, env: processEnv });
  const env = { ...productEnv, PRODUCT_BUILD_CONTEXT: workspace,
    PRODUCT_MOUNT_MODE: "dedicated", PRODUCT_MOUNT_SOURCE: source,
    PRODUCT_PUBLISHED_PORT: effective[prefix + "PORT"] || "4173" };
  return { args, env };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const command = process.argv.slice(2);
    const product = command[0] === "down" ? { config: loadProductConfig() } : prepareProduct();
    const { args, env } = composeLaunch(product, command);
    const result = spawnSync("docker", args, { env, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
