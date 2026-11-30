import { expect, test } from "@playwright/test";
import type { PendingApprovalSummary } from "@kernelbrand/protocol";

test("shows paged tool approvals while the saved model is offline and submits decisions", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const { growthProposals } = bootstrap.snapshot.studioConfig.evolution;
  growthProposals.push({
    id: "fixture-growth", title: "Fixture growth proposal", targetFile: "narrative.md",
    sourceEventSummary: "Fixture", beforeText: "Before", afterText: "After",
    status: "pending", createdAt: "2025-01-01T00:00:00Z"
  });
  const studioTotal = growthProposals.filter((item: { status: string }) => item.status === "pending").length
    + bootstrap.snapshot.studioConfig.agency.activeTasks.filter((item: { status: string }) => item.status === "waiting_approval").length;
  await page.route(url => url.pathname === "/api/studio/bootstrap", route => route.fulfill({ json: bootstrap }));
  await page.route(url => url.pathname === "/api/admin/v1/snapshot", route => route.fulfill({ json: bootstrap.snapshot }));
  const endpoint = "/api/admin/v1/runtime/approvals";
  const pending: PendingApprovalSummary[] = [
    { checkpointId: "cp-review", sessionId: "session-review", toolName: "fixture.review", createdAtMs: 1700000000000 },
    { checkpointId: "cp-discard", sessionId: "session-discard", toolName: "fixture.discard", createdAtMs: 1699999999000 }
  ];
  const decisions: unknown[] = [];
  let modelOnline = false;
  await page.route(url => url.pathname === endpoint || url.pathname.startsWith(endpoint + "/"), async route => {
    const incoming = route.request();
    const url = new URL(incoming.url());
    expect(url.searchParams.get("instanceId")).toBe(bootstrap.snapshot.instanceId);
    expect(url.searchParams.get("target_instance")).toBe("live");
    if (incoming.method() === "GET") {
      const offset = url.searchParams.has("cursor") ? 1 : 0;
      await route.fulfill({ json: {
        approvals: pending.slice(offset, offset + 1),
        total: pending.length,
        ...(pending.length > offset + 1 ? { nextCursor: "follow-up-page" } : {})
      } });
      return;
    }
    expect(incoming.method()).toBe("POST");
    if (!modelOnline) {
      await route.fulfill({ status: 409, json: {
        error: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE", message: "Saved model is offline"
      } });
      return;
    }
    const checkpointId = url.pathname.split("/").at(-1)!;
    const index = pending.findIndex(item => item.checkpointId === checkpointId);
    expect(index).toBeGreaterThanOrEqual(0);
    decisions.push({ checkpointId, ...incoming.postDataJSON() });
    pending.splice(index, 1);
    await route.fulfill({ json: { action: { stopReason: "finished" } } });
  });

  await page.goto("/dashboard?mode=live");
  const trigger = page.getByRole("button", { name: "查看待审批" });
  await expect(trigger).toContainText(`(${studioTotal + 2})`);
  await trigger.click();
  await expect(page.getByRole("heading", { name: `待审批队列 (${studioTotal + 2})` })).toBeVisible();
  const approvals = page.getByRole("region", { name: "工具调用审批" });
  await expect(approvals.getByText("fixture.review")).toBeVisible();
  await expect(approvals.getByText("session-review", { exact: false })).toBeVisible();
  await approvals.getByRole("button", { name: "批准调用", exact: true }).click();
  await expect(approvals.getByRole("alert")).toBeVisible();
  await expect(approvals.getByText("fixture.review")).toBeVisible();
  await approvals.getByRole("button", { name: "更多待办" }).click();
  await expect(approvals.getByText("fixture.discard")).toBeVisible();
  await expect(page.getByRole("heading", { name: `待审批队列 (${studioTotal + 2})` })).toBeVisible();

  modelOnline = true;
  const review = approvals.getByRole("article").filter({ hasText: "fixture.review" });
  await review.getByRole("button", { name: "修改参数" }).click();
  await review.getByRole("textbox", { name: "替换参数 JSON" }).fill('{"confirmed":true}');
  await review.getByRole("button", { name: "以新参数批准" }).click();
  await expect(approvals.getByText("fixture.review")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: `待审批队列 (${studioTotal + 1})` })).toBeVisible();
  await approvals.getByRole("button", { name: "拒绝调用", exact: true }).click();
  await expect(approvals.getByText("没有待审批的工具调用")).toBeVisible();
  await expect(page.getByRole("heading", { name: `待审批队列 (${studioTotal})` })).toBeVisible();
  expect(decisions).toEqual([
    { checkpointId: "cp-review", action: "approve", modifiedInput: { confirmed: true } },
    { checkpointId: "cp-discard", action: "reject" }
  ]);
});

