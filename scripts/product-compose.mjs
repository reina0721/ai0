import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateDataDirectory } from "./data-directory.mjs";
import { loadProductEnvironment } from "./product-config.mjs";
import { prepareProduct } from "./product-workspace.mjs";

export function composeLaunch({ workspace, config }, command, processEnv = process.env) {
  const { id, name, projectRoot, envPrefix, dataDir } = config;
  const prefix = envPrefix + "_";
  const source = validateDataDirectory(dataDir, projectRoot);
  const override = join(workspace, ".compose-process.json");
  const processKeys = Object.keys(processEnv).filter(key => key.startsWith(prefix) && /^[A-Z_0-9]+$/.test(key));
  writeFileSync(override, JSON.stringify({ services: { runtime: { environment: processKeys } } }));
  const args = ["compose", "--project-directory", projectRoot, "--project-name", id,
    "-f", join(projectRoot, "docker-compose.yml"), "-f", override, ...command];
  const effective = loadProductEnvironment({ root: projectRoot, env: processEnv });
  const env = { ...processEnv, PRODUCT_NAME: name, PRODUCT_ID: id, PRODUCT_BUILD_CONTEXT: workspace,
    PRODUCT_MOUNT_MODE: "dedicated", PRODUCT_MOUNT_SOURCE: source,
    PRODUCT_PUBLISHED_PORT: effective[prefix + "PORT"] || "4173" };
  return { args, env };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { args, env } = composeLaunch(prepareProduct(), process.argv.slice(2));
    const result = spawnSync("docker", args, { env, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
