import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

test("onboards a character with a model ID entered for an existing provider without models", async ({ page, request }) => {
  const bootstrap = await request.get("/api/studio/bootstrap?mode=live");
  expect(bootstrap.ok()).toBe(true);
  const { ownerToken, snapshot } = await bootstrap.json();
  const headers = { "x-kernelbrand-owner-token": ownerToken };
  const originalId = snapshot.availableInstances?.find((instance: { active: boolean }) => instance.active)?.id;
  const sourcesPath = "/api/admin/v1/integrations/sources";
  const onboardingPath = "/api/studio/onboarding";
  const sourceId = "browser-onboarding-relay";
  const sourceLabel = "Onboarding test relay";
  const otherSourceId = "browser-onboarding-with-model";
  const otherSourceLabel = "Onboarding test provider with model";
  const apiKey = "sk-browser-onboarding-fixture";
  const modelId = "relay/custom-chat-model";
  const existingModelId = "existing-chat-model";
  const name = "自定义模型角色";
  const source = {
    vendor: "Local test",
    adapterType: "openai_compatible",
    supportedCapabilities: ["chat"],
    baseUrl: "http://127.0.0.1:1/v1"
  };
  const installedSources: string[] = [];

  try {
    const relay = await request.post(sourcesPath, { headers, data: {
      ...source, id: sourceId, label: sourceLabel, initialApiKey: apiKey
    } });
    expect(relay.status()).toBe(201);
    installedSources.push(sourceId);
    const { models: initialModels } = await relay.json() as { models: Array<{ sourceId: string }> };
    expect(initialModels.filter(model => model.sourceId === sourceId)).toHaveLength(0);

    const other = await request.post(sourcesPath, { headers, data: {
      ...source, id: otherSourceId, label: otherSourceLabel, initialModels: [existingModelId]
    } });
    expect(other.status()).toBe(201);
    installedSources.push(otherSourceId);

    await page.goto("/dashboard?mode=live");
    const dialog = page.getByRole("dialog", { name: "初始化配置" });
    if (originalId) await page.locator('main [data-open-onboarding="true"]').click();
    const provider = dialog.getByRole("combobox", { name: /^服务商预设/u });
    const model = dialog.locator("#onb-model-id");
    const key = dialog.getByLabel("API Key", { exact: true });
    await provider.click();
    await page.getByRole("option", { name: otherSourceLabel, exact: true }).click();
    await key.fill(apiKey);
    await expect(model).toHaveValue(existingModelId);
    await model.fill("stale-model-id");
    await provider.click();
    await page.getByRole("option", { name: sourceLabel, exact: true }).click();
    await key.fill(apiKey);
    await expect(model).toHaveValue("");

    await dialog.getByRole("combobox", { name: "角色来源" }).click();
    await page.getByRole("option", { name: "导入角色卡", exact: true }).click();
    await dialog.locator("[data-character-import-content]").fill(JSON.stringify({
      spec: "chara_card_v3", spec_version: "3.0", data: { name }
    }));
    await dialog.getByRole("button", { name: "预览导入" }).click();
    await expect(dialog.getByRole("textbox", { name: "角色名称" })).toHaveValue(name);

    let submissions = 0;
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === onboardingPath) submissions += 1;
    });
    const save = dialog.getByRole("button", { name: "保存配置并继续" });
    await save.click();
    await expect(dialog.getByText("请输入服务商提供的对话模型 ID。", { exact: true })).toBeVisible();
    await expect(model).toBeFocused();
    expect(submissions).toBe(0);

    await model.fill(modelId);
    const saved = page.waitForResponse(response => response.request().method() === "POST" &&
      new URL(response.url()).pathname === onboardingPath);
    await save.click();
    const response = await saved;
    expect(response.ok(), await response.text()).toBe(true);
    await expect(dialog).toBeHidden();
    expect(submissions).toBe(1);

    const providers = await request.get(sourcesPath, { headers });
    expect(providers.ok()).toBe(true);
    const { models } = await providers.json() as { models: Array<{ id: string; sourceId: string; modelId: string }> };
    const savedModel = models.find(model => model.sourceId === sourceId && model.modelId === modelId);
    expect(savedModel).toBeDefined();
    const profiles = await request.get("/api/admin/v1/config/profiles", { headers });
    expect(profiles.ok()).toBe(true);
    const config = await profiles.json();
    expect(config.profiles).toContainEqual(expect.objectContaining({
      id: config.defaultProfileId,
      primaryChat: { modelInstanceId: savedModel!.id }
    }));
  } finally {
    if (originalId) {
      const restored = await request.post("/api/admin/v1/instances/select", { headers, data: { id: originalId } });
      expect(restored.ok()).toBe(true);
    }
    for (const id of installedSources) {
      const deleted = await request.delete(`${sourcesPath}/${id}?force=true`, { headers });
      expect(deleted.ok()).toBe(true);
    }
  }
});

