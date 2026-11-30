import { expect, test } from "@playwright/test";
import { startStudioTaskModel } from "./studio-task-model.js";

test("lists actual channel registrations and connects a configured external client", async ({ page, request }) => {
  const response = await request.get("/api/studio/bootstrap?mode=live");
  const { ownerToken } = await response.json();
  const headers = { "x-kernelbrand-owner-token": ownerToken };
  const providers = ["fixture.channel-provider", "fixture.channel-declaration"];
  async function setPlugins(enabled: boolean) {
    for (const id of providers) {
      const toggled = await request.post("/api/studio/plugin-enabled", { headers, data: { id, enabled } });
      expect(toggled.ok()).toBe(true);
    }
  }
  const manifest = {
    protocol_version: "0.1.0", channel_id: "fixture.console-http", channel_kind: "im_bridge",
    display_name: "外部联调客户端", venue_type: "private_1on1", latency_budget_ms: 300,
    current_audience: { scope: "only_owner", member_count: 1 },
    capabilities: { sensors: ["text"], supported_extensions: [], actuators: [] }
  };
  try {
    await page.goto("/integrations/platforms");
    const builtin = page.locator("[data-registered-channel='builtin.webchat.default']");
    const fixture = page.locator("[data-registered-channel='fixture.registered-channel']");
    const refresh = page.getByRole("button", { name: "刷新连接状态" });
    await expect(builtin).toBeVisible();
    await expect(fixture).toHaveCount(0);
    await expect(page.getByText(/QQ|Discord|Telegram|飞书|OneBot/)).toHaveCount(0);
    await setPlugins(true);
    await refresh.click();
    await expect(fixture).toBeVisible();
    await expect(page.getByText("fixture.channel-declaration")).toHaveCount(0);
    await setPlugins(false);
    await refresh.click();
    await expect(fixture).toHaveCount(0);
    await page.getByRole("button", { name: "接入外部客户端" }).click();
    const create = page.getByRole("dialog", { name: "接入外部客户端" });
    await expect(create.getByText("/protocol/v0/ws", { exact: false })).toBeVisible();
    await expect(create.getByRole("combobox")).toHaveCount(0);
    await create.getByRole("textbox", { name: "客户端名称" }).fill(manifest.display_name);
    await create.getByRole("textbox", { name: "通道 ID" }).fill(manifest.channel_id);
    await create.getByRole("button", { name: "保存客户端" }).click();
    const client = page.locator("[data-platform-id='fixture.console-http']");
    await expect(client.getByText("等待客户端连接")).toBeVisible();
    const grant = page.waitForResponse(r => r.url().endsWith("/api/studio/channel-grants") && r.request().method() === "POST");
    await client.getByRole("button", { name: "签发连接授权" }).click();
    const { token } = await (await grant).json();
    await page.getByRole("button", { name: "完成" }).click();
    const authenticated = { authorization: `Bearer ${token}` };
    const connected = await request.post("/protocol/v0/channel/connections", { headers: authenticated, data: manifest });
    expect(connected.ok()).toBe(true);
    const { session_id } = await connected.json();
    await refresh.click();
    await expect(client.getByText("在线 · 1 会话")).toBeVisible();
    expect((await request.delete(`/protocol/v0/channel/connections/${session_id}`, { headers: authenticated })).ok()).toBe(true);
    await refresh.click();
    await expect(client.getByText("等待客户端连接")).toBeVisible();
  } finally {
    await setPlugins(false);
    await request.delete("/api/admin/v1/integrations/platforms/fixture.console-http?target_instance=live", { headers });
  }
});

