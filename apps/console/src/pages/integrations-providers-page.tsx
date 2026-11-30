import {
  type DiscoveredRemoteModel,
  type ModelInstance,
  type ProviderCapabilityKind,
  type ProviderSource
} from "@kernelbrand/protocol";
import ButtonBase from "@mui/material/ButtonBase";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";

import { useConsole } from "../context/ConsoleContext.js";
import {
  CompactInput,
  RippleButton
} from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import type { ConsoleRoute } from "../router/routes.js";
import {
  WorkspacePage,
  WorkspaceSection,
  WorkspaceStatus
} from "./workspace-layout.js";
import { WorkspaceConfirm, WorkspaceHeader } from "./workspace.js";
import { ProviderSourceSettings } from "./provider-source-settings.js";
import { ProviderSourceDialog } from "./provider-source-dialog.js";
import { CAPABILITY_LABELS, CAPABILITY_TABS } from "./provider-workbench-labels.js";
import { ProviderCatalogDrawer, type CatalogSelection } from "./provider-catalog-drawer.js";
import { ProviderModelsPanel } from "./provider-models-panel.js";
import { ProviderModelDialog } from "./provider-model-dialog.js";
import { modelCatalogNeedsRefresh } from "./provider-catalog-policy.js";
import { useProviderModelCatalog } from "./provider-model-catalog.js";

export interface IntegrationsProvidersPageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

const EMPTY_REMOTE_MODELS: readonly DiscoveredRemoteModel[] = [];
function getSourceMonogram(src: ProviderSource): string {
  const hay = `${src.vendor} ${src.label} ${src.adapterType}`.toLowerCase();
  if (hay.includes("deepseek")) return "DS";
  if (hay.includes("anthropic") || hay.includes("claude")) return "CL";
  if (hay.includes("openai")) return "OA";
  if (hay.includes("gemini") || hay.includes("google")) return "GM";
  if (hay.includes("siliconflow") || hay.includes("硅基")) return "SF";
  if (hay.includes("openrouter")) return "OR";
  if (hay.includes("ollama")) return "OL";
  if (hay.includes("fish") || hay.includes("sovits") || src.supportedCapabilities.includes("tts")) return "TTS";
  if (hay.includes("sensevoice") || hay.includes("funasr") || src.supportedCapabilities.includes("stt")) return "STT";
  if (src.supportedCapabilities.includes("guard_lora")) return "L0";
  if (src.supportedCapabilities.includes("rerank")) return "RR";
  if (src.supportedCapabilities.includes("embedding")) return "EM";
  return src.label.slice(0, 2).toUpperCase();
}

