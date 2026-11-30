import { expect, test } from "@playwright/test";

const endpoint = "/api/admin/v1/runtime/jobs";

test("Console follows its own job output offset and clears the view when the session changes", async ({ page }) => {
  const offsets: number[] = [];
  const job = { jobId: "job-fixture", name: "workspace.run_command" };
  await page.route(url => url.pathname === endpoint, async route => {
    const request = route.request();
    const { searchParams } = new URL(request.url());
    expect(request.method()).toBe("GET");
    expect(searchParams.get("target_instance")).toBe("live");
    expect(request.headers()["x-kernelbrand-owner-token"]).toBeTruthy();
    const sessionId = searchParams.get("sessionId");
    if (sessionId === "session:other") {
      expect(searchParams.has("jobId")).toBe(false);
      await route.fulfill({ json: { jobs: [] } });
      return;
    }
    expect(sessionId).toBe("session:jobs");
    if (!searchParams.has("jobId")) {
      await route.fulfill({ json: { jobs: [
        { ...job, status: offsets.includes(16) ? "completed" : "running" },
        { jobId: "job-peer", name: "workspace.run_command", status: "running", activeElsewhere: true }
      ] } });
      return;
    }
    expect(searchParams.get("jobId")).toBe(job.jobId);
    const offset = Number(searchParams.get("offset"));
    offsets.push(offset);
    if (offset === 0) {
      await route.fulfill({ json: {
        ...job, status: "running", lossy: true, nextOffset: 16, chunks: [{ stream: "stdout", text: "编译中\n" }]
      } });
      return;
    }
    expect(offset).toBe(16);
    await route.fulfill({ json: {
      ...job, status: "completed", lossy: false, nextOffset: 26, chunks: [{ stream: "stderr", text: "一条警告\n" }]
    } });
  });

  await page.goto("/capabilities/agents?mode=live");
  await expect(page.getByRole("heading", { name: "后台作业", exact: true })).toBeVisible();
  const input = page.getByRole("textbox", { name: "作业会话 ID" });
  const query = page.getByRole("button", { name: "查看作业", exact: true });
  const running = page.getByRole("button", { name: "workspace.run_command · running", exact: true });
  await expect(async () => {
    await input.fill("session:jobs", { timeout: 2_000 });
    await query.click({ timeout: 2_000 });
    await expect(running).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "workspace.run_command · running（另一个宿主）", exact: true })).toBeDisabled();
  await running.click();
  const output = page.getByLabel("作业输出");
  await expect(output).toContainText("较早的输出已过期");
  await expect(output).toContainText("编译中");
  await expect(output).toContainText("一条警告");
  await expect(page.getByRole("button", { name: "workspace.run_command · completed", exact: true })).toBeVisible();
  expect(offsets).toEqual([0, 16]);
  await input.fill("session:other");
  await query.click();
  await expect(output).toHaveCount(0);
  await expect(page.getByRole("button", { name: /workspace\.run_command/ })).toHaveCount(0);
});

test("Daemon requires Owner authentication and checks the job scope", async ({ request }) => {
  const session = "session:background-job-check";
  const path = endpoint + "?" + new URLSearchParams({ sessionId: session, target_instance: "live" });
  expect((await request.get(path)).status()).toBe(401);
  const bootstrap = await (await request.get("/api/studio/bootstrap?mode=live")).json();
  const headers = { "x-kernelbrand-owner-token": bootstrap.ownerToken };
  expect(await (await request.get(path, { headers })).json()).toEqual({ jobs: [] });
  expect((await request.get(path + "&jobId=unknown", { headers })).status()).toBe(404);
});
