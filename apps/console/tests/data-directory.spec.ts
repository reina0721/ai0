import { expect, test } from "@playwright/test";

test("keeps the deployed product in the top bar and the active character in WebChat", async ({ page, request }) => {
  const response = await request.get("/api/public/v1/brand");
  expect(response.ok()).toBe(true);
  const brand = await response.json();
  expect(Object.keys(brand).sort()).toEqual(["id", "name"]);
  const bootstrap = await request.get("/api/studio/bootstrap?mode=live");
  expect(bootstrap.ok()).toBe(true);
  const { snapshot } = await bootstrap.json();
  await page.goto("/webchat");
  await expect(page).toHaveTitle(brand.name + " · 控制台");
  await expect(page.getByRole("link", { name: brand.name, exact: true })).toBeVisible();
  await expect(page.locator('[data-webchat-target="live"] h1')).toHaveText(snapshot.personaName);
});

test("uses the public product identity and confirms which data directory will be active after restart", async ({ page }) => {
  const brand = "远航 <测试>";
  await page.route("**/api/public/v1/brand", route => route.fulfill({ json: { name: brand, id: "voyage-test" } }));
  let dotenvValue: string | null = null;
  await page.route(url => url.pathname === "/api/admin/v1/system/data-directory", route => {
    if (route.request().method() === "PATCH") {
      const path = route.request().postDataJSON().path;
      if (path === "/repo") return route.fulfill({ status: 400, json: {
        error: "INVALID_DATA_DIRECTORY", message: "仓库中的数据目录必须整目录被 Git 忽略。"
      } });
      dotenvValue = path;
    }
    return route.fulfill({ json: {
      activePath: "/data/active", activeSource: "default", configuredPath: dotenvValue || "/data/active",
      source: dotenvValue ? "dotenv" : "default", dotenvValue, envKey: "VOYAGE_TEST_DATA_DIR", restartRequired: Boolean(dotenvValue)
    } });
  });
  await page.goto("/system/storage?mode=live");
  await expect(page).toHaveTitle(brand + " · 控制台");
  await expect(page.getByRole("link", { name: brand, exact: true })).toBeVisible();
  const path = page.getByLabel("本机 .env 数据目录", { exact: true });
  await path.fill("/repo");
  await page.getByRole("button", { name: "保存目录设置" }).click();
  await expect(page.getByText("保存失败：仓库中的数据目录必须整目录被 Git 忽略。")).toBeVisible();
  await path.fill("/data/future");
  await page.getByRole("button", { name: "保存目录设置" }).click();
  await expect(page.getByText("新目录将在重启后生效。")).toBeVisible();
  await expect(page.locator("dd").filter({ hasText: "/data/active" })).toBeVisible();
  await expect(page.locator("dd").filter({ hasText: "/data/future" })).toBeVisible();
  await page.reload();
  await expect(path).toHaveValue("/data/future");
  await path.fill("");
  await page.getByRole("button", { name: "保存目录设置" }).click();
  await expect(page.getByText("新目录将在重启后生效。")).toHaveCount(0);
  expect(dotenvValue).toBeNull();
});
