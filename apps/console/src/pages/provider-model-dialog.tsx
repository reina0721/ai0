import { getSupportedReasoningEfforts } from "@kernelbrand/model-providers/metadata";
import { modelCatalogNeedsRefresh } from "./provider-catalog-policy.js";
import type { ModelInstance, ProviderCapabilityKind, ProviderSource, ReasoningEffort } from "@kernelbrand/protocol";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import { useRef, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, JellySwitch, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { CatalogRequest } from "./provider-model-catalog.js";
import { CAPABILITY_TABS, REASONING_EFFORT_LABELS } from "./provider-workbench-labels.js";
import { WorkspaceField, WorkspaceGrid, WorkspaceRow, WorkspaceStatus } from "./workspace-layout.js";

const MIN_CONTEXT_WINDOW = 512;
const MAX_CONTEXT_WINDOW = 4_000_000;
const MIN_OUTPUT_TOKENS = 64;
const MAX_OUTPUT_TOKENS = 128_000;

export function ProviderModelDialog({ editingModel, editingSource, modelCatalogRequest, refreshCatalog, onClose }: {
  editingModel: ModelInstance;
  editingSource?: ProviderSource;
  modelCatalogRequest?: CatalogRequest;
  refreshCatalog: (source: ProviderSource) => void;
  onClose: () => void;
}) {
  const ctx = useConsole();
  const canWrite = ctx?.mode === "live" && Boolean(ctx.ownerToken);
  const pending = useRef(false);
  const [editModelName, setEditModelName] = useState(editingModel.displayName);
  const [editModelCap, setEditModelCap] = useState<ProviderCapabilityKind>(editingModel.capabilityKind);
  const [editModelTemp, setEditModelTemp] = useState(String(editingModel.defaultTemperature));
  const [editModelMaxTok, setEditModelMaxTok] = useState<string>();
  const [editModelCtx, setEditModelCtx] = useState<string>();
  const [editReasoningEffort, setEditReasoningEffort] = useState<ReasoningEffort | "">(editingModel.reasoningEffort ?? "");
  const [editModelVision, setEditModelVision] = useState(editingModel.capabilities.vision);
  const [editModelTools, setEditModelTools] = useState(editingModel.capabilities.tools);
  const [editModelReasoning, setEditModelReasoning] = useState(editingModel.capabilities.reasoning);
  const [editModelParamsJson, setEditModelParamsJson] = useState(() => JSON.stringify(editingModel.customParams ?? {}, null, 2));
  const [savingModel, setSavingModel] = useState(false);

  const editingCatalogModel = editingSource?.discoveredModels.find((entry) => entry.modelId === editingModel.modelId);
  const catalogContextWindow = editingCatalogModel?.contextWindow ?? editingModel.catalogContextWindow;
  const catalogWindowIsInputLimit = editingCatalogModel?.contextWindow !== undefined
    ? editingCatalogModel.contextWindowIsInputLimit === true : editingModel.catalogContextWindowIsInputLimit === true;
  const catalogMaxOutputTokens = editingCatalogModel?.maxOutputTokens ?? editingModel.catalogMaxOutputTokens;
  const supportsTemperature = editingCatalogModel?.supportsTemperature ?? editingModel.supportsTemperature;
  const catalogEffortOptions = editingCatalogModel?.supportedReasoningEfforts ?? editingModel.supportedReasoningEfforts;
  const supportedReasoningEfforts = editingSource && editingSource.adapterType !== "builtin_local" && editModelCap === "chat"
    ? getSupportedReasoningEfforts(editingSource.adapterType, editingModel.modelId, {
        supportedReasoningEfforts: catalogEffortOptions,
        chatProtocol: editingCatalogModel?.chatProtocol ?? editingModel.chatProtocol
      }, editingSource.baseUrl)
    : [];
  const reasoningOptions = [
    { value: "" as const, label: "默认" },
    ...supportedReasoningEfforts.map((effort) => ({ value: effort, label: REASONING_EFFORT_LABELS[effort] }))
  ];
  const unsupportedReasoningEffort = editModelCap === "chat" && editReasoningEffort !== "" &&
    !supportedReasoningEfforts.includes(editReasoningEffort);
  const needsModelCatalogRefresh = editingSource && editModelCap === "chat" &&
    modelCatalogNeedsRefresh(editingSource, editingModel, editingCatalogModel);
  const hasSavedManualOutput = (
    editingModel.useCatalogMaxOutputTokens === false ||
    (editingModel.useCatalogMaxOutputTokens === undefined &&
      editingModel.defaultMaxTokens !== (editingModel.capabilityKind === "chat" ? 4096 : 512))
  );
  const contextWindowValue = editModelCtx ?? String(editingModel.contextWindowOverride ?? catalogContextWindow ?? editingModel.contextWindow ?? "");
  const maxOutputValue = editModelMaxTok ?? String(
    (hasSavedManualOutput ? undefined : catalogMaxOutputTokens) ?? editingModel.defaultMaxTokens ?? ""
  );
  const contextWindowOverride = editModelCtx === undefined
    ? editingModel.contextWindowOverride ?? null
    : editModelCtx.trim() ? Number(editModelCtx) : null;
  const useCatalogContextWindow = contextWindowOverride === null &&
    (catalogContextWindow !== undefined || editingModel.useCatalogContextWindow === true);
  const contextWindowError = contextWindowOverride !== null &&
    (!Number.isInteger(contextWindowOverride) || contextWindowOverride < MIN_CONTEXT_WINDOW || contextWindowOverride > MAX_CONTEXT_WINDOW)
    ? "请输入 512 到 4000000 之间的整数。"
    : undefined;
  const maxOutputTokens = editModelMaxTok?.trim() ? Number(editModelMaxTok) : undefined;
  const useCatalogMaxOutputTokens = maxOutputTokens !== undefined ? false
    : catalogMaxOutputTokens !== undefined && (editModelMaxTok !== undefined || !hasSavedManualOutput)
      ? true : editingModel.useCatalogMaxOutputTokens;
  const maxOutputTokensError = maxOutputTokens !== undefined &&
    (!Number.isInteger(maxOutputTokens) || maxOutputTokens < MIN_OUTPUT_TOKENS || maxOutputTokens > MAX_OUTPUT_TOKENS)
    ? "请输入 64 到 128000 之间的整数。"
    : undefined;

  const handleSaveModelParams = async () => {
    if (!ctx || !canWrite || pending.current || contextWindowError || maxOutputTokensError || unsupportedReasoningEffort) return;
    let customParams: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(editModelParamsJson.trim() || "{}") as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("自定义参数必须是 JSON 对象");
      }
      customParams = parsed as Record<string, unknown>;
    } catch (err) {
      ctx.showToast(`自定义参数 JSON 有误：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    pending.current = true;
    setSavingModel(true);
    try {
      await ctx.patchAdmin(`integrations/models/${encodeURIComponent(editingModel.id)}`, {
        displayName: editModelName.trim() || editingModel.modelId,
        capabilityKind: editModelCap,
        ...(supportsTemperature === false ? {} : { defaultTemperature: Math.max(0, Math.min(2, Number(editModelTemp) || 0)) }),
        ...(maxOutputTokens === undefined ? {} : { defaultMaxTokens: maxOutputTokens }),
        ...(useCatalogMaxOutputTokens === undefined ? {} : { useCatalogMaxOutputTokens }),
        useCatalogContextWindow,
        contextWindowOverride,
        reasoningEffort: editModelCap === "chat" ? editReasoningEffort || null : null,
        capabilities: {
          vision: editModelVision,
          tools: editModelTools,
          reasoning: editModelReasoning,
          streaming: editingModel.capabilities.streaming
        },
        customParams
      }, "live");
      await ctx.refreshSnapshot();
      onClose();
      ctx.showToast(`已保存模型「${editModelName.trim() || editingModel.modelId}」参数`);
    } catch (err) {
      ctx.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      pending.current = false;
      setSavingModel(false);
    }
  };

  return (
    <Dialog open onClose={() => !savingModel && onClose()} fullWidth maxWidth="sm">
      <DialogTitle>模型参数设置 · {editingModel.modelId}</DialogTitle>
      <DialogContent>
        <div className="kernelbrand-workspace-stack" style={{ paddingTop: 6 }}>
          <WorkspaceGrid columns={2}>
            <WorkspaceField>
              <label>显示别名</label>
              <CompactInput ariaLabel="编辑模型别名" value={editModelName} onInput={setEditModelName} />
            </WorkspaceField>
            <WorkspaceField>
              <span>能力分类</span>
              <CompactSelect
                ariaLabel="编辑模型能力分类"
                value={editModelCap}
                onChange={(v) => setEditModelCap(v as ProviderCapabilityKind)}
                options={CAPABILITY_TABS.filter((t) => t.id !== "all").map((t) => ({ value: t.id, label: t.label }))}
              />
            </WorkspaceField>
          </WorkspaceGrid>
          <WorkspaceGrid columns={2}>
            <WorkspaceField>
              <label>Temperature</label>
              <CompactInput
                type="number"
                ariaLabel="编辑 Temperature"
                value={editModelTemp}
                disabled={supportsTemperature === false}
                onInput={setEditModelTemp}
              />
              {supportsTemperature === false ? <small>接口声明此模型不支持调节 Temperature。</small> : null}
            </WorkspaceField>
            <WorkspaceField>
              <label>最大输出 Tokens</label>
              <CompactInput
                type="number"
                ariaLabel="编辑 Max Tokens"
                min={editModelMaxTok === undefined ? undefined : MIN_OUTPUT_TOKENS}
                max={editModelMaxTok === undefined ? undefined : MAX_OUTPUT_TOKENS}
                step={1}
                unit="Tokens"
                value={maxOutputValue}
                error={maxOutputTokensError}
                onInput={setEditModelMaxTok}
              />
              <small>
                {catalogMaxOutputTokens === undefined
                  ? "接口暂无输出上限，沿用已保存的数值。"
                  : `接口最大输出 ${catalogMaxOutputTokens.toLocaleString("zh-CN")} Tokens。清空可恢复接口值。`}
                {catalogMaxOutputTokens !== undefined && Number(maxOutputValue) > catalogMaxOutputTokens
                  ? " 实际最大输出受接口上限限制。" : null}
              </small>
            </WorkspaceField>
          </WorkspaceGrid>
          <WorkspaceGrid columns={2}>
            <WorkspaceField>
              <label>上下文窗口</label>
              <CompactInput
                type="number"
                ariaLabel="上下文窗口覆盖"
                min={MIN_CONTEXT_WINDOW}
                max={MAX_CONTEXT_WINDOW}
                step={1}
                unit="Tokens"
                value={contextWindowValue}
                error={contextWindowError}
                placeholder="沿用配置档案"
                onInput={setEditModelCtx}
              />
              <small>
                {catalogContextWindow !== undefined
                  ? `${catalogWindowIsInputLimit ? "接口最大输入" : "接口上下文窗口"} ${catalogContextWindow.toLocaleString("zh-CN")} Tokens。清空可恢复接口值。`
                  : editingModel.contextWindow !== undefined
                    ? `历史记录 ${editingModel.contextWindow.toLocaleString("zh-CN")} Tokens。`
                    : "接口暂无窗口信息。"}
                {catalogContextWindow !== undefined && !catalogWindowIsInputLimit && contextWindowOverride !== null && contextWindowOverride > catalogContextWindow
                  ? " 实际窗口受接口上限限制。" : null}
                {catalogContextWindow === undefined && useCatalogContextWindow
                  ? " 接口未返回窗口时沿用配置档案预算。" : null}
              </small>
            </WorkspaceField>
            {editModelCap === "chat" ? (
              <WorkspaceField>
                <span>推理强度</span>
                <CompactSelect<ReasoningEffort | "">
                  ariaLabel="推理强度"
                  value={editReasoningEffort}
                  options={reasoningOptions}
                  disabled={!supportedReasoningEfforts.length && !unsupportedReasoningEffort}
                  onChange={setEditReasoningEffort}
                />
                {unsupportedReasoningEffort ? (
                  <small role="status">已保存的档位当前不可用。请选择可用档位或恢复默认。</small>
                ) : null}
                {!unsupportedReasoningEffort && supportedReasoningEfforts.length === 0 ? (
                  <small>{needsModelCatalogRefresh && catalogEffortOptions === undefined
                    ? "接口目录暂无推理档位信息。" : "此模型未提供可配置的推理档位。"}</small>
                ) : null}
              </WorkspaceField>
            ) : null}
          </WorkspaceGrid>
          {needsModelCatalogRefresh && editingSource ? (
            <WorkspaceRow>
              <small role="status">
                {modelCatalogRequest?.loading ? "正在刷新模型接口数据…"
                  : modelCatalogRequest?.failed ? modelCatalogRequest.notice : "可刷新模型目录以获取最新接口数据。"}
              </small>
              <RippleButton
                size="sm"
                variant="secondary"
                ariaLabel={modelCatalogRequest?.failed ? "重试刷新模型目录" : "刷新模型目录"}
                disabled={!canWrite || savingModel}
                loading={modelCatalogRequest?.loading}
                onClick={() => refreshCatalog(editingSource)}
              >
                {modelCatalogRequest?.failed ? "重试刷新模型目录" : "刷新模型目录"}
              </RippleButton>
            </WorkspaceRow>
          ) : null}
          <div className="kernelbrand-workspace-actions">
            <JellySwitch label="视觉 Vision" checked={editModelVision} onChange={setEditModelVision} />
            <JellySwitch label="工具调用 Tools" checked={editModelTools} onChange={setEditModelTools} />
            <JellySwitch label="支持推理" checked={editModelReasoning} onChange={setEditModelReasoning} />
          </div>
          <WorkspaceField>
            <label>额外透传参数 (customParams JSON)</label>
            <CompactInput multiline rows={3} ariaLabel="自定义模型参数 JSON" value={editModelParamsJson} onInput={setEditModelParamsJson} />
          </WorkspaceField>
        </div>
      </DialogContent>
      <DialogActions>
        <RippleButton variant="ghost" disabled={savingModel} onClick={() => onClose()}>取消</RippleButton>
        <RippleButton
          variant="primary"
          ariaLabel="保存模型参数"
          loading={savingModel}
          disabled={Boolean(contextWindowError || maxOutputTokensError) || unsupportedReasoningEffort}
          onClick={() => void handleSaveModelParams()}
        >
          {renderConsoleIcon("save", 13)}
          <span>保存模型参数</span>
        </RippleButton>
      </DialogActions>
    </Dialog>
  );
}