test("composes external page, button and submenu through host activation and removal", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap")).json();
  const plugins = bootstrap.snapshot.studioConfig.ecosystem.plugins;
  const enabled = new Set<string>();
  async function toggle(id: string, on: boolean) {
    if (on) enabled.add(id);
    else enabled.delete(id);
    const response = await request.post("/api/studio/config", {
      headers: { "x-kernelbrand-owner-token": bootstrap.ownerToken },
      data: { ecosystem: { plugins: plugins.map((p: { id: string; enabled: boolean }) =>
        ["community.page", "community.button", "community.item"].includes(p.id) ? { ...p, enabled: enabled.has(p.id) } : p) } }
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto("/community/conversation");
  const button = page.getByRole("button", { name: "附件操作" });
  const item = page.getByRole("button", { name: "选择附件" });
  await toggle("community.item", true);
  await toggle("community.button", true);
  await toggle("community.page", true);
  await button.click();
  await expect(item).toBeVisible();
  await toggle("community.item", false);
  await expect(item).toHaveCount(0);
  await expect(button).toBeVisible();
  await toggle("community.item", true);
  await expect(item).toBeVisible();
  await toggle("community.button", false);
  await expect(button).toHaveCount(0);
  await toggle("community.button", true);
  await button.click();
  await expect(item).toHaveCount(1);
  await toggle("community.page", false);
  await expect(button).toHaveCount(0);
  await expect(item).toHaveCount(0);
});

test("WebChat owns its navigation, page and composer extensions", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap")).json();
  const plugins = bootstrap.snapshot.studioConfig.ecosystem.plugins as { id: string; enabled: boolean }[];
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  async function configure(chat: boolean, tools: boolean) {
    const response = await request.post("/api/studio/config", { headers, data: { ecosystem: {
      plugins: plugins.map(p => ({ ...p, enabled: p.id === "builtin.webchat" ? chat : p.id === "community.webchat-tools" ? tools : p.enabled }))
    } } });
    expect(response.ok()).toBe(true);
  }
  try {
    await configure(true, true);
    await page.goto("/dashboard");
    const navigation = page.getByRole("navigation", { name: "控制台主导航" });
    const chat = navigation.getByRole("link", { name: "WebChat", exact: true });
    await chat.click();
    await expect(page).toHaveURL(/\/webchat$/);
    await page.getByRole("button", { name: "扩展工具" }).click();
    await expect(page.getByText("工具已打开")).toBeVisible();
    const manager = await page.context().newPage();
    await manager.goto("/capabilities/extensions");
    const webchatCard = manager.locator('[data-plugin-card="builtin.webchat"]');
    for (const facet of ["交互通道", "上行感知", "下行表达", "控制台视图"]) {
      await expect(webchatCard.getByText(facet, { exact: true })).toBeVisible();
    }
    const toggle = webchatCard.getByRole("switch");
    await toggle.click();
    await expect(chat).toHaveCount(0);
    await expect(page.getByText("工具已打开")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "页面不可用" })).toBeVisible();
    await expect(navigation.getByRole("link", { name: "追踪与沙盒调试" })).toBeVisible();
    await page.goto("/channels/stage/builtin.webchat");
    await expect(page.getByRole("heading", { name: "页面不可用" })).toBeVisible();
    await toggle.click();
    await manager.close();
    await expect(page.getByRole("button", { name: "扩展工具" })).toHaveCount(1);
    await configure(true, false);
    await expect(page.getByRole("button", { name: "扩展工具" })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "输入聊天消息" })).toBeVisible();
  } finally {
    await request.post("/api/studio/config", { headers, data: { ecosystem: { plugins } } });
  }
});

test("shows the same state forecast as the management API while its provider is mounted", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  const plugins = bootstrap.snapshot.studioConfig.ecosystem.plugins as { id: string; enabled: boolean }[];
  const providerId = "builtin.companion-homeostasis";
  expect(plugins.some(plugin => plugin.id === providerId)).toBe(true);
  async function toggle(enabled: boolean) {
    const response = await request.post("/api/studio/config", { headers, data: {
      ecosystem: { plugins: plugins.map(plugin => plugin.id === providerId ? { ...plugin, enabled } : plugin) }
    } });
    expect(response.ok()).toBe(true);
  }
  async function samples() {
    const resource = await request.get("/api/admin/v1/instance/continuous-state?target_instance=live", { headers });
    expect(resource.ok()).toBe(true);
    return (await resource.json()).samples;
  }
  try {
    await toggle(true);
    await page.goto("/soul/homeostasis");
    const forecast = page.getByRole("img", { name: "节律、即时情绪与基准心境预测" });
    await expect(forecast).toBeVisible();
    const observed = await samples();
    expect(observed).toHaveLength(24);
    const latest = await (await request.get("/api/studio/bootstrap?mode=live")).json();
    expect(latest.snapshot.homeostasisSamples).toEqual(observed);
    await toggle(false);
    await expect(forecast).toHaveCount(0);
    expect(await samples()).toEqual([]);
    await expect(page.getByRole("heading", { name: "24 小时作息活力曲线" })).toBeVisible();
  } finally {
    await request.post("/api/studio/config", { headers, data: { ecosystem: { plugins } } });
  }
});

