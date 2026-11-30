import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test("diagnoses a TS project and applies an inspected container edit from the developer workspace", async ({
  page,
  request
}) => {
  test.setTimeout(180_000);
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-browser-workspace-"));
  const before = 'export const answer = "wrong";\n';
  const after = "export const answer = 42;\n";
  const bootstrap = await (await request.get("/api/studio/bootstrap")).json();
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  const plugins: { id: string; enabled: boolean }[] = bootstrap.snapshot.studioConfig.ecosystem.plugins;
  const configPath = "/api/admin/v1/extensions/builtin.workspace-tools/config?target_instance=live";
  const original = await (await request.get(configPath, { headers })).json();
  async function configure(url: string, method: string, data: Record<string, unknown>) {
    const res = await request.fetch(url, { method, headers, data });
    expect(res.ok(), await res.text()).toBeTruthy();
  }
  try {
    writeFileSync(join(root, "lib.ts"), before);
    writeFileSync(
      join(root, "main.ts"),
      'import {answer} from "./lib";\nexport const value: number = answer;\n'
    );
    writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}');
    writeFileSync(
      join(root, "check.mjs"),
      'import {strictEqual} from "node:assert";\nimport {answer} from "./lib.ts";\nstrictEqual(answer,42);\nconsole.log("workspace-check-passed");\n'
    );
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    await configure("/api/studio/config", "POST", {
      ecosystem: {
        plugins: plugins.map((p) => (p.id === "builtin.workspace-tools" ? { ...p, enabled: true } : p))
      }
    });
    await configure(configPath, "PUT", {
      config: {
        workspace_root: root,
        enable_write_edit: true,
        enable_command_execution: true,
        ...(process.platform === "win32"
          ? { docker_wsl_distribution: process.env.KERNELBRAND_TEST_DOCKER_WSL ?? "Ubuntu-24.04" }
          : {}),
        docker_image: process.env.KERNELBRAND_TEST_DOCKER_IMAGE ?? "kernelbrand-terminal-fixture:local"
      }
    });
    await page.goto("/system/workspace");
    const file = page.getByRole("textbox", { name: "代码文件" });
    const diagnostics = page.getByRole("button", { name: "诊断", exact: true });
    await file.fill("main.ts");
    await diagnostics.click();
    await expect(page.getByText("1 项诊断")).toBeVisible();
    await page.getByLabel("代码行", { exact: true }).fill("2");
    await page.getByLabel("代码列", { exact: true }).fill("31");
    await page.getByRole("button", { name: "转到定义" }).click();
    await expect(page.getByRole("button", { name: /lib\.ts · 1:/ })).toBeVisible();
    await page.getByRole("combobox", { name: "终端模式" }).click();
    await page.getByRole("option", { name: "管道", exact: true }).click();
    await page.getByRole("button", { name: "启动终端" }).click();
    await expect(page.getByText("docker · pipe · running")).toBeVisible({ timeout: 40_000 });
    await page
      .getByRole("textbox", { name: "终端命令" })
      .fill("echo 'export const answer = 42;' > lib.ts && node check.mjs");
    await page.getByRole("button", { name: "发送输入" }).click();
    await expect(page.getByLabel("终端输出")).toContainText("workspace-check-passed");
    await page.reload();
    await expect(page.getByLabel("终端输出")).toContainText("workspace-check-passed");
    await page.getByRole("button", { name: "停止并预览容器改动" }).click();
    await expect(page.getByLabel("逐文件差异")).toContainText("+export const answer = 42;", {
      timeout: 40_000
    });
    expect(readFileSync(join(root, "lib.ts"), "utf8")).toBe(before);
    await page.getByRole("button", { name: "确认写回工作区" }).click();
    await expect(page.getByText("变更已写入工作区")).toBeVisible();
    expect(readFileSync(join(root, "lib.ts"), "utf8")).toBe(after);
    await file.fill("main.ts");
    await diagnostics.click();
    await expect(page.getByText("0 项诊断")).toBeVisible();
    await page.getByRole("button", { name: "查看 Git 差异" }).click();
    await expect(page.getByLabel("Git 差异", { exact: true })).toContainText("+export const answer = 42;");
    await page.getByRole("button", { name: "关闭终端" }).click();
  } finally {
    try {
      await configure(configPath, "PUT", { config: original.config ?? {} });
      await configure("/api/studio/config", "POST", { ecosystem: { plugins } });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
