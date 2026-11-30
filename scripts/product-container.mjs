import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProductConfig } from "./product-config.mjs";

const { id, envPrefix } = loadProductConfig();
process.env[envPrefix + "_HOST"] = "0.0.0.0";
process.env[envPrefix + "_PORT"] = "4173";
if (process.env.PRODUCT_MOUNT_MODE) {
  process.env[envPrefix + "_DATA_DIR"] = process.env.PRODUCT_MOUNT_MODE === "dedicated"
    ? "/var/lib/product" : join("/var/lib/product", id);
}
const cli = new URL("../apps/daemon/dist/cli.js", import.meta.url);
process.argv.splice(1, 1, fileURLToPath(cli), "--serve-console");
await import(cli.href);
