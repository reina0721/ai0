import type { ModelInstance, ProviderSource } from "@kernelbrand/protocol";
import { useMemo, useRef, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { JellySwitch, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import { CAPABILITY_LABELS, REASONING_EFFORT_LABELS } from "./provider-workbench-labels.js";
import { WorkspaceRow, WorkspaceSection, WorkspaceStatus, WorkspaceTag } from "./workspace-layout.js";

export function ProviderModelsPanel({ activeSource, activeSourceModels, modelUsages, openCatalog, onEdit, onDelete }: {
  activeSource: ProviderSource;
  activeSourceModels: readonly ModelInstance[];
  modelUsages: NonNullable<ConsoleLiveSnapshot["modelUsages"]>;
  openCatalog: () => void;
  onEdit: (model: ModelInstance) => void;
  onDelete: (model: ModelInstance) => void;
}) {
  const ctx = useConsole();
  const canWrite = ctx?.mode === "live" && Boolean(ctx.ownerToken);
  const remoteModels = activeSource.discoveredModels;
  const activeCatalogByModelId = useMemo(() => new Map(remoteModels.map((model) => [model.modelId, model])), [remoteModels]);
  const [testingModelId, setTestingModelId] = useState<string>();
  const [modelActionBusy, setModelActionBusy] = useState<string>();
  const toggling = useRef(false);
  const testing = useRef(false);

  const handleToggleModel = async (mdl: ModelInstance, enabled: boolean) => {
    if (!ctx || !canWrite || toggling.current) return;
    toggling.current = true;
    setModelActionBusy(mdl.id);
    try {
      await ctx.patchAdmin(`integrations/models/${encodeURIComponent(mdl.id)}`, { enabled }, "live");
      await ctx.refreshSnapshot();
      ctx.showToast(`模型「${mdl.displayName}」已${enabled ? "启用" : "停用"}`);
    } catch (err) {
      ctx.showToast(`更新状态失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      toggling.current = false;
      setModelActionBusy(undefined);
    }
  };

  const handleTestModel = async (mdl: ModelInstance) => {
    if (!ctx || testing.current) return;
    testing.current = true;
    setTestingModelId(mdl.id);
    try {
      const res = await ctx.postAdmin<{ ok: boolean; detail: string }>(
        `integrations/models/${encodeURIComponent(mdl.id)}/test`,
        {},
        "live"
      );
      await ctx.refreshSnapshot();
      ctx.showToast(res.detail);
    } catch (err) {
      ctx.showToast(`测试失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      testing.current = false;
      setTestingModelId(undefined);
    }
  };

  return (
    <WorkspaceSection>
      <WorkspaceRow>
        <div>
          <h2>该来源下的模型实例 ({activeSourceModels.length})</h2>
          <small>每个模型可独立启停、标注视觉/工具/深度思考能力并单独发起真实连通性测试。</small>
        </div>
        <div className="kernelbrand-workspace-actions">
          <RippleButton
            size="sm"
            variant="primary"
            data-open-remote-catalog="true"
            onClick={openCatalog}
          >
            {renderConsoleIcon("download", 13)}
            <span>模型目录 ({remoteModels.length})</span>
          </RippleButton>
        </div>
      </WorkspaceRow>

      {!activeSourceModels.length ? (
        <small>该来源下暂无模型实例。打开模型目录，选择要添加的模型。</small>
      ) : (
        <div className="kernelbrand-card-grid">
          {activeSourceModels.map((mdl) => {
            const usages = modelUsages[mdl.id] ?? [];
            const catalogModel = activeCatalogByModelId.get(mdl.modelId);
            const catalogWindow = catalogModel?.contextWindow ?? mdl.catalogContextWindow;
            const catalogIsInputLimit = catalogModel?.contextWindow !== undefined
              ? catalogModel.contextWindowIsInputLimit === true : mdl.catalogContextWindowIsInputLimit === true;
            const totalCatalogWindow = catalogIsInputLimit ? undefined : catalogWindow;
            const contextWindow = mdl.contextWindowOverride === undefined
              ? catalogWindow ?? mdl.contextWindow
              : Math.min(mdl.contextWindowOverride, totalCatalogWindow ?? Number.POSITIVE_INFINITY);
            const windowLabel = mdl.contextWindowOverride === undefined && catalogWindow !== undefined && catalogIsInputLimit
              ? "最大输入" : "上下文";
            const status = mdl.health.status;
            const tone =
              status === "ready"
                ? "live"
                : status === "error"
                  ? "danger"
                  : status === "configured"
                    ? "info"
                    : "warn";
            return (
              <article
                key={mdl.id}
                className="kernelbrand-entity-card"
                data-model-card={mdl.id}
                data-disabled={!mdl.enabled}
              >
                <div className="kernelbrand-entity-card__header">
                  <div className="kernelbrand-entity-card__title">
                    <div className="kernelbrand-entity-card__title-row">
                      <strong>{mdl.displayName}</strong>
                      <WorkspaceStatus data-tone="info">{CAPABILITY_LABELS[mdl.capabilityKind]}</WorkspaceStatus>
                    </div>
                    <small><code>{mdl.modelId}</code></small>
                  </div>
                  <JellySwitch
                    ariaLabel={`启用模型 ${mdl.displayName}`}
                    checked={mdl.enabled}
                    disabled={!canWrite || modelActionBusy === mdl.id}
                    onChange={(enabled) => void handleToggleModel(mdl, enabled)}
                  />
                </div>

                <div className="kernelbrand-entity-card__body">
                  <div className="kernelbrand-entity-card__badges">
                    <WorkspaceStatus data-tone={tone} data-model-status={mdl.id}>
                      {status === "ready" && mdl.health.latencyMs > 0
                        ? `就绪 ${mdl.health.latencyMs}ms`
                        : status === "ready"
                          ? "就绪"
                          : status === "error"
                            ? "测试失败"
                            : status === "configured"
                              ? "待配密钥"
                              : "未测试"}
                    </WorkspaceStatus>
                    {mdl.capabilities.vision ? <WorkspaceTag>视觉 Vision</WorkspaceTag> : null}
                    {mdl.capabilities.tools ? <WorkspaceTag>工具 Tools</WorkspaceTag> : null}
                    {mdl.capabilities.reasoning ? <WorkspaceTag>深度思考</WorkspaceTag> : null}
                    {contextWindow === undefined ? null : (
                      <WorkspaceTag>{windowLabel} {contextWindow.toLocaleString("zh-CN")} Tokens</WorkspaceTag>
                    )}
                    {mdl.reasoningEffort ? (
                      <WorkspaceTag>推理强度 {REASONING_EFFORT_LABELS[mdl.reasoningEffort]}</WorkspaceTag>
                    ) : null}
                  </div>

                  {mdl.health.detail ? (
                    <small>{mdl.health.detail}</small>
                  ) : null}

                  {usages.length > 0 ? (
                    <div className="kernelbrand-entity-card__badges">
                      {usages.slice(0, 2).map((u) => (
                        <span key={`${u.scope}:${u.targetId}`} className="kernelbrand-usage-pill">
                          {u.targetLabel}
                        </span>
                      ))}
                      {usages.length > 2 ? (
                        <span className="kernelbrand-usage-pill">+{usages.length - 2} 处引用</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div className="kernelbrand-entity-card__footer">
                  <div className="kernelbrand-entity-card__actions">
                    <RippleButton
                      size="sm"
                      variant="secondary"
                      data-test-model={mdl.id}
                      loading={testingModelId === mdl.id}
                      disabled={Boolean(testingModelId)}
                      onClick={() => void handleTestModel(mdl)}
                    >
                      {renderConsoleIcon("zap", 12)}
                      <span>测试</span>
                    </RippleButton>
                    <RippleButton
                      size="sm"
                      variant="secondary"
                      ariaLabel={`模型参数 ${mdl.displayName}`}
                      data-edit-model={mdl.id}
                      disabled={!canWrite}
                      onClick={() => onEdit(mdl)}
                    >
                      {renderConsoleIcon("sliders", 12)}
                      <span>模型参数</span>
                    </RippleButton>
                  </div>
                  <RippleButton
                    size="sm"
                    variant="ghost"
                    ariaLabel={`删除模型 ${mdl.displayName}`}
                    data-delete-model={mdl.id}
                    disabled={!canWrite}
                    onClick={() => onDelete(mdl)}
                  >
                    {renderConsoleIcon("trash", 13)}
                  </RippleButton>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </WorkspaceSection>
  );
}