test("ignores tool approval data for a target that is no longer active", async ({ page, request }) => {
  const response = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const studio = response.snapshot.studioConfig;
  const studioTotal = studio.evolution.growthProposals.filter((item: { status: string }) => item.status === "pending").length
    + studio.agency.activeTasks.filter((item: { status: string }) => item.status === "waiting_approval").length;
  const endpoint = "/api/admin/v1/runtime/approvals";
  let releaseSandbox!: () => void;
  let finishSandbox!: () => void;
  const holdSandbox = new Promise<void>((resolve) => { releaseSandbox = resolve; });
  const sandboxFinished = new Promise<void>((resolve) => { finishSandbox = resolve; });
  await page.route(url => url.pathname === endpoint, async route => {
    const target = new URL(route.request().url()).searchParams.get("target_instance");
    if (target === "live") {
      await route.fulfill({ json: { approvals: [], total: 7 } });
      return;
    }
    await holdSandbox;
    try {
      await route.fulfill({ json: { approvals: [], total: 99 } });
    } catch {
      // The browser can cancel the old request during the target switch.
    } finally {
      finishSandbox();
    }
  });
  try {
    const trigger = page.getByRole("button", { name: "查看待审批" });
    await page.goto("/dashboard?mode=live");
    await expect(trigger).toContainText(`(${studioTotal + 7})`);
    const sandboxRequest = page.waitForRequest((incoming) => {
      const url = new URL(incoming.url());
      return url.pathname === endpoint && url.searchParams.get("target_instance") === "sandbox:console";
    });
    await page.getByRole("button", { name: "SANDBOX", exact: true }).click();
    await sandboxRequest;
    await expect(trigger).not.toContainText(`(${studioTotal + 7})`);
    await page.getByRole("button", { name: "LIVE", exact: true }).click();
    await expect(trigger).toContainText(`(${studioTotal + 7})`);
    releaseSandbox();
    await sandboxFinished;
    await expect(trigger).toContainText(`(${studioTotal + 7})`);
  } finally {
    releaseSandbox();
  }
});

test("reviews a plan and submits structured answers with option IDs", async ({ page }) => {
  const endpoint = "/api/admin/v1/runtime/approvals";
  const pending: PendingApprovalSummary = {
    checkpointId: "cp-plan-review", sessionId: "session-planning", toolName: "agent.ask_user", createdAtMs: 1700000000000,
    suspensionKind: "user_question",
    questions: [
      { id: "review", question: "Proceed with the plan?", detail: "Read the project configuration before writing any files.",
        options: [{ id: "accept-plan", label: "Proceed" }, { id: "revise-plan", label: "Revise" }],
        intent: { kind: "plan_review", approveOptionId: "accept-plan" } },
      { id: "checks", question: "Run which checks?", multiSelect: true,
        options: [{ id: "types", label: "Typecheck" }, { id: "unit", label: "Unit tests" }] },
      { id: "constraint", question: "Any other constraint?" }
    ]
  };
  let submitted = false;
  let decision: unknown;
  await page.route(url => url.pathname === endpoint || url.pathname === `${endpoint}/${pending.checkpointId}`, async route => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { approvals: submitted ? [] : [pending], total: submitted ? 0 : 1 } });
      return;
    }
    expect(route.request().method()).toBe("POST");
    expect(new URL(route.request().url()).pathname).toBe(`${endpoint}/${pending.checkpointId}`);
    decision = route.request().postDataJSON();
    submitted = true;
    await route.fulfill({ json: { action: { stopReason: "finished" } } });
  });

  await page.goto("/dashboard?mode=live");
  await page.getByRole("button", { name: "查看待审批" }).click();
  const approvals = page.getByRole("region", { name: "工具调用审批" });
  await expect(approvals.getByText("方案评审", { exact: true })).toBeVisible();
  await expect(approvals.getByText("Read the project configuration before writing any files.")).toBeVisible();
  await expect(approvals.getByRole("button", { name: "批准调用" })).toHaveCount(0);
  const send = approvals.getByRole("button", { name: "提交回答" });
  await expect(send).toBeDisabled();
  await approvals.getByRole("radio", { name: "Proceed", exact: true }).check();
  await approvals.getByRole("checkbox", { name: "Unit tests", exact: true }).check();
  await approvals.getByRole("checkbox", { name: "Typecheck", exact: true }).check();
  await approvals.getByRole("textbox", { name: "Any other constraint? 自由回答" }).fill("Keep the exported API stable");
  await expect(send).toBeEnabled();
  await send.click();
  await expect(approvals.getByText("方案评审", { exact: true })).toHaveCount(0);
  expect(decision).toEqual({ action: "answer_questions", answers: [
    { id: "review", selected: ["accept-plan"] },
    { id: "checks", selected: ["types", "unit"] },
    { id: "constraint", selected: [], custom: "Keep the exported API stable" }
  ] });
});
