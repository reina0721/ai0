import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("Console shows ordered mailbox delivery from the daemon only for the selected session", async ({ page, request }) => {
  const fixture = randomUUID();
  const sessionId = `session:${fixture}`;
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  let subagentId: string | undefined;
  const run = async (operation: "start" | "send" | "release") => {
    const response = await request.post("/api/admin/v1/runtime/agent?target_instance=live", {
      headers,
      data: { modelPackageId: "fixture.console-mailbox", sessionId, text: JSON.stringify({ operation, fixture, subagentId }) }
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  const mailbox = (session: string) => request.get(`/api/admin/v1/runtime/subagents?sessionId=${encodeURIComponent(session)}`, { headers });

  await page.goto("/capabilities/agents");
  const input = page.getByRole("textbox", { name: "父会话 ID" });
  const query = page.getByRole("button", { name: "查询信箱" });
  await expect(page.getByRole("heading", { name: "子代理信箱" })).toBeVisible();
  try {
    const started = await run("start");
    subagentId = started.rounds[0]?.receipts[0]?.result.value.subagentId;
    expect(subagentId).toMatch(/^sub_/);
    await run("send");
    await input.fill(sessionId);
    await query.click();
    await expect(page.getByText("已排队 · 第一封", { exact: true })).toBeVisible();
    await expect(page.getByText("已排队 · 第二封", { exact: true })).toBeVisible();
    await run("release");
    await expect.poll(async () => (await (await mailbox(sessionId)).json()).subagents[0]?.status).toBe("completed");
    await query.click();
    await expect(page.getByText(/^已进入模型请求 · /)).toHaveText(["已进入模型请求 · 第一封", "已进入模型请求 · 第二封"]);
    await expect(page.getByText("回复 · 第一封 / 第二封", { exact: true })).toBeVisible();
    await input.fill("session:unrelated");
    await query.click();
    await expect(page.getByText("此会话没有子代理")).toBeVisible();
    await expect(page.getByText(/^已进入模型请求 · /)).toHaveCount(0);
  } finally {
    if (subagentId) await run("release");
  }
});
