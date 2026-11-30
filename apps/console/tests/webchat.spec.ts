import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stagePath = "/webchat";
const runPath = "/api/channel-runs";

test("renders persisted turn token totals and a registered deliverable from the daemon", async ({ page, request }) => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-playwright-evidence-"));
  const file = join(root, "evidence.md");
  const after = "original\nchanged\nnew\n";
  const sha256 = createHash("sha256").update(after).digest("hex");
  const prompt = "核对交付验收 @evidence.md#L2-L2";
  writeFileSync(file, "original\nold evidence\n");
  const reply = "交付记录已保存。";
  const requests: { hasTool: boolean; sawMention: boolean }[] = [];
  const server = createServer(async (incoming, response) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body.stream) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }
    const caseRequest = JSON.stringify(body.messages).includes("核对交付验收");
    const hasTool = body.tools?.some(({ function: spec }: { function: { name: string } }) => spec.name === "agent.present_deliverable") ?? false;
    const registered = body.messages?.some((message: { role: string }) => message.role === "tool");
    if (caseRequest) requests.push({ hasTool, sawMention: JSON.stringify(body.messages).includes("old evidence") });
    const register = caseRequest && hasTool && !registered;
    if (register) writeFileSync(file, after);
    const delta = register
      ? { tool_calls: [{ index: 0, id: "register-consumer-deliverable", type: "function", function: {
        name: "agent.present_deliverable", arguments: JSON.stringify({ path: "evidence.md", title: "验收记录", description: "浏览器验证交付物" })
      } }] }
      : { content: JSON.stringify({ surface_utterance: reply, theatrical_subtext: "", masked_placeholder: "", chosen_strategy: "answer",
        interaction_frame: "serious_factual", vocal_emotion_tag: "neutral", facial_expression: "neutral", valence_impulse: "none" }) };
    const frame = (delta: object, finish: string | null) => ({ id: "fixture-evidence", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta, finish_reason: finish }] });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([frame(delta, null), { ...frame({}, register ? "tool_calls" : "stop"), usage: {
      prompt_tokens: register ? 120 : 180, completion_tokens: register ? 5 : 10,
      prompt_tokens_details: { cached_tokens: register ? 30 : 60 }
    } }].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  const plugins: { id: string; enabled: boolean }[] = bootstrap.snapshot.studioConfig.ecosystem.plugins;
  const source = "/api/admin/v1/integrations/sources";
  const sourceId = "browser-turn-evidence";
  const toolConfig = "/api/admin/v1/extensions/builtin.workspace-tools/config?target_instance=live";
  const original = await (await request.get(toolConfig, { headers })).json();
  let sourceInstalled = false;
  async function configure(url: string, method: string, data?: object) {
    const response = await request.fetch(url, { method, headers, data });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  }
  try {
    await configure("/api/studio/config", "POST", { ecosystem: { plugins: plugins.map(plugin =>
      plugin.id === "builtin.workspace-tools" ? { ...plugin, enabled: true } : plugin) } });
    await configure(toolConfig, "PUT", { config: { workspace_root: root, owner_webchat_tools: "workspace.read_file" } });
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/inference/go/openai/v1`;
    const provider = await configure(source, "POST", { id: sourceId, label: sourceId, vendor: "OpenCode Go", adapterType: "opencode_go",
      baseUrl: endpoint, supportedCapabilities: ["chat"], initialApiKey: "browser-evidence-fixture", initialModels: ["glm-5.3-flash"] });
    sourceInstalled = true;
    await configure(`/api/admin/v1/integrations/models/${provider.models[0].id}/test`, "POST", {});
    await page.goto(stagePath);
    const live = page.locator('[data-webchat-target="live"]');
    const sent = page.waitForRequest(value => value.method() === "POST" && new URL(value.url()).pathname === runPath);
    const delivered = page.waitForResponse(value => value.ok() && value.url().endsWith("/receipt"));
    await live.getByRole("textbox", { name: "输入聊天消息" }).fill(prompt);
    await live.getByRole("button", { name: "发送", exact: true }).click();
    const { requestId } = (await sent).postDataJSON();
    const receipt = await (await delivered).json();
    expect(receipt.process, JSON.stringify(requests)).toMatchObject({
      turnUsage: { inputTokens: 300, outputTokens: 15, cachedInputTokens: 90, totalTokens: 315 },
      deliverables: { files: [{ path: "evidence.md", title: "验收记录", sha256 }],
        changes: [{ path: "evidence.md", addedLines: 2, deletedLines: 1 }] }
    });
    expect(requests).toEqual([{ hasTool: true, sawMention: true }, { hasTool: true, sawMention: true }]);
    const assistant = live.locator(`[data-message-turn-id="${requestId}"][data-message-role="assistant"]`);
    const card = assistant.getByRole("region", { name: "本轮交付物" });
    for (let view = 0; view < 2; view++) {
      await expect(assistant).toHaveAttribute("data-message-status", "completed");
      await expect(card.getByText("验收记录", { exact: true })).toBeVisible();
      await card.getByText("文件摘要", { exact: true }).click();
      await expect(card.getByText(sha256, { exact: true })).toBeVisible();
      await card.getByText("工作区变更（1）", { exact: true }).click();
      await expect(card).toContainText("evidence.md +2 −1");
      const usage = live.locator(".kernelbrand-chat-usage");
      await usage.locator("summary").click();
      await expect(usage.getByText("300 / 15", { exact: true })).toBeVisible();
      await expect(usage.getByText("90", { exact: true })).toBeVisible();
      if (!view) await page.reload();
    }
    const evidenceEndpoint = `/api/admin/v1/runtime/turn-evidence/${encodeURIComponent(receipt.eventId)}`;
    const evidenceParams = new URLSearchParams({ instanceId: bootstrap.snapshot.instanceId, target_instance: "live" });
    expect((await request.get(`${evidenceEndpoint}?${evidenceParams}`)).status()).toBe(401);
    expect((await request.get(`${evidenceEndpoint}?instanceId=other-instance&target_instance=live`, { headers })).status()).toBe(404);
    expect((await request.get(`${evidenceEndpoint}?instanceId=${encodeURIComponent(bootstrap.snapshot.instanceId)}&target_instance=sandbox:console`, { headers })).status()).toBe(404);
    const consoleEvidence = page.waitForResponse(value => new URL(value.url()).pathname === evidenceEndpoint);
    await page.goto(`/system/observability?mode=live&trace=${encodeURIComponent(receipt.traceId)}`);
    const evidence = await consoleEvidence;
    expect(evidence.status()).toBe(200);
    expect(await evidence.json()).toEqual({ turnUsage: receipt.process.turnUsage, usageCoverage: receipt.process.usageCoverage,
      deliverables: receipt.process.deliverables });
    const tracePanel = page.getByRole("region", { name: "回合用量与交付物" });
    await expect(tracePanel.getByText("300", { exact: true })).toBeVisible();
    await expect(tracePanel.getByText("15", { exact: true })).toBeVisible();
    await expect(tracePanel.getByText("90", { exact: true })).toBeVisible();
    await expect(tracePanel.getByText("315", { exact: true })).toBeVisible();
    await expect(tracePanel.getByText("验收记录", { exact: true })).toBeVisible();
    await tracePanel.getByText("SHA-256", { exact: true }).click();
    await expect(tracePanel.getByText(sha256, { exact: true })).toBeVisible();
    await tracePanel.getByText("工作区变更（1）", { exact: true }).click();
    await expect(tracePanel.getByText("+2 −1", { exact: true })).toBeVisible();
    await configure("/api/admin/v1/memory/hard-forget?target_instance=live", "POST", { target_event_ids: [receipt.eventId] });
    expect((await request.get(`${evidenceEndpoint}?${evidenceParams}`, { headers })).status()).toBe(404);
  } finally {
    await Promise.allSettled([
      ...(sourceInstalled ? [configure(`${source}/${sourceId}`, "DELETE")] : []),
      configure(toolConfig, "PUT", { config: original.config ?? {} })
    ]);
    await configure("/api/studio/config", "POST", { ecosystem: { plugins } });
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("receives a persistent schedule in the same WebChat conversation and acknowledges delivery", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  await page.goto(stagePath);
  const live = page.locator('[data-webchat-target="live"]');
  const form = live.getByRole("textbox", { name: "输入聊天消息" });
  const first = page.waitForRequest(value => value.method() === "POST" && new URL(value.url()).pathname === runPath);
  const delivered = page.waitForResponse(value => value.ok() && value.url().endsWith("/receipt"));
  await form.fill("请在此会话追踪调度测试");
  await live.getByRole("button", { name: "发送", exact: true }).click();
  const { requestId, channelId } = (await first).postDataJSON();
  await delivered;
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  const endpoint = `${runPath}/${requestId}/schedules?mode=live&channelId=${encodeURIComponent(channelId)}`;
  const created = await request.post(endpoint, { headers, data: {
    title: "浏览器调度验收", prompt: "继续原会话并报告状态", rule: { kind: "after", afterSeconds: 1 }
  } });
  expect(created.status(), await created.text()).toBe(201);
  await expect(live.locator('[data-message-role="user"]').getByText(/Scheduled Task: 浏览器调度验收/u)).toBeVisible({ timeout: 12000 });
  const { schedules } = await (await request.get(endpoint, { headers })).json();
  const wake = schedules.find((value: { title: string }) => value.title === "浏览器调度验收");
  expect(wake?.status).toBe("completed");
  await expect(live.locator(`[data-message-role="assistant"][data-message-turn-id="${wake?.lastDelivery?.runId}"]`))
    .toHaveAttribute("data-message-status", "completed", { timeout: 12000 });
});

test("waits at a user question and confirms delivery on the same WebChat run after it resumes", async ({ page }) => {
  const reply = "已按回答续跑。🧭";
  let requestId: string | undefined;
  let answered = false;
  let receipt: unknown;
  await page.route(url => url.pathname === runPath, async route => {
    expect(route.request().method()).toBe("POST");
    requestId = route.request().postDataJSON().requestId;
    const frame = { type: "data-turn", data: { requestId, targetInstance: "live", status: "suspended_for_approval", suspensionKind: "user_question" } };
    await route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n` });
  });
  await page.route(url => url.pathname.startsWith(`${runPath}/`), async route => {
    const method = route.request().method();
    const path = new URL(route.request().url()).pathname;
    expect(requestId).toBeTruthy();
    if (method === "GET") {
      expect(path).toBe(`${runPath}/${requestId}`);
      await route.fulfill({ json: answered
        ? { requestId, targetInstance: "live", status: "delivering", deliveryFinished: true, text: reply }
        : { requestId, targetInstance: "live", status: "suspended_for_approval", suspensionKind: "user_question" } });
      return;
    }
    expect(method).toBe("POST");
    expect(path).toBe(`${runPath}/${requestId}/receipt`);
    receipt = route.request().postDataJSON();
    await route.fulfill({ json: { requestId, targetInstance: "live", status: "completed", deliveryFinished: true, text: reply,
      receipt: { status: "completed", spokenCharOffset: Array.from(reply).length } } });
  });
  await page.goto(stagePath);
  const live = page.locator('[data-webchat-target="live"]');
  await live.getByRole("textbox", { name: "输入聊天消息" }).fill("请评审后续跑");
  await live.getByRole("button", { name: "发送", exact: true }).click();
  await expect(live.getByText("请在控制台待办中回答 Agent 的提问。")).toBeVisible();
  expect(receipt).toBeUndefined();
  answered = true;
  await expect(live.getByText(reply, { exact: true })).toBeVisible();
  await expect(live.locator(`[data-message-turn-id="${requestId}"][data-message-role="assistant"]`)).toHaveAttribute("data-message-status", "completed");
  expect(receipt).toMatchObject({ mode: "live", spokenCharOffset: Array.from(reply).length });
});

