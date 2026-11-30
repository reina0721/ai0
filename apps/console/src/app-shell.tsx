import { PluginPageHost } from "./design-system/domain-visualizers/PluginPageHost.js";
import { registeredPages, resolvePluginPage } from "./router/plugin-pages.js";
import type { ConsoleNavigationItem } from "@kernelbrand/sdk";
import { useCallback } from "react";
import { ConsoleExtensions } from "./context/ExtensionContext.js";
import Alert from "@mui/material/Alert";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Drawer from "@mui/material/Drawer";
import LinearProgress from "@mui/material/LinearProgress";
import Snackbar from "@mui/material/Snackbar";
import useMediaQuery from "@mui/material/useMediaQuery";
import { StyledEngineProvider, ThemeProvider } from "@mui/material/styles";
import { LazyMotion, MotionConfig, domAnimation, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { PROVIDER_VENDOR_TEMPLATES } from "@kernelbrand/model-providers/metadata";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";

import { ConsoleProvider, useConsole } from "./context/ConsoleContext.js";
import {
  CompactInput,
  RippleButton,
  CompactSelect
} from "./design-system/primitives/index.js";
import {
  CommandPaletteModal,
  HybridTopBar,
  PolymorphicContextInspector,
  PolymorphicNavRail,
  SovereigntyViewportFrame,
  type ContextInspectorMode,
  type NavRailMode,
  type PendingApprovalItem
} from "./design-system/shell/index.js";
import {
  renderConsoleIcon,
  type ConsoleAccentTheme
} from "./design-system/tokens/index.js";
import { formatStateAndRhythm, taskDeliveryDescription, type ConsoleLiveSnapshot } from "./live-snapshot.js";
import { consoleMaterialThemes } from "./design-system/tokens/material-theme.js";
import { renderRoutePageView } from "./pages/index.js";
import { resolveConsoleRoute } from "./router/routes.js";
import { PendingToolApprovals, usePendingToolApprovals } from "./pages/pending-tool-approvals.js";
import { characterCardDraft, characterSourcePayload, CharacterSourcePicker, type CharacterCardSource } from "./pages/character-card-editor.js";

export interface ConsoleAppOptions {
  productName?: string;
  pathname?: string;
  accentTheme?: ConsoleAccentTheme;
  appearance?: "light" | "dark";
  mode?: "live" | "sandbox";
  navRailMode?: NavRailMode;
  inspectorMode?: ContextInspectorMode;
  snapshot?: ConsoleLiveSnapshot;
  ownerToken?: string;
}

function buildPendingApprovals(snapshot?: ConsoleLiveSnapshot): PendingApprovalItem[] {
  const studio = snapshot?.studioConfig;
  if (!studio) return [];
  const items: PendingApprovalItem[] = [];
  for (const prop of studio.evolution.growthProposals) {
    if (prop.status === "pending") {
      items.push({
        id: prop.id,
        title: prop.title,
        summary: `目标档案 ${prop.targetFile} · ${prop.sourceEventSummary}`,
        kind: "growth"
      });
    }
  }
  for (const task of studio.agency.activeTasks) {
    if (task.status === "waiting_approval") {
      items.push({
        id: task.id,
        title: `异步任务授权：${task.title}`,
        summary: taskDeliveryDescription(task.completionRequirement, task.title) || task.stepLabel,
        kind: "task"
      });
    }
  }
  return items;
}

function OnboardingWizardOverlay(props: {
  open: boolean;
  snapshot?: ConsoleLiveSnapshot;
  onClose: () => void;
}): ReactElement {
  const ctx = useConsole();
  const studio = props.snapshot?.hasActiveInstance === false ? undefined : props.snapshot?.studioConfig;
  const infrastructure = props.snapshot?.infrastructure;
  const readiness = props.snapshot?.readiness;
  const sources = infrastructure?.providerSources.filter(source => source.enabled && source.supportedCapabilities.includes("chat")) ?? [];
  const models = infrastructure?.modelInstances.filter(model => model.capabilityKind === "chat") ?? [];
  const defaultModel = models.find(model => model.enabled && model.id === readiness?.checks.defaultChatModelInstanceId &&
    sources.some(source => source.id === model.sourceId) && model.health.status === "ready");
  const defaultSource = sources.find(source => source.id === defaultModel?.sourceId);
  const chatTemplates = PROVIDER_VENDOR_TEMPLATES.filter(template => template.capabilityKind === "chat");
  const providerOptions = sources.length ? sources.map(source => {
    const sourceModels = models.filter(model => model.sourceId === source.id);
    const model = source.id === defaultModel?.sourceId ? defaultModel : sourceModels.find(model => model.enabled) ?? sourceModels[0];
    return {
      value: source.id, label: source.label, baseUrl: source.baseUrl,
      modelId: model?.modelId ?? chatTemplates.find(template => template.id === source.id)?.defaultModels[0]
    };
  }) : chatTemplates.map(template => ({
    value: template.id,
    label: template.label,
    baseUrl: template.defaultBaseUrl,
    modelId: template.defaultModels[0]
  }));
  const [selectedProviderId, setSelectedProviderId] = useState<string>();
  const provider = providerOptions.find(option => option.value === (selectedProviderId ?? defaultSource?.id)) ?? providerOptions[0];
  const [baseUrl, setBaseUrl] = useState<string>();
  const [apiKey, setApiKey] = useState("");
  const [customModelId, setCustomModelId] = useState<string>();
  const [showModelError, setShowModelError] = useState(false);
  const modelId = customModelId ?? provider?.modelId ?? "";
  const configureModel = Boolean(apiKey.trim());
  const agent = studio?.agentStudio;
  const initialDraft = agent ? characterCardDraft(agent.currentCharacterCard, agent.displayName, agent.coreSystemPrompt) : undefined;
  const [character, setCharacter] = useState<CharacterCardSource>(() => ({ kind: "blank", draft: initialDraft ?? characterCardDraft() }));
  const [saving, setSaving] = useState(false);
  const payload = characterSourcePayload(character);

  const handleSubmit = async (): Promise<void> => {
    if (!ctx || saving || ctx.mode !== "live") return;
    if (!payload) return;
    if (configureModel && !provider) return;
    if (configureModel && !modelId.trim()) {
      setShowModelError(true);
      document.getElementById("onb-model-id")?.focus();
      return;
    }
    setSaving(true);
    try {
      await ctx.postStudio("/api/studio/onboarding", {
        ...(configureModel && provider && { providerId: provider.value, baseUrl: baseUrl ?? provider.baseUrl, modelId: modelId.trim(), apiKey }),
        ...payload,
        ...(character.kind !== "blank" && { instantiateNew: true })
      });
      const updated = await ctx.refreshSnapshot();
      const pages = registeredPages(updated).filter(page => page.channel_id);
      const nextPath = pages.length === 1 ? pages[0]!.path : "/integrations/platforms";
      ctx.showToast("初始化配置已保存，正在进入交互工作区");
      props.onClose();
      ctx.navigateConsole(nextPath);
    } catch (err) {
      ctx.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      id="kernelbrand-onboarding-modal"
      open={props.open}
      onClose={() => { if (!saving) props.onClose(); }}
      aria-labelledby="kernelbrand-onboarding-title"
      fullWidth
      maxWidth="md"
      slotProps={{ paper: { className: "kernelbrand-modal-card" } }}
    >
        <header className="kernelbrand-onboarding-header">
          <h1 id="kernelbrand-onboarding-title">初始化配置</h1>
          <RippleButton
            variant="ghost"
            size="sm"
            data-close-onboarding="true"
            ariaLabel="Close wizard"
            style={{ width: "28px", padding: 0 }}
            onClick={props.onClose}
          >
            {renderConsoleIcon("close", 15)}
          </RippleButton>
        </header>

        {readiness && <Alert severity={defaultSource ? "success" : "info"} role="status">
          <strong>{readiness.stage}</strong>{" · "}
          {defaultSource && defaultModel
            ? `已就绪宿主默认模型（新唤醒角色默认 Inherit 继承）：${defaultSource.label} / ${defaultModel.modelId}`
            : readiness.checks.providerReady ? "模型已配置" : "待配置对话模型"}
        </Alert>}

        <div className="kernelbrand-onboarding-grid">
          <section className="kernelbrand-onboarding-section">
            <h3>主力模型服务</h3>
            <div className="kernelbrand-onboarding-field">
              <span id="onb-provider-label">服务商预设</span>
              <CompactSelect
                id="onb-provider-id"
                labelId="onb-provider-label"
                value={provider?.value ?? ""}
                disabled={!provider}
                onChange={(id) => {
                  setSelectedProviderId(id);
                  setBaseUrl(undefined);
                  setApiKey("");
                  setCustomModelId(undefined);
                  setShowModelError(false);
                }}
                options={providerOptions}
              />
            </div>
            <div className="kernelbrand-onboarding-field">
              <label htmlFor="onb-base-url">API Base URL</label>
              <CompactInput id="onb-base-url" type="url" value={baseUrl ?? provider?.baseUrl ?? ""} disabled={!provider} onInput={setBaseUrl} />
            </div>
            <div className="kernelbrand-onboarding-field">
              <label htmlFor="onb-api-key">API Key</label>
              <CompactInput
                id="onb-api-key"
                type="password"
                placeholder="sk-..."
                value={apiKey}
                disabled={!provider}
                onInput={setApiKey}
              />
              <small>密钥保存在宿主保险箱。留空可沿用宿主模型配置。</small>
            </div>
            {configureModel && <div className="kernelbrand-onboarding-field">
              <label htmlFor="onb-model-id">对话模型 ID</label>
              <CompactInput
                id="onb-model-id"
                value={modelId}
                onInput={setCustomModelId}
                required
                placeholder="填写服务商模型目录中的 ID"
                error={showModelError && !modelId.trim() ? "请输入服务商提供的对话模型 ID。" : undefined}
              />
            </div>}
          </section>

          <section className="kernelbrand-onboarding-section">
            <h3>角色档案</h3>
            <CharacterSourcePicker source={character} onChange={setCharacter} initialDraft={initialDraft}
              cards={props.snapshot?.hostCards} disabled={saving} />
          </section>
        </div>

        <footer className="kernelbrand-onboarding-footer">
          <small>数据严格持久化于本地 .agent 目录，零云端强制绑定。</small>
          <div className="kernelbrand-onboarding-actions">
            <RippleButton variant="secondary" data-close-onboarding="true" onClick={props.onClose}>
              取消
            </RippleButton>
            <RippleButton
              variant="primary"
              data-submit-onboarding="true"
              disabled={!payload}
              loading={saving}
              onClick={() => void handleSubmit()}
            >
              {renderConsoleIcon("check", 14)}
              <span>保存配置并继续</span>
            </RippleButton>
          </div>
        </footer>
    </Dialog>
  );
}

function ConsoleShell(props: ConsoleAppOptions): ReactElement {
  const ctx = useConsole();
  const location = useLocation();
  const [extensionLinks, setExtensionLinks] = useState<ConsoleNavigationItem[]>([]);
  const registerNavigation = useCallback((item: ConsoleNavigationItem) => {
    setExtensionLinks(previous => [...previous, item]);
    return () => setExtensionLinks(previous => previous.filter(link => link !== item));
  }, []);

  const pathname =
    props.pathname ?? (location.pathname === "/" ? "/dashboard" : location.pathname);
  const snapshot = props.snapshot ?? ctx?.snapshot;
  const accentTheme =
    props.accentTheme ?? ctx?.accentTheme ?? snapshot?.infrastructure?.systemSettings.accentTheme ?? "astral-blue";
  const appearance =
    props.appearance ?? ctx?.appearance ?? snapshot?.infrastructure?.systemSettings.appearance ?? "light";
  const mode = props.mode ?? ctx?.mode ?? "live";
  const navRailMode = props.navRailMode ?? ctx?.navRailMode ?? "expanded";
  const route = resolveConsoleRoute(pathname);
  const pages = registeredPages(snapshot);
  const page = resolvePluginPage(pathname, pages);
  const pageLinks = pages.filter(item => item.navigation).map(item => ({
    id: item.pluginId + item.path,
    path: item.path,
    label: item.title,
    placement: item.channel_id ? "overview_chat" as const : "capabilities_ext" as const
  }));
  const links = [
    ...pageLinks,
    ...extensionLinks
      .filter(item => (resolveConsoleRoute(item.path) || resolvePluginPage(item.path, pages)) && !pageLinks.some(link => link.path === item.path))
      .map(item => ({ ...item, placement: "capabilities_ext" as const }))
  ];
  const inspectorMode = page ? "mini" : props.inspectorMode ?? ctx?.inspectorMode ?? "mini";
  const activeDomain = route?.domainId ?? (page?.channel_id ? "overview" : "capabilities");
  const targetInstance = mode === "live" ? "live" : "sandbox:console";
  const smallNav = useMediaQuery("(max-width: 1079px)");
  const overlayInspector = useMediaQuery(inspectorMode === "sandbox-diff" ? "(max-width: 1450px)" : "(max-width: 1310px)");
  const reduced = useReducedMotion();
  const [navOpen, setNavOpen] = useState(false);
  const [guardSaving, setGuardSaving] = useState(false);
  const approving = useRef(false);
  const [approvalPending, setApprovalPending] = useState(false);
  const [compare, setCompare] = useState<{ live?: ConsoleLiveSnapshot; sandbox?: ConsoleLiveSnapshot }>({});
  const refreshSnapshot = ctx?.refreshSnapshot;

  useEffect(() => {
    if (inspectorMode !== "sandbox-diff" || !refreshSnapshot || props.snapshot) return;
    let active = true;
    void Promise.all([refreshSnapshot("live"), refreshSnapshot("sandbox")]).then(([live, sandbox]) => {
      if (active) setCompare({ live, sandbox });
    });
    return () => { active = false; };
  }, [inspectorMode, refreshSnapshot, props.snapshot]);

  const approvals = buildPendingApprovals(snapshot);
  const pendingTools = usePendingToolApprovals(snapshot?.instanceId, targetInstance, Boolean(ctx?.approvalsOpen));
  const approvalTotal = pendingTools
    ? pendingTools.page && approvals.length + pendingTools.page.total
    : approvals.length;
  const availableInstances = snapshot?.availableInstances;
  const instanceNames = new Map<string, number>();
  for (const instance of availableInstances ?? []) instanceNames.set(instance.name, (instanceNames.get(instance.name) ?? 0) + 1);
  const instances = availableInstances?.map((s) => ({
    value: s.active && snapshot?.instanceId ? snapshot.instanceId : s.id,
    label: instanceNames.get(s.name) === 1 ? s.name : `${s.name} · ${s.id}`
  }));
  const vitalSummary = snapshot ? [
    formatStateAndRhythm(snapshot),
    typeof snapshot.computeEnergy === "number" && `算力余量 ${Math.round(snapshot.computeEnergy * 100)}%`
  ].filter(Boolean).join(" · ") || undefined : undefined;

  const handleApproval = async (
    id: string,
    kind: "growth" | "task" | undefined,
    approve: boolean
  ): Promise<void> => {
    if (!ctx || mode !== "live" || approving.current) return;
    approving.current = true;
    setApprovalPending(true);
    try {
      if (kind === "task") {
        await ctx.postStudio("/api/studio/co-work-task", {
          action: approve ? "approve" : "pause",
          taskId: id
        });
        ctx.showToast(approve ? "任务已批准，等待执行器" : "已暂停该任务");
      } else {
        await ctx.postStudio("/api/studio/growth-proposal", {
          proposalId: id,
          decision: approve ? "approved" : "rejected"
        });
        ctx.showToast(approve ? "演化提案已批准并合入存档" : "已驳回演化提案");
      }
      await ctx.refreshSnapshot();
    } catch (err) {
      ctx.showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      approving.current = false;
      setApprovalPending(false);
    }
  };

  const inspector = <PolymorphicContextInspector
    mode={inspectorMode}
    trace={snapshot?.latestTrace}
    baselineTrace={(mode === "live" ? snapshot : compare.live)?.latestTrace}
    sandboxTrace={(mode === "sandbox" ? snapshot : compare.sandbox)?.latestTrace}
    onModeChange={ctx?.closeInspector}
  />;
  const dirty = ctx?.dirtyNavigation;
  const switchInstance = async (id: string) => {
    if (!ctx?.ownerToken) return;
    try {
      await ctx.postStudio("instances/select", { id });
      await ctx.refreshSnapshot();
    } catch (error) {
      ctx.showToast(`切换存档失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <div
      data-console-root=""
      data-current-path={pathname}
      data-accent-theme={accentTheme}
      data-appearance={appearance}
      data-sovereignty-mode={mode}
      data-nav-rail-mode={navRailMode}
      data-inspector-mode={inspectorMode}
      data-overlay-inspector={overlayInspector}
      data-compact-navigation={smallNav}
    >
      <SovereigntyViewportFrame
        targetInstance={targetInstance}
        onNavigate={(path) => ctx?.navigateConsole(path)}
        topBar={
          <HybridTopBar
            productName={props.productName}
            toolApprovals={pendingTools && snapshot?.instanceId && (
              <PendingToolApprovals key={JSON.stringify([targetInstance, snapshot.instanceId])} instance={snapshot.instanceId} pending={pendingTools} />
            )}
            approvalTotal={approvalTotal}
            activeInstanceId={snapshot?.instanceId || "unclaimed"}
            personaDisplay={snapshot?.personaName || "未就绪"}
            instances={instances}
            onInstanceChange={mode === "live" && (instances?.length ?? 0) > 1
              ? nextId => ctx?.guardDirtyChange(() => { void switchInstance(nextId); })
              : undefined}
            targetInstance={targetInstance}
            accentTheme={accentTheme}
            appearance={appearance}
            stateRev={snapshot?.stateRev}
            vitalSummary={vitalSummary}
            approvals={approvals}
            pending={approvalPending}
            approvalsOpen={ctx?.approvalsOpen ?? false}
            preferencesDisabled={ctx ? !ctx.canEditPreferences : undefined}
            onTargetModeChange={(nextMode) => ctx?.setMode(nextMode)}
            onAccentThemeChange={(nextTheme) => void ctx?.setAccentTheme(nextTheme)}
            onToggleAppearance={() => void ctx?.toggleAppearance()}
            onOpenOnboarding={() => ctx?.setOnboardingOpen(true)}
            onOpenNavigation={() => setNavOpen(true)}
            onOpenCommandPalette={() => ctx?.setPaletteOpen(true)}
            onToggleApprovals={() => ctx?.setApprovalsOpen(!(ctx?.approvalsOpen ?? false))}
            onClose={() => ctx?.setApprovalsOpen(false)}
            onApprove={(id, kind) => void handleApproval(id, kind, true)}
            onReject={(id, kind) => void handleApproval(id, kind, false)}
            onNavigate={(path) => ctx?.navigateConsole(path)}
            hrefFor={ctx?.getConsoleHref}
          />
        }
        navigationRail={
          <div data-channel-slot="navigation">
            <PolymorphicNavRail extensionLinks={links}
              mode={smallNav ? "mini" : navRailMode}
              activeDomain={activeDomain}
              activePath={pathname}
              preferencesDisabled={ctx ? !ctx.canEditPreferences : undefined}
              onModeChange={smallNav ? undefined : (nextRail) => void ctx?.setNavRailMode(nextRail)}
              onNavigate={(path) => ctx?.navigateConsole(path)}
              hrefFor={ctx?.getConsoleHref}
            />
          </div>
        }
        main={
          <div data-channel-slot="main">
            {!page && ctx?.loading ? <LinearProgress className="kernelbrand-bootstrap-progress" aria-label="正在连接守护进程" /> : null}
            {!page && ctx?.error ? (
              <Alert severity={snapshot ? "warning" : "error"} className="kernelbrand-connection-notice"
                action={<RippleButton size="sm" onClick={ctx.retryBootstrap}>重新连接</RippleButton>}>
                {snapshot ? "未能刷新，正在显示最近一次数据。" : "暂时无法连接守护进程。"} {ctx.error}
              </Alert>
            ) : null}
            <ConsoleExtensions key={JSON.stringify([targetInstance, snapshot?.instanceId])} registerNavigation={registerNavigation} snapshot={snapshot}>
              {page ? <main className="kernelbrand-main-rounded-card-outlet" aria-label={page.title} data-plugin-page={page.path}>
                <PluginPageHost key={page.pluginId + page.path} page={page} snapshot={snapshot} />
              </main> : !route && !snapshot && ctx?.loading ? <p role="status">正在加载控制台页面…</p>
                : renderRoutePageView(pathname, snapshot, (path) => ctx?.navigateConsole(path))}
            </ConsoleExtensions>
          </div>
        }
        contextInspector={
          <div data-channel-slot="inspector">{overlayInspector ? null : inspector}</div>
        }
        overlays={
          <div>
            <Drawer open={smallNav && navOpen} onClose={() => setNavOpen(false)} transitionDuration={reduced ? 0 : 220}
              slotProps={{ paper: { className: "kernelbrand-mobile-nav-drawer", "aria-label": "控制台导航" } }}>
              <header className="kernelbrand-drawer-title"><h2>工作区</h2><RippleButton size="sm" variant="ghost" ariaLabel="关闭导航" onClick={() => setNavOpen(false)}>{renderConsoleIcon("close")}</RippleButton></header>
              <PolymorphicNavRail extensionLinks={links} mode="expanded" activeDomain={activeDomain} activePath={pathname} hrefFor={ctx?.getConsoleHref}
                onNavigate={(path) => { setNavOpen(false); ctx?.navigateConsole(path); }} />
            </Drawer>
            <Drawer anchor="right" open={overlayInspector && inspectorMode !== "mini"}
              onClose={ctx?.closeInspector} transitionDuration={reduced ? 0 : 220}
              slotProps={{ paper: { className: "kernelbrand-mobile-inspector-drawer", "aria-label": "运行检视" } }}>
              {overlayInspector ? inspector : null}
            </Drawer>
            <Dialog open={Boolean(dirty)} onClose={() => { if (!guardSaving) dirty?.stay(); }} aria-labelledby="kernelbrand-dirty-title">
              <DialogTitle id="kernelbrand-dirty-title">有未保存的更改</DialogTitle>
              <DialogContent>保存当前编辑内容后继续切换，或放弃这次更改。</DialogContent>
              <DialogActions>
                <RippleButton variant="ghost" disabled={guardSaving} onClick={dirty?.stay}>继续编辑</RippleButton>
                <RippleButton variant="danger" disabled={guardSaving} onClick={dirty?.discard}>放弃更改</RippleButton>
                <RippleButton variant="primary" loading={guardSaving} onClick={() => {
                  if (!dirty || guardSaving) return;
                  setGuardSaving(true);
                  void dirty.save().finally(() => setGuardSaving(false));
                }}>保存并离开</RippleButton>
              </DialogActions>
            </Dialog>
            <CommandPaletteModal
              extensionItems={links}
              open={ctx?.paletteOpen ?? false}
              onNavigate={(path) => ctx?.navigateConsole(path)}
              onClose={() => ctx?.setPaletteOpen(false)}
            />
            {ctx?.onboardingOpen && mode === "live" && <OnboardingWizardOverlay
              open
              snapshot={snapshot}
              onClose={() => ctx?.setOnboardingOpen(false)}
            />}
            <Snackbar open={Boolean(ctx?.toastMessage)} anchorOrigin={{ vertical: "bottom", horizontal: "right" }}>
              <div className="kernelbrand-console-notification" role="status" aria-live="polite">{ctx?.toastMessage}</div>
            </Snackbar>
          </div>
        }
      />
    </div>
  );
}

export function ConsoleApp(props: ConsoleAppOptions = {}): ReactElement {
  const ctx = useConsole();
  const appearance = props.appearance ?? ctx?.appearance ?? "light";
  return (
    <StyledEngineProvider injectFirst>
      <ThemeProvider theme={consoleMaterialThemes[appearance]}>
        <MotionConfig reducedMotion="user">
          <LazyMotion features={domAnimation}><ConsoleShell {...props} /></LazyMotion>
        </MotionConfig>
      </ThemeProvider>
    </StyledEngineProvider>
  );
}

export function renderConsoleApp(options: ConsoleAppOptions = {}): ReactElement {
  const initialPath = options.pathname ?? "/dashboard";
  const router = createMemoryRouter([{
    path: "*",
    element: (
      <ConsoleProvider
        initialSnapshot={options.snapshot}
        initialOwnerToken={options.ownerToken}
        initialMode={options.mode}
        initialTheme={options.accentTheme}
        initialAppearance={options.appearance}
        initialNavRailMode={options.navRailMode}
        initialInspectorMode={options.inspectorMode}
        disableAutoFetch={true}
      >
        <ConsoleApp {...options} />
      </ConsoleProvider>
    )
  }], { initialEntries: [initialPath] });
  return <RouterProvider router={router} />;
}
