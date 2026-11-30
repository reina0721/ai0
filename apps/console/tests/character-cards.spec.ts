import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("authors and saves a blank card, then edits and exports one of two independent instances", async ({ page, request }) => {
  page.setDefaultTimeout(10_000);
  const bootstrap = await request.get("/api/studio/bootstrap?mode=live");
  expect(bootstrap.ok()).toBe(true);
  const { ownerToken, snapshot } = await bootstrap.json();
  const headers = { "x-ai0-owner-token": ownerToken };
  const originalId = snapshot.availableInstances?.find((instance: { active: boolean }) => instance.active)?.id;
  const prefix = "card-e2e-" + Date.now().toString(36);
  const first = prefix + "-a";
  const second = prefix + "-b";
  const name = "河湾记录员";
  const editedName = "河湾夜班记录员";
  const originalPrompt = "按时间记录水位。";
  const editedPrompt = "按小时记录夜间水位。";
  const advanced = {
    first_mes: "今天的水位怎么样？",
    alternate_greetings: ["请打开日志。\n按时间排序。"],
    character_book: { entries: [{ content: "涨潮时标明时间。", vendorFlag: true }] }
  };
  const authoringHelp = "写清目标、工作方式和持续遵守的边界。这段文本排在身份提示最前面。";

  try {
    await page.goto("/soul/distiller?mode=live");
    await page.locator("[data-character-import-content]").fill(JSON.stringify({
      spec: "chara_card_v3", spec_version: "3.0",
      data: { name: "导入预览样本", system_prompt: originalPrompt, ...advanced,
        extensions: { "vendor.fixture": { cadence: "hourly", flags: ["keep-on-import"] } } }
    }));
    await page.getByRole("button", { name: "预览导入" }).click();
    await expect(page.locator("[data-character-preview]")).toContainText(originalPrompt);
    await expect(page.locator("[data-character-preview]")).toContainText("导入预览样本");
    await page.getByText("高级角色卡字段").click();
    await expect(page.getByRole("textbox", { name: "开场白", exact: true })).toHaveValue(advanced.first_mes);
    await expect(page.getByText("保留卡片扩展 vendor.fixture")).toBeVisible();

    await page.getByRole("button", { name: "新建空白卡" }).click();
    await page.getByRole("dialog", { name: "丢弃未保存的角色卡修改" }).getByRole("button", { name: "确认" }).click();
    await page.getByRole("textbox", { name: "角色名称" }).fill(name);
    const systemPrompt = page.getByRole("textbox", { name: "系统提示词" });
    await expect(systemPrompt).toHaveAccessibleDescription(authoringHelp);
    await systemPrompt.fill(originalPrompt);
    await page.getByRole("textbox", { name: "角色描述" }).fill("在河湾观测水位。");
    await page.getByRole("textbox", { name: "性格" }).fill("耐心、先核对记录。");
    await page.getByRole("textbox", { name: "场景" }).fill("值守河湾观测站。");
    await expect(page.locator("[data-character-preview] pre")).toHaveText(
      originalPrompt + "\n\n在河湾观测水位。\n\n耐心、先核对记录。\n\n值守河湾观测站。"
    );
    await page.getByText("高级角色卡字段").click();
    await page.getByRole("textbox", { name: "开场白", exact: true }).fill(advanced.first_mes);
    await page.getByRole("button", { name: "添加备选开场白" }).click();
    await page.getByRole("textbox", { name: "备选开场白 1" }).fill(advanced.alternate_greetings[0]!);
    await page.getByRole("textbox", { name: "世界书（JSON）" }).fill(JSON.stringify(advanced.character_book));
    await page.getByRole("button", { name: "保存到角色库" }).click();
    await expect(page.getByRole("combobox", { name: "已保存的角色卡" })).toContainText(name);

    await page.goto("/system/settings?mode=live");
    await page.getByRole("combobox", { name: "角色来源" }).click();
    await page.getByRole("option", { name: "从角色库选择" }).click();
    await page.getByRole("combobox", { name: "角色库卡片" }).click();
    await page.getByRole("option", { name, exact: true }).click();
    await expect(page.locator("[data-character-preview]")).toContainText(originalPrompt);

    for (const slug of [first, second]) {
      await page.getByRole("textbox", { name: "实例目录名" }).fill(slug);
      await page.getByRole("button", { name: "新建实例", exact: true }).click();
      await expect(page.locator(`[data-character-instance="${slug}.agent"]`)).toContainText(name);
    }
    await page.getByRole("combobox", { name: "当前存档" }).click();
    await page.getByRole("option", { name: `${name} · ${first}.agent`, exact: true }).click();
    await expect(page.locator(`[data-character-instance="${first}.agent"]`)).toHaveAttribute("data-active", "true");

    await page.goto("/soul/persona?mode=live");
    await expect(page.getByRole("textbox", { name: "角色名称" })).toHaveValue(name);
    await page.getByRole("textbox", { name: "角色名称" }).fill(editedName);
    await page.getByRole("textbox", { name: "系统提示词" }).fill(editedPrompt);
    await expect(page.locator("[data-character-preview]")).toContainText(editedPrompt);
    await page.getByRole("combobox", { name: "当前存档" }).click();
    await page.getByRole("option", { name: `${name} · ${second}.agent`, exact: true }).click();
    await page.getByRole("dialog", { name: "有未保存的更改" }).getByRole("button", { name: "继续编辑" }).click();
    await expect(page.getByRole("textbox", { name: "角色名称" })).toHaveValue(editedName);
    await page.getByRole("button", { name: "保存设定" }).click();
    await expect(page.getByText("当前实例角色卡已保存")).toBeVisible();

    await page.goto("/system/settings?mode=live");
    const downloadCard = async (slug: string) => {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator(`[data-character-instance="${slug}.agent"]`).getByRole("button", { name: "导出当前角色卡" }).click()
      ]);
      expect(download.suggestedFilename()).toBe(slug + ".ccv3.json");
      return JSON.parse(await readFile(await download.path(), "utf8"));
    };
    const exportedFirst = await downloadCard(first);
    const exportedSecond = await downloadCard(second);
    expect(exportedFirst).toMatchObject({ data: { name: editedName, system_prompt: editedPrompt, ...advanced } });
    expect(exportedSecond).toMatchObject({ data: { name, system_prompt: originalPrompt, ...advanced } });
    expect(JSON.stringify(exportedSecond)).not.toContain(authoringHelp);
  } finally {
    if (originalId) {
      const restored = await request.post("/api/admin/v1/instances/select", { headers, data: { id: originalId }, timeout: 5_000 });
      expect(restored.ok()).toBe(true);
    }
  }
});