test("persists one private WebChat turn and keeps drafts isolated by target", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/dashboard");
  await page.getByRole("navigation", { name: "控制台主导航" }).getByRole("link", { name: "WebChat", exact: true }).click();
  const live = page.locator('[data-webchat-target="live"]');
  const composer = live.getByRole("textbox", { name: "输入聊天消息" });
  const original = `你好，我是浏览器测试 ${crypto.randomUUID()}`;
  const restingBorder = await composer.evaluate((field) => getComputedStyle(field.closest("form")!).borderColor);
  await composer.fill(original);
  await expect(composer).toBeFocused();
  const focusTreatment = await composer.evaluate((field) => {
    const style = getComputedStyle(field);
    const form = getComputedStyle(field.closest("form")!);
    return { border: style.borderTopWidth, outline: style.outlineStyle, shadow: style.boxShadow, outer: form.borderColor };
  });
  expect(focusTreatment).toMatchObject({ border: "0px", outline: "none", shadow: "none" });
  expect(focusTreatment.outer).not.toBe(restingBorder);
  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue(`${original}\n`);
  await composer.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, bubbles: true });
  await expect(composer).toHaveValue(`${original}\n`);
  await expect(live.getByRole("button", { name: "发送" })).toBeEnabled();

  const sent = page.waitForRequest((request) => new URL(request.url()).pathname === runPath && request.method() === "POST");
  const delivered = page.waitForResponse((response) => response.url().endsWith("/receipt") && response.request().method() === "POST");
  await composer.press("Enter");
  const { requestId, mode } = (await sent).postDataJSON() as { requestId: string; mode: string };
  expect(mode).toBe("live");
  const receipt = await delivered;
  expect(receipt.ok()).toBe(true);
  const assistant = live.locator(`[data-message-turn-id="${requestId}"][data-message-role="assistant"]`);
  await expect(assistant).toHaveAttribute("data-message-status", "completed");
  const detailsTrigger = assistant.getByRole("button", { name: "查看本轮详情" });
  await expect(assistant.getByRole("button", { name: /本轮过程/ })).toHaveAttribute("aria-expanded", "false");
  await expect(live.locator(".kernelbrand-chat-usage")).toContainText("本地生成");
  await detailsTrigger.click();
  const inspector = page.getByRole("complementary", { name: "会话详情" });
  await expect(inspector).toHaveCount(1);
  await expect(inspector.getByRole("heading", { name: "处理阶段 累计耗时" })).toBeVisible();
  await expect(inspector.getByText(/已显示 \d+ 字/u)).toBeVisible();
  await expect(inspector.getByRole("heading", { name: /记忆来源/u })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${stagePath}$`, "u"));
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
  await expect(detailsTrigger).toBeFocused();

  await page.reload();
  await expect(assistant).toHaveCount(1);
  await assistant.getByRole("button", { name: /本轮过程/ }).click();
  await expect(assistant.getByText("整理上下文")).toBeVisible();
  await live.getByRole("button", { name: "搜索对话" }).click();
  await live.getByRole("textbox", { name: "搜索此会话的记录" }).fill(original);
  await expect(live.locator("[data-message-role=assistant]")).toHaveCount(1);
  await live.getByRole("button", { name: "关闭搜索" }).click();

  await live.getByRole("button", { name: "清空当前显示" }).click();
  await expect(assistant).toHaveCount(0);
  await live.getByRole("button", { name: "认识一下" }).click();
  await expect(composer).toHaveValue("介绍一下你自己。");
  await expect(composer).toBeFocused();
  await expect(live.getByRole("button", { name: "认识一下" })).toHaveCount(0);
  await page.reload();
  await expect(assistant).toHaveCount(0);
  await live.getByRole("button", { name: "恢复对话显示" }).click();
  await expect(assistant).toHaveCount(1);

  await composer.fill("正式环境草稿");
  await page.getByRole("button", { name: "SANDBOX", exact: true }).click();
  const sandbox = page.locator('[data-webchat-target="sandbox"]');
  await expect(sandbox.getByRole("textbox", { name: "输入聊天消息" })).toHaveValue("");
  await expect(sandbox.locator(".kernelbrand-chat-usage summary")).not.toContainText("本地生成");
  await expect(sandbox.locator(`[data-message-turn-id="${requestId}"]`)).toHaveCount(0);
  await page.getByRole("button", { name: "LIVE", exact: true }).click();
  await expect(composer).toHaveValue("正式环境草稿");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(live.locator(".kernelbrand-chat-usage summary")).toBeInViewport();
  await live.getByRole("button", { name: "会话详情", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "会话详情" });
  await expect(drawer).toBeVisible();
  await drawer.getByRole("button", { name: "关闭会话详情" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(composer).toHaveValue("正式环境草稿");
  expect(pageErrors).toEqual([]);
});

test("records only the delivered prefix when WebChat is stopped", async ({ page }) => {
  // Hold later browser delivery frames while retaining the actual daemon connection and receipt endpoints.
  await page.addInitScript((runs) => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (new URL(response.url, location.origin).pathname !== runs || !response.body || !response.ok) return response;
      let buffer = "";
      let firstDelta = false;
      let paused = false;
      const delayed = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({
        async transform(chunk, controller) {
          buffer += chunk;
          for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
            const frame = buffer.slice(0, end + 2);
            buffer = buffer.slice(end + 2);
            if (firstDelta && !paused) {
              paused = true;
              await new Promise((resolve) => setTimeout(resolve, 900));
            }
            controller.enqueue(frame);
            firstDelta ||= frame.includes('"type":"text-delta"');
          }
        },
        flush(controller) { if (buffer) controller.enqueue(buffer); }
      })).pipeThrough(new TextEncoderStream()).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          for (let start = 0; start < bytes.length; start += 7) controller.enqueue(bytes.slice(start, start + 7));
        }
      }));
      return new Response(delayed, response);
    };
  }, runPath);
  await page.goto(`${stagePath}?mode=sandbox`);
  const sandbox = page.locator('[data-webchat-target="sandbox"]');
  const composer = sandbox.getByRole("textbox", { name: "输入聊天消息" });
  await composer.fill("你好，请介绍你自己和能做些什么。");
  await expect(sandbox.getByRole("button", { name: "发送" })).toBeEnabled();
  const sent = page.waitForRequest((request) => new URL(request.url()).pathname === runPath && request.method() === "POST");
  await composer.press("Enter");
  const { requestId } = (await sent).postDataJSON() as { requestId: string };
  const assistant = sandbox.locator(`[data-message-turn-id="${requestId}"][data-message-role="assistant"]`);
  await expect(assistant.locator(".kernelbrand-chat-markdown")).toBeVisible();
  const stop = page.waitForResponse((response) => response.url().endsWith(`${runPath}/${requestId}/stop`));
  await sandbox.getByRole("button", { name: "停止", exact: true }).click();
  const response = await stop;
  expect(response.ok()).toBe(true);
  const body = await response.json() as { text: string; receipt: { status: string; spokenCharOffset: number } };
  expect(body.receipt.status).toBe("interrupted");
  expect(body.receipt.spokenCharOffset).toBeGreaterThan(0);
  expect(Array.from(body.text)).toHaveLength(body.receipt.spokenCharOffset);
  expect(body.text).not.toContain("\uFFFD");
  await expect(assistant).toHaveAttribute("data-message-status", "interrupted");
  await page.reload();
  await expect(assistant).toHaveAttribute("data-message-status", "interrupted");
  await expect(assistant.locator(".kernelbrand-chat-markdown")).toContainText(body.text.trim());
});

test("confirms Markdown links and preserves table actions in themed overlays", async ({ page }, testInfo) => {
  const destination = "https://example.com/docs";
  const reply = `[服务文档](${destination})\n\n| 名称 | 数量 |\n| --- | --- |\n| 示例 | 42 |`;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.context().route(destination, (route) => route.fulfill({ body: "Documentation" }));
  await page.route("**/protocol/v0/channel/history?*", (route) => route.fulfill({ json: { turns: [{
    eventId: "evt-browser-markdown", traceId: "trace-browser-markdown", targetInstance: "live", userText: "示例文档",
    assistantText: reply, timestamp: "2026-11-23T10:00:00.000Z",
    receipt: { status: "completed", spokenCharOffset: Array.from(reply).length }
  }] } }));
  await page.goto(stagePath);
  const assistant = page.locator('[data-message-turn-id="evt-browser-markdown"][data-message-role="assistant"]');
  const link = assistant.getByRole("button", { name: "服务文档" });
  await link.click();
  const confirmation = page.getByRole("dialog", { name: "打开外部链接" });
  await expect(confirmation.getByText(destination, { exact: true })).toBeVisible();
  await expect(confirmation.getByRole("button", { name: "取消" })).toBeFocused();
  await testInfo.attach("webchat-external-link-dialog", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(link).toBeFocused();
  await link.click();
  const popupOpened = page.waitForEvent("popup");
  await confirmation.getByRole("button", { name: "继续访问" }).click();
  const popup = await popupOpened;
  await popup.waitForURL(destination);
  await popup.close();

  await assistant.getByRole("button", { name: "复制表格" }).click();
  const copyMenu = page.getByRole("menu", { name: "复制格式" });
  await expect(copyMenu.getByRole("menuitem")).toHaveText(["Markdown", "CSV", "TSV"]);
  await testInfo.attach("webchat-markdown-table-menu", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await copyMenu.getByRole("menuitem", { name: "TSV" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("示例\t42");
  await assistant.getByRole("button", { name: "下载表格" }).click();
  const downloadStarted = page.waitForEvent("download");
  await page.getByRole("menu", { name: "下载格式" }).getByRole("menuitem", { name: "CSV" }).click();
  await expect((await downloadStarted).suggestedFilename()).toBe("table.csv");
  const fullscreen = assistant.getByRole("button", { name: "全屏查看表格" });
  await fullscreen.click();
  const tableDialog = page.getByRole("dialog", { name: "消息表格" });
  await expect(tableDialog.getByRole("cell", { name: "42" })).toBeVisible();
  await tableDialog.getByRole("button", { name: "关闭全屏表格" }).click();
  await expect(tableDialog).toHaveCount(0);
  await expect(fullscreen).toBeFocused();
});

test("keeps streamed reasoning separate across recovery, copying, and mobile history replay", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const reply = "这是本轮正文。";
  const process = {
    stages: [{ stage: "generating", elapsedMs: 12 }], elapsedMs: 1500, reasoning: "整理可用资料",
    provider: { name: "deepseek", model: "demo-reasoner" },
    usage: { inputTokens: 12000, contextWindow: 128000, outputTokens: 92, cachedInputTokens: 9000, reasoningTokens: 16 }
  };
  let requestId: string | undefined;
  let delivered = false;
  await page.route("**/protocol/v0/channel/history?*", route => route.fulfill({ json: { turns: delivered ? [{
    requestId, eventId: "evt_" + requestId, targetInstance: "live", userText: "核对用量", assistantText: reply,
    process, receipt: { status: "completed", spokenCharOffset: Array.from(reply).length }, timestamp: new Date().toISOString()
  }] : [] } }));
  await page.route("**/api/channel-runs/**", route => {
    const url = new URL(route.request().url());
    const receipt = url.pathname.endsWith("/receipt");
    requestId = url.pathname.split("/").at(receipt ? -2 : -1);
    const snapshot = { requestId, targetInstance: "live", text: reply, process, deliveryFinished: true };
    if (!receipt) return route.fulfill({ json: { ...snapshot, status: "delivering" } });
    const { spokenCharOffset } = route.request().postDataJSON();
    expect(spokenCharOffset).toBe(Array.from(reply).length);
    delivered = true;
    return route.fulfill({ json: { ...snapshot, status: "completed", receipt: { status: "completed", spokenCharOffset } } });
  });
  // Release the stream only after exercising the in-progress UI. Closing it without a
  // final snapshot makes the client recover the same request through its status endpoint.
  await page.addInitScript(path => {
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (typeof input !== "string" || new URL(input, location.origin).pathname !== path || init?.method !== "POST") {
        return fetchOriginal(input, init);
      }
      const { requestId } = JSON.parse(String(init.body));
      const stream = new ReadableStream({
        start(controller) {
          const frame = (data: object) => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n"));
          frame({ type: "data-turn", data: { requestId, targetInstance: "live", status: "generating" } });
          frame({ type: "data-turn-stage", data: { stage: "generating", elapsedMs: 12 } });
          frame({ type: "data-turn-reasoning", data: { delta: "整理" } });
          frame({ type: "data-turn-reasoning", data: { delta: "可用资料" } });
          window.addEventListener("test-release-stream", () => controller.close(), { once: true });
        }
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    };
  }, runPath);
  await page.goto(stagePath);
  const live = page.locator('[data-webchat-target="live"]');
  const assistant = live.locator('[data-message-role="assistant"]');
  const toggle = assistant.getByRole("button", { name: /本轮过程/ });
  await live.getByRole("textbox", { name: "输入聊天消息" }).fill("核对用量");
  await live.getByRole("button", { name: "发送", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(assistant.getByText(process.reasoning)).toBeVisible();
  await expect(assistant.locator(".kernelbrand-chat-markdown")).toHaveCount(0);
  const summary = live.locator(".kernelbrand-chat-usage summary");
  await expect(summary).toContainText("统计中");
  await toggle.click();
  await toggle.click();
  await page.evaluate(() => window.dispatchEvent(new Event("test-release-stream")));
  await expect(assistant).toHaveAttribute("data-message-status", "completed");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(summary).toContainText("上下文 12k / 128k（9.4%）");
  await expect(summary).toContainText("缓存命中 75%");
  await assistant.getByRole("button", { name: "复制消息" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(reply);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(assistant.getByText(process.reasoning)).toBeVisible();
  await expect(summary).toBeInViewport();
  await summary.click();
  await expect(live.locator(".kernelbrand-chat-usage dd")).toHaveText(["demo-reasoner", "128,000", "12,000", "92", "9,000", "16"]);
});

test("distinguishes missing and zero usage counters", async ({ page }) => {
  const samples = [
    { usage: { inputTokens: 100, cachedInputTokens: 0 }, context: "100", cache: "0%" },
    { usage: { inputTokens: 100 }, context: "100", cache: "未提供" },
    { usage: { inputTokens: 0, cachedInputTokens: 0 }, context: "0", cache: "未提供" }
  ];
  let sample = samples[0]!;
  await page.route("**/protocol/v0/channel/history?*", route => route.fulfill({ json: { turns: [{
    eventId: "fixture", targetInstance: "live", userText: "用量", assistantText: "已完成",
    receipt: { status: "completed", spokenCharOffset: 3 }, timestamp: new Date().toISOString(),
    process: { provider: { name: "upstream", model: "test" }, stages: [], usage: sample.usage }
  }] } }));
  for (sample of samples) {
    await page.goto(stagePath);
    const summary = page.locator('[data-webchat-target="live"] .kernelbrand-chat-usage summary');
    await expect(summary).toContainText("上下文 " + sample.context);
    await expect(summary).toContainText("缓存命中 " + sample.cache);
    await expect(summary).not.toContainText("/");
  }
});

test("rebinds turn history and usage when the host switches instance", async ({ page }) => {
  let switched = false;
  await page.route("**/api/admin/v1/snapshot?*", async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ json: switched ? { ...snapshot, instanceId: "second.agent", personaName: "第二个角色" } : snapshot });
  });
  await page.route("**/protocol/v0/channel/history?*", route => route.fulfill({ json: { turns: switched ? [] : [{
    eventId: "first-soul", targetInstance: "live", assistantText: "旧角色回复", userText: "旧角色对话",
    receipt: { status: "completed", spokenCharOffset: 5 }, timestamp: new Date().toISOString(),
    process: { stages: [], usage: { inputTokens: 100, cachedInputTokens: 81 } }
  }] } }));
  await page.goto(stagePath);
  const live = page.locator('[data-webchat-target="live"]');
  const summary = live.locator(".kernelbrand-chat-usage summary");
  await expect(summary).toContainText("81%");
  const renewed = page.waitForRequest(request => /\/(?:channel|stage)-token\?/.test(request.url()));
  switched = true;
  await renewed;
  await expect(live.getByText("旧角色回复")).toHaveCount(0);
  await expect(summary).toContainText("上下文 —");
  await expect(summary).not.toContainText("81%");
});
