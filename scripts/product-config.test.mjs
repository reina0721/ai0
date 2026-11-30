import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildMarker, loadProductConfig } from "./product-config.mjs";
import { prepareProduct } from "./product-workspace.mjs";
import { composeLaunch } from "./product-compose.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "product-build-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  put("config/product.defaults.env", "PRODUCT_NAME=Sample\n");
  return { root, put };
}

test("display names, technical identities and data directories have separate precedence", t => {
  const { root, put } = fixture(t);
  put(".env", "PRODUCT_NAME=星舟\nPRODUCT_ID=night-ship\nNIGHT_SHIP_DATA_DIR=./my data\n");
  const settings = loadProductConfig({ root: join(root, "config"), env: {} });
  assert.equal(settings.projectRoot, root);
  assert.equal(settings.name, "星舟");
  assert.equal(settings.envPrefix, "NIGHT_SHIP");
  assert.equal(settings.codeName, "NightShip");
  assert.equal(settings.dataDir, join(root, "my data"));
  assert.equal(settings.dataDirSource, "dotenv");
  const overridden = loadProductConfig({ root, env: { NIGHT_SHIP_DATA_DIR: "elsewhere" } });
  assert.equal(overridden.dataDir, join(root, "elsewhere"));
  assert.equal(overridden.dataDirSource, "environment");
  put(".env", "PRODUCT_NAME=星舟\n");
  assert.throws(() => loadProductConfig({ root, env: {} }), /PRODUCT_ID/);
  for (const invalid of ["../up", "a/b", "bad.dot", "UPPER", "con"]) {
    assert.throws(() => loadProductConfig({ root, env: { PRODUCT_ID: invalid } }), /PRODUCT_ID/);
  }
});

test("generated workspace filters Git-ignored data and substitutes only explicit template tokens", t => {
  const { root, put } = fixture(t);
  for (const dir of ["apps", "packages", "plugins", "scripts"]) mkdirSync(join(root, dir));
  for (const name of ["Dockerfile", ".dockerignore", "config/product-package.json", "config/product-lock.yaml",
    "config/product-workspace.yaml", "vitest.config.ts", "tsconfig.base.json", "turbo.json"]) put(name, "{}");
  put(".gitignore", "apps/private/\n.product/\n");
  put("apps/private/config.json", "private");
  put("plugins/example/kernelbrand.extension.json", '{"feature":"kernelbrand.handshake","model":"external/Stable-Model"}');
  execFileSync("git", ["init", "-q", root]);
  const env = { PRODUCT_NAME: "星舟", PRODUCT_ID: "starboat" };
  const { workspace } = prepareProduct({ root, env });
  const example = JSON.parse(readFileSync(join(workspace, "plugins/example/starboat.extension.json"), "utf8"));
  assert.equal(example.feature, "starboat.handshake");
  assert.equal(example.model, "external/Stable-Model");
  assert.equal(existsSync(join(workspace, "apps/private/config.json")), false);
  const actual = loadProductConfig({ root: workspace, env });
  assert.equal(actual.dataDir, join(root, ".local-data", "starboat"));
  put(".gitignore", "apps/private/\n.product/\n.local-data/\n");
  const launch = composeLaunch({workspace, config: actual}, ["up", "--build"], {
    ...env, STARBOAT_PORT: "4781", STARBOAT_TEST_TOKEN: "private-fixture-value"
  });
  assert.equal(launch.env.PRODUCT_BUILD_CONTEXT, workspace);
  assert.equal(launch.env.PRODUCT_MOUNT_SOURCE, actual.dataDir);
  assert.ok(existsSync(actual.dataDir), "the launcher creates the bind source before Docker starts");
  assert.equal(launch.env.PRODUCT_PUBLISHED_PORT, "4781");
  assert.deepEqual(launch.args.slice(-2), ["up", "--build"]);
  const overlay = readFileSync(join(workspace, ".compose-process.json"), "utf8");
  assert.match(overlay, /STARBOAT_TEST_TOKEN/);
  assert.doesNotMatch(overlay, /private-fixture-value/);
  assert.throws(() => loadProductConfig({ root: workspace, env: { PRODUCT_ID: "other" } }), /Rebuild/);
  rmSync(join(root, "plugins/example/kernelbrand.extension.json"));
  prepareProduct({ root, env });
  assert.equal(existsSync(join(workspace, "plugins/example/starboat.extension.json")), false);
  rmSync(join(root, "apps/private"), { recursive: true });
  rmSync(join(root, "apps"), { recursive: true });
  symlinkSync(join(root, "config"), join(root, "apps"), "junction");
  assert.throws(() => prepareProduct({ root, env }), /symlink/);
});

test("compose down can remove a project after its build and data directory are unavailable", t => {
  const { root, put } = fixture(t);
  put("unusable", "This is a file, so it cannot be mounted as a data directory.");
  const config = loadProductConfig({ root, env: { SAMPLE_DATA_DIR: "unusable" } });
  const command = ["down", "--remove-orphans"];
  const launch = composeLaunch({ config }, command, {});
  assert.deepEqual(launch.args, ["compose", "--project-directory", root, "--project-name", "sample",
    "-f", join(root, "docker-compose.yml"), ...command]);
  assert.equal(launch.env.PRODUCT_ID, "sample");
  assert.equal(existsSync(join(root, ".product")), false);
});

test("a detached deployment retains its compiled ID and rejects a mismatched runtime ID", t => {
  const { root, put } = fixture(t);
  put(buildMarker, JSON.stringify({ version: 1, id: "ship", configuredId: "ship", name: "星舟" }));
  const deployed = loadProductConfig({ root: join(root, "config"), env: {} });
  assert.equal(deployed.name, "星舟");
  assert.equal(deployed.id, "ship");
  assert.throws(() => loadProductConfig({ root, env: { PRODUCT_ID: "boat" } }), /Rebuild/);
});