export function IntegrationsProvidersPage(props: IntegrationsProvidersPageProps): ReactElement {
  const ctx = useConsole();
  const snap = props.snapshot ?? ctx?.snapshot;
  const sources = snap?.infrastructure?.providerSources ?? [];
  const models = snap?.infrastructure?.modelInstances ?? [];
  const sourceUsages = snap?.providerUsages ?? {};
  const modelUsages = snap?.modelUsages ?? {};
  const canWrite = Boolean(ctx?.mode === "live" && ctx.ownerToken);

  const [category, setCategory] = useState<"all" | ProviderCapabilityKind>("all");
  const [search, setSearch] = useState("");
  const [selectedSourceId, setSelectedSourceId] = useState<string>("");

  const [catalogSourceId, setCatalogSourceId] = useState<string>();
  const { catalogRequests, handleFetchRemoteModels, fetchModelCatalogOnce, invalidate } = useProviderModelCatalog();
  const activeSourceId = useRef<string | undefined>(undefined);
  const [catalogSelection, setCatalogSelection] = useState<CatalogSelection>();
  const [importingCatalog, setImportingCatalog] = useState(false);

  // Add Source Dialog
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<ModelInstance | null>(null);
  // Delete confirmations
  const [deleteSourceTarget, setDeleteSourceTarget] = useState<ProviderSource | null>(null);
  const [deleteModelTarget, setDeleteModelTarget] = useState<ModelInstance | null>(null);
  const [deleting, setDeleting] = useState(false);

  const query = search.trim().toLowerCase();

  const filteredSources = useMemo(() => {
    return sources.filter((src) => {
      const srcModels = models.filter((m) => m.sourceId === src.id);
      if (category !== "all") {
        const matchesCat =
          src.supportedCapabilities.includes(category) ||
          srcModels.some((m) => m.capabilityKind === category);
        if (!matchesCat) return false;
      }
      if (!query) return true;
      return (
        src.label.toLowerCase().includes(query) ||
        src.vendor.toLowerCase().includes(query) ||
        src.id.toLowerCase().includes(query) ||
        srcModels.some(
          (m) => m.modelId.toLowerCase().includes(query) || m.displayName.toLowerCase().includes(query)
        )
      );
    });
  }, [sources, models, category, query]);

  const activeSource = useMemo(() => {
    return (
      filteredSources.find((s) => s.id === selectedSourceId) ??
      sources.find((s) => s.id === selectedSourceId) ??
      filteredSources[0] ??
      sources[0]
    );
  }, [filteredSources, sources, selectedSourceId]);

  const catalogRequest = activeSource ? catalogRequests[activeSource.id] : undefined;
  const fetchingModels = catalogRequest?.loading ?? false;
  const remoteModels = activeSource?.discoveredModels ?? EMPTY_REMOTE_MODELS;
  const registeredModelIds = new Set(models.filter((model) => model.sourceId === activeSource?.id).map((model) => model.modelId));
  useEffect(() => {
    activeSourceId.current = activeSource?.id;
    if (!activeSource) return;
    setSelectedSourceId(activeSource.id);
  }, [activeSource?.id]);

  const activeSourceModels = useMemo(() => {
    if (!activeSource) return [];
    return models.filter((m) => {
      if (m.sourceId !== activeSource.id) return false;
      if (category !== "all" && m.capabilityKind !== category) return false;
      if (query && !activeSource.label.toLowerCase().includes(query) && !activeSource.vendor.toLowerCase().includes(query)) {
        return m.modelId.toLowerCase().includes(query) || m.displayName.toLowerCase().includes(query);
      }
      return true;
    });
  }, [activeSource, models, category, query]);

  const openModelCatalog = (sourceId: string) => {
    setCatalogSelection(undefined);
    setCatalogSourceId(sourceId);
  };

  const handleImportCatalogModels = async (selectedModels: string[]) => {
    if (!ctx || !canWrite || !activeSource || fetchingModels || importingCatalog || selectedModels.length === 0) return;
    const sourceId = activeSource.id;
    setImportingCatalog(true);
    try {
      await ctx.postAdmin(`integrations/sources/${encodeURIComponent(sourceId)}/import-models`, { modelIds: selectedModels }, "live");
      await ctx.refreshSnapshot();
      setCatalogSelection((selection) => selection?.sourceId === sourceId ? undefined : selection);
      ctx.showToast(`已添加 ${selectedModels.length} 个模型`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.showToast(message === "MODEL_NOT_IN_CATALOG"
        ? "部分模型已不在目录中，请重新拉取后再选择。"
        : `添加模型失败：${message}`);
    } finally {
      setImportingCatalog(false);
    }
  };

  const openEditModel = (mdl: ModelInstance) => {
    setEditingModel(mdl);
    const source = sources.find((item) => item.id === mdl.sourceId);
    const catalogEntry = source?.discoveredModels.find((entry) => entry.modelId === mdl.modelId);
    if (source && mdl.capabilityKind === "chat" && modelCatalogNeedsRefresh(source, mdl, catalogEntry)) fetchModelCatalogOnce(source);
  };
  const editingSource = sources.find((source) => source.id === editingModel?.sourceId);

  const handleConfirmDeleteSource = async () => {
    if (!ctx || !canWrite || !deleteSourceTarget || deleting) return;
    setDeleting(true);
    try {
      await ctx.deleteAdmin(`integrations/sources/${encodeURIComponent(deleteSourceTarget.id)}`, "live");
      setDeleteSourceTarget(null);
      await ctx.refreshSnapshot();
      ctx.showToast(`已删除来源「${deleteSourceTarget.label}」`);
    } catch (err) {
      ctx.showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  const handleConfirmDeleteModel = async () => {
    if (!ctx || !canWrite || !deleteModelTarget || deleting) return;
    setDeleting(true);
    try {
      await ctx.deleteAdmin(`integrations/models/${encodeURIComponent(deleteModelTarget.id)}`, "live");
      setDeleteModelTarget(null);
      await ctx.refreshSnapshot();
      ctx.showToast(`已移除模型「${deleteModelTarget.displayName}」`);
    } catch (err) {
      ctx.showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <MainRoundedCardOutlet domainId="integrations" activePath={props.pathname} onNavigate={props.onNavigate}>
      <WorkspacePage data-providers-page="true">
        <WorkspaceHeader title="服务提供商">
          <RippleButton variant="secondary" size="sm" onClick={() => ctx?.navigateConsole("/config/profiles")}>
            {renderConsoleIcon("rules", 13)}
            <span>去配置文件指派模型</span>
          </RippleButton>
          <RippleButton
            variant="primary"
            data-add-provider="true"
            disabled={!canWrite}
            onClick={() => setAddSourceOpen(true)}
          >
            {renderConsoleIcon("plus", 14)}
            <span>新增服务来源</span>
          </RippleButton>
        </WorkspaceHeader>

        <div className="kernelbrand-filter-bar">
          <div className="kernelbrand-filter-bar__search">
            <CompactInput
              type="search"
              ariaLabel="搜索服务来源或模型"
              value={search}
              placeholder="搜索来源名称、厂商或 Model ID…"
              onInput={setSearch}
            />
          </div>
          <div className="kernelbrand-cap-segment" role="tablist" aria-label="服务能力分类">
            {CAPABILITY_TABS.map((tab) => (
              <ButtonBase
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={category === tab.id}
                className="kernelbrand-cap-segment__btn"
                data-provider-filter={tab.id}
                onClick={() => setCategory(tab.id)}
              >
                {tab.label}
              </ButtonBase>
            ))}
          </div>
        </div>

        <div className="kernelbrand-master-detail">
          {/* Left Rail: Tier-1 Provider Sources (Cherry Studio / LobeChat / AstrBot tonal list) */}
          <aside className="kernelbrand-source-rail" aria-label="服务提供商来源列表">
            <div className="kernelbrand-source-rail__header">
              <strong>服务来源 ({filteredSources.length})</strong>
              <RippleButton
                size="sm"
                variant="ghost"
                ariaLabel="快速新增服务来源"
                disabled={!canWrite}
                onClick={() => setAddSourceOpen(true)}
              >
                {renderConsoleIcon("plus", 13)}
              </RippleButton>
            </div>
            {filteredSources.map((src) => {
              const srcModels = models.filter((m) => m.sourceId === src.id);
              const enabledCount = srcModels.filter((m) => m.enabled).length;
              const isSelected = activeSource?.id === src.id;
              const envKeysCount = src.apiKeys.filter((k) => k.kind === "env_var").length;
              const isLocalNoKey = src.adapterType === "ollama" || src.adapterType === "builtin_local" || src.baseUrl.includes("127.0.0.1") || src.baseUrl.includes("localhost");
              const hasActiveKey = src.apiKeys.some((k) => k.enabled && (k.kind === "vault_secret" || k.envPresent));
              const dotState = !src.enabled
                ? "disabled"
                : hasActiveKey || isLocalNoKey
                  ? "ready"
                  : "needs_key";
              const keySummary =
                src.apiKeys.length > 0
                  ? `${src.apiKeys.length} Keys${envKeysCount > 0 ? " · $ENV" : ""}`
                  : isLocalNoKey
                    ? "本地免密钥"
                    : "待配密钥";
              return (
                <ButtonBase
                  key={src.id}
                  type="button"
                  className="kernelbrand-source-item"
                  data-source-item={src.id}
                  data-selected={isSelected}
                  onClick={() => setSelectedSourceId(src.id)}
                >
                  <span className="kernelbrand-vendor-avatar" aria-hidden="true">
                    {getSourceMonogram(src)}
                  </span>
                  <div className="kernelbrand-source-item__body">
                    <span className="kernelbrand-source-item__name">{src.label}</span>
                    <span className="kernelbrand-source-item__meta">{keySummary}</span>
                  </div>
                  <div className="kernelbrand-source-item__trail">
                    <span
                      className="kernelbrand-source-dot"
                      data-state={dotState}
                      title={!src.enabled ? "已停用" : dotState === "ready" ? "已就绪" : "待配置 API Key"}
                    />
                    <span className="kernelbrand-source-count" title={`已启用 ${enabledCount} / 共 ${srcModels.length} 个模型`}>
                      {enabledCount}
                    </span>
                  </div>
                </ButtonBase>
              );
            })}
            {!filteredSources.length ? (
              <small style={{ padding: 8 }}>当前筛选下暂无服务来源。</small>
            ) : null}
          </aside>

          {/* Right Workbench: Source Credentials + Tier-2 Model Instances */}
          <div className="kernelbrand-workspace-stack">
            {activeSource ? (
              <>
                <ProviderSourceSettings
                  key={activeSource.id}
                  activeSource={activeSource}
                  usageCount={sourceUsages[activeSource.id]?.length ?? 0}
                  fetchingModels={fetchingModels}
                  onDelete={setDeleteSourceTarget}
                  invalidateCatalog={(sourceId) => {
                    invalidate(sourceId);
                    setCatalogSelection((selection) => selection?.sourceId === sourceId ? undefined : selection);
                  }}
                  openAndFetchCatalog={async (source) => {
                    if (activeSourceId.current === source.id) openModelCatalog(source.id);
                    await handleFetchRemoteModels(source);
                  }}
                />

                <ProviderModelsPanel
                  activeSource={activeSource}
                  activeSourceModels={activeSourceModels}
                  modelUsages={modelUsages}
                  openCatalog={() => {
                    openModelCatalog(activeSource.id);
                    if (!activeSource.lastFetchedAt || remoteModels.some((entry) =>
                      entry.inferredCapability === "chat" && modelCatalogNeedsRefresh(activeSource, { modelId: entry.modelId }, entry)
                    )) fetchModelCatalogOnce(activeSource);
                  }}
                  onEdit={openEditModel}
                  onDelete={setDeleteModelTarget}
                />
              </>
            ) : (
              <WorkspaceSection>
                <small>请先点击右上角「新增服务来源」添加大模型或多模态接入点。</small>
              </WorkspaceSection>
            )}
          </div>
        </div>

        <ProviderCatalogDrawer
          open={catalogSourceId !== undefined && catalogSourceId === activeSource?.id}
          activeSource={activeSource}
          remoteModels={remoteModels}
          registeredModelIds={registeredModelIds}
          catalogRequest={catalogRequest}
          canWrite={canWrite}
          importingCatalog={importingCatalog}
          catalogSelection={catalogSelection}
          setCatalogSelection={setCatalogSelection}
          refresh={(source) => void handleFetchRemoteModels(source)}
          importModels={(selectedModels) => void handleImportCatalogModels(selectedModels)}
          onClose={() => setCatalogSourceId(undefined)}
        />

        <ProviderSourceDialog open={addSourceOpen} onClose={() => setAddSourceOpen(false)} onCreated={(source) => {
          setSelectedSourceId(source.id);
          openModelCatalog(source.id);
          void handleFetchRemoteModels(source);
        }} />

        {editingModel && <ProviderModelDialog
          key={editingModel.id}
          editingModel={editingModel}
          editingSource={editingSource}
          modelCatalogRequest={editingSource ? catalogRequests[editingSource.id] : undefined}
          refreshCatalog={(source) => void handleFetchRemoteModels(source, false)}
          onClose={() => setEditingModel(null)}
        />}

        {deleteSourceTarget ? (
          <WorkspaceConfirm
            title={`删除服务来源「${deleteSourceTarget.label}」`}
            description={
              (sourceUsages[deleteSourceTarget.id]?.length ?? 0) > 0
                ? `该来源下的模型正被引用：${sourceUsages[deleteSourceTarget.id]!.map((u) => u.targetLabel).join("、")}。请先解绑后再删除。`
                : "删除来源将同步删除该来源下的所有模型实例与宿主机 Vault 中的对应 API Keys。"
            }
            busy={deleting}
            onCancel={() => setDeleteSourceTarget(null)}
            onConfirm={() => void handleConfirmDeleteSource()}
          />
        ) : null}

        {deleteModelTarget ? (
          <WorkspaceConfirm
            title={`移除模型实例「${deleteModelTarget.displayName}」`}
            description={
              (modelUsages[deleteModelTarget.id]?.length ?? 0) > 0
                ? `该模型正被引用：${modelUsages[deleteModelTarget.id]!.map((u) => u.targetLabel).join("、")}。请先在对应配置中更换模型后再移除。`
                : "仅从当前来源移除该模型实例，不会影响来源的 API Key 与其他模型。"
            }
            busy={deleting}
            onCancel={() => setDeleteModelTarget(null)}
            onConfirm={() => void handleConfirmDeleteModel()}
          />
        ) : null}
      </WorkspacePage>
    </MainRoundedCardOutlet>
  );
}