test("authors and saves a blank card, then edits and exports one of two independent instances", async ({ page, request }) => {
  page.setDefaultTimeout(10_000);
  const bootstrap = await request.get("/api/studio/bootstrap?mode=live");
  expect(bootstrap.ok()).toBe(true);
  const { ownerToken, snapshot } = await bootstrap.json();
  const headers = { "x-kernelbrand-owner-token": ownerToken };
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

test("switches a new WebChat greeting and sends only its matching worldbook entry", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  const originalId = bootstrap.snapshot.availableInstances?.find((instance: { active: boolean }) => instance.active)?.id;
  const sourceId = "browser-character-greeting";
  const slug = sourceId + "-" + Date.now().toString(36);
  const model = "browser-greeting-model";
  const first = "初次见面，欢迎来到码头。";
  const alternate = "夜班见面，灯塔还亮着。";
  const inquiry = "帮我检查今天的航海记录。";
  const answer = "核对完毕。";
  const providerRequests: string[] = [];
  const provider = createServer(async (incoming, response) => {
    let text = "";
    for await (const chunk of incoming.setEncoding("utf8")) text += chunk;
    const body = JSON.parse(text);
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }
    providerRequests.push(JSON.stringify(body.messages));
    const serialize = (delta: object, reason: string | null) => "data: " + JSON.stringify({
      id: "browser-greeting", object: "chat.completion.chunk", model,
      choices: [{ index: 0, delta, finish_reason: reason }]
    }) + "\n\n";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(serialize({ role: "assistant", content: answer }, null) + serialize({}, "stop") + "data: [DONE]\n\n");
  });
  await new Promise<void>((resolve, reject) => {
    provider.once("error", reject);
    provider.listen(0, "127.0.0.1", resolve);
  });
  async function configure(path: string, method: string, data?: object) {
    const response = await request.fetch(path, { headers, method, data });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  }
  let installed = false;
  try {
    const { cardId } = await configure("/api/admin/v1/cards", "POST", { card: {
      name: "灯塔值班员",
      first_mes: first,
      alternate_greetings: [alternate],
      character_book: { entries: [
        { keys: ["航海记录"], content: "@@is_greeting 0\nDAY-ENTRY-ONLY" },
        { keys: ["航海记录"], content: "@@is_greeting 1\nNIGHT-ENTRY-ONLY" }
      ] }
    } });
    await configure("/api/admin/v1/instances/instantiate", "POST", { cardId, slug });
    const { models } = await configure("/api/admin/v1/integrations/sources", "POST", {
      id: sourceId, label: sourceId, vendor: "Local test", adapterType: "openai_compatible",
      baseUrl: "http://127.0.0.1:" + (provider.address() as AddressInfo).port + "/v1",
      supportedCapabilities: ["chat"], initialApiKey: "test-local", initialModels: [model]
    });
    installed = true;
    await configure("/api/admin/v1/integrations/models/" + models[0].id + "/test", "POST", {});
    const profilesPath = "/api/admin/v1/config/profiles";
    const { defaultProfileId, profiles } = await configure(profilesPath, "GET");
    await configure(profilesPath, "PUT", { defaultProfileId, profiles: profiles.map((profile: { id: string }) =>
      profile.id === defaultProfileId ? { ...profile, primaryChat: { modelInstanceId: models[0].id } } : profile
    ) });

    await page.goto("/webchat?mode=live");
    const live = page.locator('[data-webchat-target="live"]');
    await expect(live.getByText(first, { exact: true })).toBeVisible();
    await live.getByRole("button", { name: "备选开场白 1" }).click();
    await expect(live.getByText(alternate, { exact: true })).toBeVisible();
    await page.reload();
    await expect(live.getByText(alternate, { exact: true })).toBeVisible();
    const requestPromise = page.waitForRequest(value =>
      value.method() === "POST" && new URL(value.url()).pathname === "/api/channel-runs");
    const receiptPromise = page.waitForResponse(value => value.ok() && value.url().endsWith("/receipt"));
    await live.getByRole("textbox", { name: "输入聊天消息" }).fill(inquiry);
    await live.getByRole("button", { name: "发送", exact: true }).click();
    const sent = await requestPromise;
    expect(sent.postDataJSON()).toMatchObject({ greeting: { index: 1 } });
    expect(sent.postData()).not.toContain(alternate);
    await receiptPromise;
    await expect(live.getByText(answer, { exact: true })).toBeVisible();
    await expect(live.getByText(alternate, { exact: true })).toHaveCount(0);
    const wire = providerRequests.find(body => body.includes(inquiry));
    expect(wire).toBeDefined();
    expect(wire).toContain("NIGHT-ENTRY-ONLY");
    expect(wire).not.toMatch(/DAY-ENTRY-ONLY|@@is_greeting/);
    expect(wire).not.toContain(first);
    expect(wire).not.toContain(alternate);
  } finally {
    if (originalId) await configure("/api/admin/v1/instances/select", "POST", { id: originalId });
    if (installed) await request.delete("/api/admin/v1/integrations/sources/" + sourceId, { headers });
    await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
  }
});
