import type { KeyRotationStrategy, ProviderSource } from "@kernelbrand/protocol";
import { useRef, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, JellySwitch, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import { CAPABILITY_LABELS } from "./provider-workbench-labels.js";
import { WorkspaceField, WorkspaceGrid, WorkspaceRow, WorkspaceSection, WorkspaceStatus, WorkspaceTag } from "./workspace-layout.js";
import { useWorkspaceDraft } from "./workspace.js";

export function ProviderSourceSettings({
  activeSource, usageCount, fetchingModels, onDelete, invalidateCatalog, openAndFetchCatalog
}: {
  activeSource: ProviderSource;
  usageCount: number;
  fetchingModels: boolean;
  onDelete: (source: ProviderSource) => void;
  invalidateCatalog: (sourceId: string) => void;
  openAndFetchCatalog: (source: ProviderSource) => Promise<void>;
}) {
  const ctx = useConsole();
  const canWrite = ctx?.mode === "live" && Boolean(ctx.ownerToken);
  const sourcePath = "integrations/sources/" + encodeURIComponent(activeSource.id);
  const draft = useWorkspaceDraft({
    label: activeSource.label,
    baseUrl: activeSource.baseUrl,
    keyRotationStrategy: activeSource.keyRotationStrategy,
    proxyUrl: activeSource.proxyUrl,
    timeoutMs: String(activeSource.timeoutMs),
    headersText: JSON.stringify(activeSource.customHeaders ?? {}, null, 2)
  });
  const updateDraft = (patch: Partial<typeof draft.value>) => draft.setValue((value) => ({ ...value, ...patch }));
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [savingSource, setSavingSource] = useState(false);
  const [newKeyValue, setNewKeyValue] = useState("");
  const [newKeyLabel, setNewKeyLabel] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const saving = useRef(false);
  const pendingKey = useRef(false);

  const handleSaveSource = async (andFetchModels = false) => {
    if (!ctx || !canWrite || saving.current) return;
    let parsedHeaders: Record<string, string> = {};
    try {
      const obj = JSON.parse(draft.value.headersText.trim() || "{}") as unknown;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        throw new Error("自定义请求头必须是 JSON 对象");
      }
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        parsedHeaders[k] = String(v);
      }
    } catch (err) {
      ctx.showToast(`高级参数 JSON 有误：${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    saving.current = true;
    setSavingSource(true);
    try {
      const { source } = await ctx.patchAdmin<{ source?: ProviderSource }>(sourcePath, {
        label: draft.value.label.trim() || activeSource.label,
        baseUrl: draft.value.baseUrl.trim(),
        keyRotationStrategy: draft.value.keyRotationStrategy,
        proxyUrl: draft.value.proxyUrl.trim(),
        timeoutMs: Math.max(1000, Number(draft.value.timeoutMs) || 60000),
        customHeaders: parsedHeaders
      }, "live");
      if (source && activeSource.lastFetchedAt && !source.lastFetchedAt) invalidateCatalog(source.id);
      if (await ctx.refreshSnapshot()) draft.accept();
      ctx.showToast("已保存来源「" + (draft.value.label.trim() || activeSource.label) + "」");
      if (andFetchModels) await openAndFetchCatalog(source ?? activeSource);
    } catch (err) {
      ctx.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      saving.current = false;
      setSavingSource(false);
    }
  };

  const handleToggleSourceEnabled = async (src: ProviderSource, enabled: boolean) => {
    if (!ctx || !canWrite) return;
    try {
      await ctx.patchAdmin(`integrations/sources/${encodeURIComponent(src.id)}`, { enabled }, "live");
      await ctx.refreshSnapshot();
      ctx.showToast(`来源「${src.label}」已${enabled ? "启用" : "停用"}`);
    } catch (err) {
      ctx.showToast(`切换失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  async function runKeyAction(failure: string, action: () => Promise<void>, success?: string) {
    if (!ctx || !canWrite || pendingKey.current) return;
    pendingKey.current = true;
    setKeyBusy(true);
    try {
      await action();
      await ctx.refreshSnapshot();
      if (success) ctx.showToast(success);
    } catch (error) {
      ctx.showToast(failure + "：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      pendingKey.current = false;
      setKeyBusy(false);
    }
  }

  async function handleAddApiKey() {
    if (!ctx || !newKeyValue.trim()) return;
    await runKeyAction("添加密钥失败", async () => {
      await ctx.postAdmin(sourcePath + "/keys", { apiKey: newKeyValue.trim(), label: newKeyLabel.trim() }, "live");
      setNewKeyValue("");
      setNewKeyLabel("");
    }, "已将密钥添加到轮询池");
  }

  async function handleToggleApiKey(keyId: string, enabled: boolean) {
    if (!ctx) return;
    await runKeyAction("更新密钥状态失败", async () => {
      await ctx.patchAdmin(sourcePath + "/keys/" + encodeURIComponent(keyId), { enabled }, "live");
    });
  }

  async function handleRemoveApiKey(keyId: string) {
    if (!ctx) return;
    await runKeyAction("移除密钥失败", async () => {
      await ctx.deleteAdmin(sourcePath + "/keys/" + encodeURIComponent(keyId), "live");
    }, "已从轮询池移除该密钥");
  }

  return (
    <WorkspaceSection data-source-workbench={activeSource.id}>
      <WorkspaceRow>
        <div>
          <div className="kernelbrand-entity-card__title-row">
            <h2>{activeSource.label}</h2>
            <WorkspaceTag>{activeSource.adapterType}</WorkspaceTag>
            {activeSource.supportedCapabilities.map((cap) => (
              <WorkspaceStatus key={cap} data-tone="info">{CAPABILITY_LABELS[cap]}</WorkspaceStatus>
            ))}
          </div>
          <small>{activeSource.vendor} · 来源 ID: <code>{activeSource.id}</code></small>
        </div>
        <div className="kernelbrand-workspace-actions">
          <JellySwitch
            label="启用来源"
            checked={activeSource.enabled}
            disabled={!canWrite}
            onChange={(enabled) => void handleToggleSourceEnabled(activeSource, enabled)}
          />
          <RippleButton
            size="sm"
            variant="ghost"
            ariaLabel={`删除来源 ${activeSource.label}`}
            data-delete-source={activeSource.id}
            disabled={!canWrite}
            onClick={() => onDelete(activeSource)}
          >
            {renderConsoleIcon("trash", 14)}
          </RippleButton>
        </div>
      </WorkspaceRow>

      <WorkspaceGrid columns={2}>
        <WorkspaceField>
          <label>来源显示名称</label>
          <CompactInput
            ariaLabel="来源显示名称"
            value={draft.value.label}
            disabled={!canWrite}
            onInput={(label) => updateDraft({ label })}
          />
        </WorkspaceField>
        <WorkspaceField>
          <label>API Base URL</label>
          <CompactInput
            type="url"
            ariaLabel="来源 API Base URL"
            value={draft.value.baseUrl}
            disabled={!canWrite}
            onInput={(baseUrl) => updateDraft({ baseUrl })}
          />
        </WorkspaceField>
      </WorkspaceGrid>

      {/* Multi-Key Rotation Pool */}
      <div className="kernelbrand-key-pool" data-key-pool={activeSource.id}>
        <WorkspaceRow>
          <strong>API Key 轮询池（支持多 Key 负载均衡与 <code>$ENV_VAR</code> 环境变量）</strong>
          <div style={{ minWidth: 185 }}>
            <CompactSelect
              ariaLabel="Key 轮询策略"
              value={draft.value.keyRotationStrategy}
              disabled={!canWrite}
              onChange={(v) => updateDraft({ keyRotationStrategy: v as KeyRotationStrategy })}
              options={[
                { value: "round_robin", label: "轮询均衡 (Round-Robin)" },
                { value: "failover", label: "主备故障转移 (Failover)" }
              ]}
            />
          </div>
        </WorkspaceRow>

        {activeSource.apiKeys.map((entry) => (
          <div key={entry.id} className="kernelbrand-key-row" data-key-entry={entry.id}>
            <div className="kernelbrand-entity-card__title-row">
              {renderConsoleIcon("key", 13)}
              <code>{entry.maskedPreview}</code>
              {entry.label ? <small>{entry.label}</small> : null}
              {entry.kind === "env_var" ? (
                <WorkspaceStatus data-tone={entry.envPresent ? "live" : "warn"}>
                  {entry.envPresent ? "环境变量已注入" : "环境变量未设置"}
                </WorkspaceStatus>
              ) : (
                <WorkspaceTag>Host Vault</WorkspaceTag>
              )}
            </div>
            <div className="kernelbrand-workspace-actions">
              <JellySwitch
                ariaLabel={`启用密钥 ${entry.label || entry.id}`}
                checked={entry.enabled}
                disabled={!canWrite || keyBusy}
                onChange={(enabled) => void handleToggleApiKey(entry.id, enabled)}
              />
              <RippleButton
                size="sm"
                variant="ghost"
                ariaLabel={`删除密钥 ${entry.id}`}
                disabled={!canWrite || keyBusy}
                onClick={() => void handleRemoveApiKey(entry.id)}
              >
                {renderConsoleIcon("trash", 13)}
              </RippleButton>
            </div>
          </div>
        ))}

        {activeSource.apiKeys.length === 0 ? (
          <small>
            {activeSource.adapterType === "ollama" || activeSource.adapterType === "builtin_local"
              ? "本地服务默认无需 API Key，如需鉴权可在下方添加。"
              : "尚未添加密钥：可直接粘贴 sk-... 存入宿主机 Vault，或输入 $DEEPSEEK_API_KEY 引用环境变量。"}
          </small>
        ) : null}

        <div className="kernelbrand-key-add-row">
          <CompactInput
            ariaLabel="新增 API Key 或环境变量"
            value={newKeyValue}
            disabled={!canWrite || keyBusy}
            placeholder="输入 sk-... 或 $ENV_VAR_NAME"
            onInput={setNewKeyValue}
          />
          <CompactInput
            ariaLabel="密钥备注"
            value={newKeyLabel}
            disabled={!canWrite || keyBusy}
            placeholder="备注（可选，如 备用 Key）"
            onInput={setNewKeyLabel}
          />
          <RippleButton
            size="sm"
            variant="secondary"
            data-add-source-key="true"
            loading={keyBusy}
            disabled={!canWrite || !newKeyValue.trim()}
            onClick={() => void handleAddApiKey()}
          >
            {renderConsoleIcon("plus", 13)}
            <span>添加密钥</span>
          </RippleButton>
        </div>
      </div>

      {/* Collapsible Advanced Connection Settings */}
      <div>
        <RippleButton
          size="sm"
          variant="ghost"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          {renderConsoleIcon("sliders", 13)}
          <span>{showAdvanced ? "收起高级连接参数" : "展开高级连接参数（代理 / 超时 / 自定义请求头）"}</span>
        </RippleButton>
        {showAdvanced ? (
          <div className="kernelbrand-workspace-stack" style={{ marginTop: 8 }}>
            <WorkspaceGrid columns={2}>
              <WorkspaceField>
                <label>独立代理地址 (Proxy URL，留空继承系统设置)</label>
                <CompactInput
                  ariaLabel="来源代理地址"
                  value={draft.value.proxyUrl}
                  disabled={!canWrite}
                  placeholder="http://127.0.0.1:7890"
                  onInput={(proxyUrl) => updateDraft({ proxyUrl })}
                />
              </WorkspaceField>
              <WorkspaceField>
                <label>请求超时 (ms)</label>
                <CompactInput
                  type="number"
                  ariaLabel="请求超时毫秒"
                  value={draft.value.timeoutMs}
                  disabled={!canWrite}
                  onInput={(timeoutMs) => updateDraft({ timeoutMs })}
                />
              </WorkspaceField>
            </WorkspaceGrid>
            <WorkspaceField>
              <label>自定义 HTTP 请求头 (JSON)</label>
              <CompactInput
                multiline
                rows={3}
                ariaLabel="自定义请求头 JSON"
                value={draft.value.headersText}
                disabled={!canWrite}
                onInput={(headersText) => updateDraft({ headersText })}
              />
            </WorkspaceField>
          </div>
        ) : null}
      </div>

      <WorkspaceRow>
        <small>
          {usageCount > 0
            ? `当前被 ${usageCount} 处配置引用`
            : "当前来源尚未被配置文件引用"}
        </small>
        <div className="kernelbrand-workspace-actions">
          <RippleButton
            size="sm"
            variant="secondary"
            data-save-source="true"
            loading={savingSource}
            disabled={!canWrite}
            onClick={() => void handleSaveSource(false)}
          >
            {renderConsoleIcon("save", 13)}
            <span>保存来源配置</span>
          </RippleButton>
          <RippleButton
            size="sm"
            variant="primary"
            data-fetch-source-models="true"
            loading={fetchingModels}
            disabled={!canWrite}
            onClick={() => void handleSaveSource(true)}
          >
            {renderConsoleIcon("refresh", 13)}
            <span>保存并拉取模型目录</span>
          </RippleButton>
        </div>
      </WorkspaceRow>
    </WorkspaceSection>
  );
}
