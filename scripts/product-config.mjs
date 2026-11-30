import { existsSync, readFileSync } from "node:fs";
import { dirname, basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const moduleRoot = fileURLToPath(new URL("../", import.meta.url));
const defaultsFile = "config/product.defaults.env";
export const buildMarker = ".product-build.json";

function locateProject(start) {
  let root = resolve(start);
  while (!existsSync(join(root, defaultsFile)) && !existsSync(join(root, buildMarker))) {
    const parent = dirname(root);
    if (parent === root) throw new Error("Cannot find " + defaultsFile + " from " + start);
    root = parent;
  }
  const manifest = existsSync(join(root, buildMarker))
    ? JSON.parse(readFileSync(join(root, buildMarker), "utf8")) : undefined;
  const source = dirname(dirname(root));
  const projectRoot = manifest && basename(dirname(root)) === ".product" && existsSync(join(source, defaultsFile))
    ? source : root;
  return { projectRoot, manifest, detached: manifest !== undefined && projectRoot === root };
}

function readDotEnv(file) {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function sources({ root = moduleRoot, env = process.env } = {}) {
  const location = locateProject(root);
  const defaults = location.detached
    ? { PRODUCT_NAME: location.manifest.name, PRODUCT_ID: location.manifest.configuredId }
    : readDotEnv(join(location.projectRoot, defaultsFile));
  const dotenv = readDotEnv(join(location.projectRoot, ".env"));
  return { ...location, defaults, dotenv, env };
}

export function loadProductEnvironment(options) {
  const { defaults, dotenv, env } = sources(options);
  return { ...defaults, ...dotenv, ...env };
}

export function loadProductConfig(options) {
  const { projectRoot, manifest, defaults, dotenv, env } = sources(options);
  const name = (env.PRODUCT_NAME?.trim() || dotenv.PRODUCT_NAME?.trim() || defaults.PRODUCT_NAME?.trim());
  if (!name || name.length > 128 || /[\p{Cc}\p{Cf}]/u.test(name)) {
    throw new Error("PRODUCT_NAME must contain a nonempty single-line display name of up to 128 characters.");
  }
  const explicitId = env.PRODUCT_ID?.trim() || dotenv.PRODUCT_ID?.trim() || defaults.PRODUCT_ID?.trim();
  const id = explicitId || name.toLowerCase().replace(/[ _]+/g, "-");
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 48 ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) {
    throw new Error("Set PRODUCT_ID to a portable lowercase ASCII slug beginning with a letter (maximum 48 characters).");
  }
  if (manifest && (manifest.version !== 1 || manifest.id !== id)) {
    throw new Error(`Built product ID "${manifest.id}" does not match configured PRODUCT_ID "${id}". Rebuild for this identity.`);
  }
  const envPrefix = id.toUpperCase().replaceAll("-", "_");
  const codeName = id.split("-").map(part => part[0].toUpperCase() + part.slice(1)).join("");
  const dataKey = envPrefix + "_DATA_DIR";
  const fromEnvironment = env[dataKey]?.trim();
  const fromDotenv = dotenv[dataKey]?.trim();
  return Object.freeze({
    name, id, envPrefix, codeName, projectRoot,
    dataDir: resolve(projectRoot, fromEnvironment || fromDotenv || join(".local-data", id)),
    dataDirSource: fromEnvironment ? "environment" : fromDotenv ? "dotenv" : "default"
  });
}
