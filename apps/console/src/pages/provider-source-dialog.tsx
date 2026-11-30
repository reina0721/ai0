import { PROVIDER_VENDOR_TEMPLATES } from "@kernelbrand/model-providers/metadata";
import type { ProviderCapabilityKind, ProviderSource, ProviderVendorTemplate } from "@kernelbrand/protocol";
import ButtonBase from "@mui/material/ButtonBase";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import { useRef, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import { CAPABILITY_TABS } from "./provider-workbench-labels.js";
import { WorkspaceField, WorkspaceGrid } from "./workspace-layout.js";

interface SourceDraft {
  template: ProviderVendorTemplate;
  label?: string;
  capability?: ProviderCapabilityKind;
  baseUrl?: string;
  apiKey?: string;
}

export function ProviderSourceDialog({ open, onClose, onCreated }: {
  open: boolean;
  onClose: () => void;
  onCreated: (source: ProviderSource) => void;
}) {
  const ctx = useConsole();
  const canWrite = ctx?.mode === "live" && Boolean(ctx.ownerToken);
  const [editedDraft, setDraft] = useState<SourceDraft>();
  const [creatingSource, setCreatingSource] = useState(false);
  const pending = useRef(false);
  const templates = ctx?.snapshot?.providerTemplates ?? PROVIDER_VENDOR_TEMPLATES;
  const defaultTemplate = templates.find((template) => template.id === "tpl_openai") ?? templates[0];
  const draft = editedDraft ?? (defaultTemplate ? { template: defaultTemplate } : undefined);
  const updateDraft = (patch: Partial<Omit<SourceDraft, "template">>) => {
    if (draft) setDraft({ ...draft, ...patch });
  };

  async function handleCreateSource() {
    if (!ctx || !canWrite || !draft || pending.current) return;
    const { template } = draft;
    const label = (draft.label ?? template.label).trim();
    if (!label) {
      ctx.showToast("请填写服务来源名称");
      return;
    }
    pending.current = true;
    setCreatingSource(true);
    try {
      const { source } = await ctx.postAdmin<{ source?: ProviderSource }>("integrations/sources", {
        label,
        vendor: template.vendor,
        adapterType: template.adapterType,
        supportedCapabilities: [...new Set([draft.capability ?? template.capabilityKind, ...template.supportedCapabilities])],
        baseUrl: (draft.baseUrl ?? template.defaultBaseUrl).trim(),
        initialApiKey: draft.apiKey?.trim() ?? "",
        enabled: true
      }, "live");
      setDraft({ ...draft, apiKey: "" });
      onClose();
      await ctx.refreshSnapshot();
      if (source) onCreated(source);
    } catch (error) {
      ctx.showToast("新增失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      pending.current = false;
      setCreatingSource(false);
    }
  }

  return (
    <Dialog open={open} onClose={() => !creatingSource && onClose()} fullWidth maxWidth="md">
      <DialogTitle>新增服务提供商来源</DialogTitle>
      <DialogContent>
        <div className="kernelbrand-workspace-stack" style={{ paddingTop: 6 }}>
          <div>
            <small>选择厂商模板（也可自由修改 Base URL 接入任意兼容代理）：</small>
            <div className="kernelbrand-vendor-grid" style={{ marginTop: 8 }}>
              {templates.map((tpl) => (
                <ButtonBase
                  key={tpl.id}
                  type="button"
                  className="kernelbrand-vendor-tile"
                  data-vendor-template={tpl.id}
                  aria-pressed={draft?.template.id === tpl.id}
                  onClick={() => setDraft((previous) => ({ template: tpl, apiKey: previous?.apiKey }))}
                >
                  <strong>{tpl.label}</strong>
                  <small>{tpl.description}</small>
                </ButtonBase>
              ))}
            </div>
          </div>

          <WorkspaceGrid columns={2}>
            <WorkspaceField>
              <label>自定义来源名称</label>
              <CompactInput ariaLabel="自定义来源名称" value={draft?.label ?? draft?.template.label ?? ""} onInput={(label) => updateDraft({ label })} />
            </WorkspaceField>
            <WorkspaceField>
              <span>主要能力类型</span>
              <CompactSelect
                ariaLabel="主要能力类型"
                value={draft?.capability ?? draft?.template.capabilityKind ?? ""}
                onChange={(v) => updateDraft({ capability: v as ProviderCapabilityKind })}
                options={CAPABILITY_TABS.filter((t) => t.id !== "all").map((t) => ({ value: t.id, label: t.label }))}
              />
            </WorkspaceField>
          </WorkspaceGrid>
          <WorkspaceField>
            <label>API Base URL</label>
            <CompactInput type="url" ariaLabel="新增来源 Base URL" value={draft?.baseUrl ?? draft?.template.defaultBaseUrl ?? ""} onInput={(baseUrl) => updateDraft({ baseUrl })} />
          </WorkspaceField>
          <WorkspaceField>
            <label>初始 API Key 或 $环境变量（本地服务可留空）</label>
            <CompactInput
              ariaLabel="初始 API Key"
              value={draft?.apiKey ?? ""}
              placeholder="sk-... 或 $OPENAI_API_KEY"
              onInput={(apiKey) => updateDraft({ apiKey })}
            />
          </WorkspaceField>
          <small>保存后自动拉取可用模型。勾选需要的模型即可添加。</small>
        </div>
      </DialogContent>
      <DialogActions>
        <RippleButton variant="ghost" disabled={creatingSource} onClick={() => onClose()}>取消</RippleButton>
        <RippleButton
          variant="primary"
          ariaLabel="保存并获取模型"
          data-confirm-add-provider="true"
          loading={creatingSource}
          disabled={!draft || !canWrite}
          onClick={() => void handleCreateSource()}
        >
          {renderConsoleIcon("plus", 13)}
          <span>保存并获取模型</span>
        </RippleButton>
      </DialogActions>
    </Dialog>
  );
}
