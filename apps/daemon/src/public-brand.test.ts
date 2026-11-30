import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadProductConfig } from "../../../scripts/product-config.mjs";
import { createUnifiedDaemonHttpApp } from "./daemon-http.js";
import { lifecycleFixture } from "./test-support/lifecycle.js";

it("serves only the public identity and safely renders the configured name on every console entry", async ctx => {
  const { id } = loadProductConfig();
  vi.stubEnv("PRODUCT_ID", id);
  vi.stubEnv("PRODUCT_NAME", "行舟 <&>");
  vi.stubEnv("PRIVATE_TEST_SECRET", "private-test-sentinel");
  ctx.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { runtime, instancesRoot } = lifecycleFixture(ctx);
  const consoleDistDir = join(instancesRoot, "console-fixture");
  const app = createUnifiedDaemonHttpApp(runtime, { consoleDistDir });
  const metadata = await app.request("/api/public/v1/brand");
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toEqual({ name: "行舟 <&>", id });
  expect(await (await app.request("/")).text()).toContain("行舟 &lt;&amp;&gt; · 守护进程");

  mkdirSync(consoleDistDir);
  writeFileSync(join(consoleDistDir, "index.html"),
    '<meta name="application-name" content="Old name" /><title>Old name</title>');
  for (const path of ["/", "/index.html", "/system/storage"]) {
    const html = await (await app.request(path)).text();
    expect(html).toContain("<title>行舟 &lt;&amp;&gt; · 控制台</title>");
    expect(html).not.toContain("private-test-sentinel");
  }
});
