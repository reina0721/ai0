import type { DiscoveredRemoteModel, ProviderCapabilityKind, ProviderCatalogSource, ProviderSource } from "@kernelbrand/protocol";
import Checkbox from "@mui/material/Checkbox";
import Drawer from "@mui/material/Drawer";
import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { CompactInput, CompactSelect, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { CatalogRequest } from "./provider-model-catalog.js";
import { CAPABILITY_LABELS, CAPABILITY_TABS } from "./provider-workbench-labels.js";
import { WorkspaceStatus, WorkspaceTag } from "./workspace-layout.js";

export interface CatalogSelection {
  sourceId: string;
  modelIds: readonly string[];
}

const CATALOG_SOURCE_LABELS: Record<ProviderCatalogSource, string> = {
  upstream: "上游 API",
  official_docs: "官方文档",
  built_in: "内建目录"
};

export function ProviderCatalogDrawer({
  open, activeSource, remoteModels, registeredModelIds, catalogRequest, canWrite,
  importingCatalog, catalogSelection, setCatalogSelection, refresh, importModels, onClose
}: {
  open: boolean;
  activeSource?: ProviderSource;
  remoteModels: readonly DiscoveredRemoteModel[];
  registeredModelIds: ReadonlySet<string>;
  catalogRequest?: CatalogRequest;
  canWrite: boolean;
  importingCatalog: boolean;
  catalogSelection?: CatalogSelection;
  setCatalogSelection: Dispatch<SetStateAction<CatalogSelection | undefined>>;
  refresh: (source: ProviderSource) => void;
  importModels: (selectedModels: string[]) => void;
  onClose: () => void;
}) {
  const [catalogSearch, setCatalogSearch] = useState("");
  const [catalogFilter, setCatalogFilter] = useState<"all" | ProviderCapabilityKind>("all");
  const fetchingModels = catalogRequest?.loading ?? false;
  const catalogSource = activeSource?.catalogSource;
  const selectedCatalogIds = catalogSelection?.sourceId === activeSource?.id ? catalogSelection?.modelIds : undefined;
  const selectedModels = remoteModels
    .filter((model) => selectedCatalogIds?.includes(model.modelId) && !registeredModelIds.has(model.modelId))
    .map((model) => model.modelId);

  const filteredRemoteModels = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return remoteModels.filter((item) => {
      if (catalogFilter !== "all" && item.inferredCapability !== catalogFilter) return false;
      if (!q) return true;
      return item.modelId.toLowerCase().includes(q) || (item.ownedBy ?? "").toLowerCase().includes(q);
    });
  }, [remoteModels, catalogSearch, catalogFilter]);

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      slotProps={{ paper: { className: "kernelbrand-drawer-surface" } }}
    >
      <header className="kernelbrand-drawer-header">
        <div>
          <h2 style={{ margin: 0 }}>模型目录 · {activeSource?.label}</h2>
          {catalogSource ? <WorkspaceTag>目录来源：{CATALOG_SOURCE_LABELS[catalogSource]}</WorkspaceTag> : null}
          <small role="status" style={{ display: "block" }}>
            {catalogRequest?.notice || (activeSource?.lastFetchedAt ? `已缓存 ${remoteModels.length} 个模型` : "尚未拉取模型目录")}
          </small>
        </div>
        <div className="kernelbrand-workspace-actions">
          {activeSource ? (
            <RippleButton
              size="sm"
              variant="secondary"
              ariaLabel="重新拉取"
              loading={fetchingModels}
              disabled={!canWrite || importingCatalog}
              onClick={() => refresh(activeSource)}
            >
              {renderConsoleIcon("refresh", 13)}
              <span>重新拉取</span>
            </RippleButton>
          ) : null}
          <RippleButton size="sm" variant="ghost" ariaLabel="关闭模型目录" onClick={onClose}>
            {renderConsoleIcon("close", 15)}
          </RippleButton>
        </div>
      </header>
      <div className="kernelbrand-drawer-body">
        <div className="kernelbrand-filter-bar">
          <div className="kernelbrand-filter-bar__search">
            <CompactInput
              type="search"
              ariaLabel="过滤远端模型"
              value={catalogSearch}
              placeholder="搜索远端 Model ID…"
              onInput={setCatalogSearch}
            />
          </div>
          <div style={{ minWidth: 130 }}>
            <CompactSelect
              ariaLabel="筛选远端模型能力"
              value={catalogFilter}
              onChange={(v) => setCatalogFilter(v as "all" | ProviderCapabilityKind)}
              options={CAPABILITY_TABS.map((t) => ({ value: t.id, label: t.label }))}
            />
          </div>
        </div>

        {filteredRemoteModels.map((item) => {
          const alreadyAdded = registeredModelIds.has(item.modelId);
          return (
            <div key={item.modelId} className="kernelbrand-remote-model-row" data-remote-model={item.modelId}>
              <div style={{ minWidth: 0 }}>
                <div><strong><code>{item.modelId}</code></strong></div>
                <div className="kernelbrand-entity-card__badges" style={{ marginTop: 4 }}>
                  <WorkspaceStatus data-tone="info">{CAPABILITY_LABELS[item.inferredCapability]}</WorkspaceStatus>
                  {item.capabilities?.vision ? <WorkspaceTag>Vision</WorkspaceTag> : null}
                  {item.capabilities?.reasoning ? <WorkspaceTag>Reasoning</WorkspaceTag> : null}
                  {item.ownedBy ? <small>{item.ownedBy}</small> : null}
                </div>
              </div>
              <div className="kernelbrand-workspace-actions">
                {alreadyAdded ? <WorkspaceStatus data-tone="good">已添加</WorkspaceStatus> : null}
                <Checkbox
                  size="small"
                  checked={alreadyAdded || (selectedCatalogIds?.includes(item.modelId) ?? false)}
                  disabled={!canWrite || alreadyAdded || importingCatalog || fetchingModels}
                  slotProps={{ input: { "aria-label": `选择模型 ${item.modelId}` } }}
                  onChange={(_, checked) => {
                    if (!activeSource) return;
                    const sourceId = activeSource.id;
                    setCatalogSelection((selection) => {
                      const previous = selection?.sourceId === sourceId ? selection.modelIds : [];
                      return {
                        sourceId,
                        modelIds: checked ? [...previous, item.modelId] : previous.filter((id) => id !== item.modelId)
                      };
                    });
                  }}
                />
              </div>
            </div>
          );
        })}
        {!filteredRemoteModels.length ? (
          <small>
            {fetchingModels
              ? "正在请求上游接口…"
              : "暂无匹配模型。可调整筛选条件或重新拉取。"}
          </small>
        ) : null}
      </div>
      {canWrite ? (
        <footer className="kernelbrand-drawer-footer">
          <small>已选 {selectedModels.length} 个模型</small>
          <RippleButton
            size="sm"
            variant="primary"
            ariaLabel="添加所选模型"
            loading={importingCatalog}
            disabled={fetchingModels || selectedModels.length === 0}
            onClick={() => importModels(selectedModels)}
          >
            {renderConsoleIcon("plus", 13)}
            <span>添加所选模型</span>
          </RippleButton>
        </footer>
      ) : null}
    </Drawer>
  );
}