test("Studio P0 runs direct and multi-step tasks with their selected completion condition", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const { agency } = bootstrap.snapshot.studioConfig;
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  const upstream = await startStudioTaskModel();
  const sourceId = "studio-task-fixture-source";
  const sources = "/api/admin/v1/integrations/sources";
  const live = "?target_instance=live";
  try {
    const source = await request.post(sources + live, { headers, data: {
      id: sourceId, label: "Studio task test", vendor: "Fixture", baseUrl: upstream.baseUrl,
      adapterType: "openai_compatible", supportedCapabilities: ["chat"], initialApiKey: "fixture", enabled: true
    } });
    expect(source.ok()).toBe(true);
    const located = await request.post(sources + "/" + sourceId + "/fetch-models" + live, { headers });
    expect(await located.json()).toMatchObject({ ok: true });
    const imported = await request.post(sources + "/" + sourceId + "/import-models" + live, {
      headers, data: { modelIds: [upstream.modelId] }
    });
    expect(imported.ok()).toBe(true);
    const { models } = await imported.json() as { models: Array<{ id: string }> };
    expect(models).toHaveLength(1);
    const agent = {
      specialty: "验证 Studio 交付条件",
      modelInstanceId: models[0]!.id,
      systemPrompt: "Follow the approved completion condition.",
      allowedTools: ["rag.search_docs"],
      enabled: true
    };
    const configured = await request.post("/api/studio/config", { headers, data: {
      agency: { subAgents: [
        { ...agent, id: "fixture.direct-search", name: "直接检索", executionMode: "service_executor",
          executor: { owner: "host.knowledge", name: "search", version: 1, provider: "host.knowledge" } },
        { ...agent, id: "fixture.w2-analyst", name: "多步研究", executionMode: "agent_tool_loop" }
      ] }
    } });
    expect(configured.ok()).toBe(true);
    await page.goto("/capabilities/agents");
    const title = page.getByRole("textbox", { name: "任务目标" });
    const create = page.getByRole("button", { name: "派发任务" });
    const tasks = [
      { agentName: "直接检索", goal: "直接检索测试的资料", condition: undefined },
      { agentName: "多步研究", goal: "起草只交付文本的报告", condition: "交付文本" },
      { agentName: "多步研究", goal: "查询用于多步研究的资料", condition: "执行知识库检索" },
      { agentName: "多步研究", goal: "缺少回执的检索", condition: "执行知识库检索", pendingReview: true }
    ];
    for (const { agentName, goal, condition, pendingReview } of tasks) {
      await page.getByRole("combobox", { name: "专项子代理" }).click();
      await page.getByRole("option", { name: agentName, exact: true }).click();
      await title.fill(goal);
      if (condition) {
        await page.getByRole("combobox", { name: "交付条件" }).click();
        await page.getByRole("option", { name: condition, exact: true }).click();
      }
      await create.click();
      const task = page.locator("[data-task-card]", { hasText: goal });
      await task.getByRole("button", { name: "批准执行" }).click();
      await task.getByRole("button", { name: "执行任务" }).click();
      if (pendingReview) {
        await expect(task.getByText("已暂停", { exact: true })).toBeVisible();
        await expect(task).toContainText("执行结果未知，等待核查");
        continue;
      }
      await expect(task.getByText("已完成并归档", { exact: true })).toBeVisible();
      if (condition === "交付文本") await expect(task).toContainText("已生成研究草稿。");
      else {
        await expect(task).toContainText("检索完成，0 个片段");
        await task.getByText("查看检索回执", { exact: true }).click();
        await expect(task.getByText(`查询词「${goal}」`, { exact: true })).toBeVisible();
        await expect(task.getByText(/事件 evt_task_/)).toBeVisible();
      }
    }
    await page.reload();
    for (const { goal, pendingReview } of tasks) {
      const status = pendingReview ? "已暂停" : "已完成并归档";
      await expect(page.locator("[data-task-card]", { hasText: goal }).getByText(status, { exact: true })).toBeVisible();
    }
  } finally {
    try {
      await request.post("/api/studio/config", { headers, data: { agency: { subAgents: agency.subAgents } } });
      await request.delete(sources + "/" + sourceId + live, { headers });
    } finally {
      await upstream.close();
    }
  }
});
