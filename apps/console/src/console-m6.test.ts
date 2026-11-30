import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import {
  CONSOLE_PRIMARY_DOMAINS,
  CONSOLE_ROUTES_30,
  DirtyRouteGuard,
  CONSOLE_ACCENT_THEMES,
  SOUVEREIGNTY_LOCKED_COLORS,
  RippleButton,
  loadConsoleThemeCss,
  renderConsoleDocumentHtml,
  renderRoutePageView,
  renderToHtml,
  resolveConsoleRoute
} from "./index.js";

describe("kernelbrand compact Material console", () => {
  it("exposes the design system through its component folders without legacy Kira names", () => {
    const dsRoot = resolve(import.meta.dirname, "design-system");
    expect(existsSync(resolve(dsRoot, "index.tsx"))).toBe(false);

    for (const group of ["primitives", "shell", "domain-visualizers", "composites"]) {
      const files = readdirSync(resolve(dsRoot, group));
      expect(files).toContain("index.ts");
      expect(files.some((file) => /^Kira.*\.tsx$/iu.test(file))).toBe(false);
    }
  });

  it("verifies tonal surfaces, soul themes, locked sovereignty colors, compact controls and accessible button states", () => {
    const css = loadConsoleThemeCss();
    expect(CONSOLE_ACCENT_THEMES).toEqual(["sakura-pink", "astral-blue", "cyber-emerald"]);
    expect(SOUVEREIGNTY_LOCKED_COLORS.liveEmerald).toBe("#10B981");
    expect(SOUVEREIGNTY_LOCKED_COLORS.sandboxAmber).toBe("#F59E0B");
    expect(SOUVEREIGNTY_LOCKED_COLORS.sandboxViolet).toBe("#8B5CF6");

    // 5-level tonal surfaces & compact tokens under unified --kernelbrand-* namespace
    expect(css).toContain("--kernelbrand-surface-frame-base");
    expect(css).toContain("--kernelbrand-surface-main-card");
    expect(css).toContain("--kernelbrand-surface-container-low");
    expect(css).toContain("--kernelbrand-surface-container-high");
    expect(css).toContain("--kernelbrand-accent-tint");
    expect(css).toContain("--kernelbrand-ctrl-height-md: 32px");
    expect(css).toContain("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(css).not.toMatch(/--kira-|\.kira-|KIRAKIRA/i);
    expect(css).not.toMatch(/#000\b|#000000\b|#333\b|#333333\b/i);

    const busyButton = renderToHtml(createElement(RippleButton, { loading: true, ariaLabel: "保存" }));
    expect(busyButton).toContain("MuiButtonBase-root");
    expect(busyButton).toContain('aria-busy="true"');
    expect(busyButton).toContain('disabled=""');
  });

  it("renders all 5 Orthogonal Primary Planes and all canonical routes inside MainRoundedCardOutlet with InternalStickySubNav", async () => {
    expect(CONSOLE_PRIMARY_DOMAINS).toHaveLength(5);
    expect(CONSOLE_ROUTES_30.length).toBeGreaterThanOrEqual(20);

    for (const route of CONSOLE_ROUTES_30) {
      const concretePath = route.defaultConcretePath ?? route.path;
      const resolved = resolveConsoleRoute(concretePath);
      expect(resolved?.id).toBe(route.id);

      const pageHtml = renderToHtml(renderRoutePageView(concretePath));
      expect(pageHtml).toContain("kernelbrand-main-rounded-card-outlet");
      expect(pageHtml).toContain("kernelbrand-internal-sticky-sub-nav");
      expect(pageHtml).toContain("kernelbrand-main-scrollable-body");
    }

    // Legacy paths resolve cleanly to canonical orthogonal routes
    expect(resolveConsoleRoute("/models/providers")?.path).toBe("/integrations/providers");
    expect(resolveConsoleRoute("/channels/topology")?.path).toBe("/integrations/platforms");
    expect(resolveConsoleRoute("/profiles/rules")?.path).toBe("/config/routing");
    expect(resolveConsoleRoute("/channels/media-pipeline")?.path).toBe("/capabilities/multimodal");

    // DirtyRouteGuard check
    const guard = new DirtyRouteGuard({ hasUnsavedChanges: true });
    expect(await guard.canTransition("/capabilities/memory")).toBe(false);
    expect(await guard.canTransition("/capabilities/memory", "discard")).toBe(true);

    // Without a plugin snapshot even old bookmarks must resolve to the unavailable page.
    const webchatDoc = renderConsoleDocumentHtml({
      pathname: "/channels/stage/builtin.webchat",
      accentTheme: "sakura-pink",
      mode: "live",
      inspectorMode: "trace"
    });
    expect(webchatDoc).toContain("页面不可用");
    expect(webchatDoc).toContain("kernelbrand-main-rounded-card-outlet");

    const sandboxDoc = renderConsoleDocumentHtml({
      pathname: "/sandbox/lab",
      accentTheme: "astral-blue",
      mode: "sandbox",
      inspectorMode: "sandbox-diff"
    });
    expect(sandboxDoc).toContain("data-sovereignty-mode=\"sandbox\"");
    expect(sandboxDoc).toContain("data-accent-theme=\"astral-blue\"");
  });

  it("renders the operator's product name in the tab and header as text", () => {
    const html = renderConsoleDocumentHtml({ productName: "行舟 <&>" });
    expect(html).toContain("<title>行舟 &lt;&amp;&gt; · 控制台</title>");
    expect(html).toContain("<span>行舟 &lt;&amp;&gt;</span>");
  });
});
