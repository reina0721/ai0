import {
  WorkspaceCode, WorkspaceDiff, WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspacePage,
  WorkspaceRow, WorkspaceSection, WorkspaceStatus, WorkspaceTable, WorkspaceTableBody,
  WorkspaceTableCell, WorkspaceTableHead, WorkspaceTableRow
} from "./workspace-layout.js";
import { useState, type ReactElement } from "react";
import { serializeCharacterCard, type CharacterCardV3 } from "@kernelbrand/sdk/character-card";

import { useConsole } from "../context/ConsoleContext.js";
import {
  CompactInput,
  RippleButton,
  CompactSelect,
  JellySwitch
} from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import { resolveConsoleRoute, type ConsoleRoute } from "../router/routes.js";
import {
  useAdminResource, useWorkspaceDraft, useWorkspaceSave,
  WorkspaceConfirm, WorkspaceHeader, WorkspaceReadState, WorkspaceSaveButton
} from "./workspace.js";
import { characterCardDraft, characterSourcePayload, CharacterSourcePicker, type CharacterCardSource } from "./character-card-editor.js";

type RollbackMode = "meta_reconciled" | "dream_bridge" | "silent_hard";

function downloadJson(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface Domain8SystemPageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

export function Domain8SystemPage(props: Domain8SystemPageProps): ReactElement {
  const ctx = useConsole();
  const route = resolveConsoleRoute(props.pathname);
  const snap = props.snapshot ?? ctx?.snapshot;
  const sys = snap?.infrastructure?.systemSettings;
  const instances = snap?.availableInstances ?? [];

  const canWrite = Boolean(ctx?.ownerToken && ctx.mode === "live");
  const canEditPreferences = Boolean(ctx?.canEditPreferences);
  const settings = useWorkspaceDraft({
    auth2faEnabled: sys?.auth2faEnabled ?? false, codeSandboxEnabled: sys?.codeSandboxEnabled ?? true, proxyUrl: sys?.proxyUrl ?? ""
  });
  const compliance = useWorkspaceDraft({
    breakReminderMinutes: sys?.breakReminderMinutes ?? 180, safetyContactInfo: sys?.safetyContactInfo ?? ""
  });
  const settingsForm = useWorkspaceSave(route?.id === "system.security" ? route.id : undefined,
    settings.dirty, settings.discard, async () => { await ctx?.patchAdmin("system/settings", settings.value as unknown as Record<string, unknown>, "live"); },
    "系统安全与代理设置已保存", settings.accept);
  const complianceForm = useWorkspaceSave(route?.id === "system.compliance" ? route.id : undefined,
    compliance.dirty, compliance.discard, async () => {
      if (compliance.value.breakReminderMinutes < 30 || compliance.value.breakReminderMinutes > 180) {
        throw new Error("提醒间隔应为 30 至 180 分钟。");
      }
      await ctx?.patchAdmin("system/settings", compliance.value as unknown as Record<string, unknown>, "live");
    }, "权限矩阵与合规护栏配置已保存", compliance.accept);
  const [snapshotId, setSnapshotId] = useState("");
  const [rollbackMode, setRollbackMode] = useState<RollbackMode>("meta_reconciled");
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [operating, setOperating] = useState(false);
  const snapshots = useAdminResource<{ snapshot_ids: string[] }>(
    canWrite && route?.id === "system.settings" ? "system/snapshots/rollback" : undefined
  );

  // Export & multi-instance state
  const [incBricks, setIncBricks] = useState(true);
  const [incLore, setIncLore] = useState(true);
  const [incSkills, setIncSkills] = useState(true);
  const [publishReport, setPublishReport] = useState<{
    filename: string;
    sha256: string;
    excludedKeys: string[];
  } | null>(null);
  const [newInstanceSlug, setNewInstanceSlug] = useState("");
  const [character, setCharacter] = useState<CharacterCardSource>(() => ({ kind: "blank", draft: characterCardDraft() }));

  if (route?.id === "system.compliance") {
    return (
      <MainRoundedCardOutlet domainId="system" activePath={props.pathname} onNavigate={props.onNavigate}>
        <WorkspacePage>
          <WorkspaceHeader title="权限矩阵与合规护栏">

            <WorkspaceSaveButton form={complianceForm} />
          </WorkspaceHeader>
          <WorkspaceGrid columns={2}>
            <WorkspaceSection>
              <h2>三维工具与动作授权矩阵</h2>
              <><WorkspaceTable>
                <WorkspaceTableHead>
                  <WorkspaceTableRow><WorkspaceTableCell component="th" scope="col">操作风险等级</WorkspaceTableCell><WorkspaceTableCell component="th" scope="col">主账户 1v1</WorkspaceTableCell><WorkspaceTableCell component="th" scope="col">认证群组</WorkspaceTableCell><WorkspaceTableCell component="th" scope="col">公开场合</WorkspaceTableCell></WorkspaceTableRow>
                </WorkspaceTableHead>
                <WorkspaceTableBody>
                  <WorkspaceTableRow><WorkspaceTableCell>只读检索 (RAG / 查询)</WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="good">自动放行</WorkspaceStatus></WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="good">仅公开集</WorkspaceStatus></WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="good">仅公开集</WorkspaceStatus></WorkspaceTableCell></WorkspaceTableRow>
                  <WorkspaceTableRow><WorkspaceTableCell>文件写入 / 日历 / 外部请求</WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="warn">人工审批</WorkspaceStatus></WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="danger">硬拒绝</WorkspaceStatus></WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="danger">硬拒绝</WorkspaceStatus></WorkspaceTableCell></WorkspaceTableRow>
                  <WorkspaceTableRow><WorkspaceTableCell>隐私擦除 / 修改核心 DNA</WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="accent">仅主账户</WorkspaceStatus></WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="danger">硬拒绝</WorkspaceStatus></WorkspaceTableCell><WorkspaceTableCell><WorkspaceStatus data-tone="danger">硬拒绝</WorkspaceStatus></WorkspaceTableCell></WorkspaceTableRow>
                </WorkspaceTableBody>
              </WorkspaceTable></>
            </WorkspaceSection>
            <WorkspaceSection>
              <h2>策略拦截与健康使用设置</h2>
              <WorkspaceField>
                <label>连续交互休息提醒间隔 (分钟，30–180)</label>
                <CompactInput id="sys-break-minutes" type="number" min={30} max={180} value={compliance.value.breakReminderMinutes} unit="min"
                  disabled={!canWrite} onInput={(value) => compliance.setValue((prior) => ({ ...prior, breakReminderMinutes: Number(value) }))} />
              </WorkspaceField>
              <WorkspaceField>
                <label>安全联络与应急说明配置</label>
                <CompactInput id="sys-hotline" type="text" value={compliance.value.safetyContactInfo}
                  disabled={!canWrite} onInput={(safetyContactInfo) => compliance.setValue((prior) => ({ ...prior, safetyContactInfo }))} />
              </WorkspaceField>
              <WorkspaceItem className="kernelbrand-workspace-inset">
                <strong>SQLite 存储引擎安全状态</strong>
                <small className="kernelbrand-workspace-mono">
                  journal_mode={snap?.pragmaStatus.journal_mode ?? "—"} · foreign_keys={snap?.pragmaStatus.foreign_keys ?? "—"} · secure_delete={snap?.pragmaStatus.secure_delete ?? "—"}
                </small>
              </WorkspaceItem>
            </WorkspaceSection>
          </WorkspaceGrid>
          <WorkspaceSection>
            <h2>策略拦截统计</h2>
            {snap?.policyAuditMetrics.map((metric) => (
              <WorkspaceRow key={metric.year_month}>
                <time>{metric.year_month}</time><strong>{metric.policy_intervention_count} 次</strong>
              </WorkspaceRow>
            ))}
            {!snap?.policyAuditMetrics.length ? <small>当前实例暂无策略拦截统计。</small> : null}
          </WorkspaceSection>
        </WorkspacePage>
      </MainRoundedCardOutlet>
    );
  }

  if (route?.id === "system.security") {
    return (
      <MainRoundedCardOutlet domainId="system" activePath={props.pathname} onNavigate={props.onNavigate}>
        <WorkspacePage data-system-settings-page="true">
          <WorkspaceHeader title="安全认证与外观">

            <WorkspaceSaveButton form={settingsForm} name="保存设置" />

          </WorkspaceHeader>
          <WorkspaceGrid columns={2}>
            <WorkspaceSection>
              <h2>访问策略存档配置</h2>
              <small>在此记录 2FA、脚本隔离和代理偏好。实际运行能力由 daemon 提供。</small>
              <JellySwitch
                id="sys-auth-2fa"
                checked={settings.value.auth2faEnabled}
                disabled={!canWrite}
                onChange={(auth2faEnabled) => settings.setValue((prior) => ({ ...prior, auth2faEnabled }))}
                label="启用管理员双因素认证 (2FA)"
              />
              <JellySwitch
                id="sys-code-sandbox"
                checked={settings.value.codeSandboxEnabled}
                disabled={!canWrite}
                onChange={(codeSandboxEnabled) => settings.setValue((prior) => ({ ...prior, codeSandboxEnabled }))}
                label="启用 Agent 脚本隔离执行沙盒"
              />
              <WorkspaceField>
                <label>HTTP / SOCKS5 代理地址</label>
                <CompactInput
                  id="sys-proxy-url"
                  type="url"
                  placeholder="http://127.0.0.1:7890"
                  value={settings.value.proxyUrl}
                  disabled={!canWrite}
                  onInput={(proxyUrl) => settings.setValue((prior) => ({ ...prior, proxyUrl }))}
                />
              </WorkspaceField>
            </WorkspaceSection>
            <WorkspaceSection>
              <h2>控制台偏好</h2>
              <div className="kernelbrand-workspace-actions" role="group" aria-label="外观模式">
                <RippleButton
                  variant={ctx?.appearance === "light" ? "primary" : "secondary"}
                  data-set-appearance="light"
                  disabled={!canEditPreferences}
                  onClick={() => void ctx?.setAppearance("light")}
                >
                  {renderConsoleIcon("sun", 14)}
                  <span>浅色模式（默认）</span>
                </RippleButton>
                <RippleButton
                  variant={ctx?.appearance === "dark" ? "primary" : "secondary"}
                  data-set-appearance="dark"
                  disabled={!canEditPreferences}
                  onClick={() => void ctx?.setAppearance("dark")}
                >
                  {renderConsoleIcon("moon", 14)}
                  <span>深色模式</span>
                </RippleButton>
              </div>
              <WorkspaceField>
                <span>主题色</span>
                <CompactSelect ariaLabel="主题色" value={ctx?.accentTheme ?? "astral-blue"} disabled={!canEditPreferences} options={[
                  { value: "sakura-pink", label: "樱花粉" },
                  { value: "astral-blue", label: "星蓝" },
                  { value: "cyber-emerald", label: "翡翠绿" }
                ]} onChange={(theme) => void ctx?.setAccentTheme(theme)} />
              </WorkspaceField>
              <WorkspaceField>
                <span>导航栏布局</span>
                <CompactSelect ariaLabel="导航栏布局" value={ctx?.navRailMode ?? "expanded"} disabled={!canEditPreferences} options={[
                  { value: "mini", label: "折叠" },
                  { value: "expanded", label: "展开" },
                  { value: "dual", label: "加宽" }
                ]} onChange={(mode) => void ctx?.setNavRailMode(mode)} />
              </WorkspaceField>
              <WorkspaceField>
                <span>运行检视类型</span>
                <CompactSelect ariaLabel="运行检视类型" value={ctx?.inspectorView ?? "trace"} disabled={!canEditPreferences} options={[
                  { value: "trace", label: "运行追踪" },
                  { value: "sandbox-diff", label: "沙盒 A/B 对照" }
                ]} onChange={(view) => void ctx?.setInspectorView(view)} />
              </WorkspaceField>
              <small role="status">
                {ctx?.mode === "sandbox" ? "切换至 LIVE 可更改控制台偏好。"
                  : ctx?.preferencesSaving ? "正在保存控制台偏好…" : "偏好更改后自动保存，LIVE 和 SANDBOX 共用。"}
              </small>
            </WorkspaceSection>
          </WorkspaceGrid>
        </WorkspacePage>
      </MainRoundedCardOutlet>
    );
  }

  // Export Packages & Multi-Instance Storage
  const handleExportPack = async (packageType: "blueprint-template" | "kernelbrandpack") => {
    if (!ctx || !canWrite || operating) return;
    setOperating(true);
    try {
      const res = await ctx.postStudio<{
        filename: string;
        sha256: string;
        excluded_keys: string[];
        scrubbed_payload: Record<string, unknown>;
      }>("/api/studio/publish-pack", {
        packageType,
        includePromptBricks: incBricks,
        includeReferenceBooks: incLore,
        includeSkillsAndFlows: incSkills
      });
      setPublishReport({
        filename: res.filename,
        sha256: res.sha256,
        excludedKeys: res.excluded_keys
      });
      downloadJson(res.filename, JSON.stringify(res.scrubbed_payload, null, 2));
      ctx.showToast(`已导出脱敏资产包：${res.filename}`);
    } catch (err) {
      ctx.showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOperating(false);
    }
  };

  const characterPayload = characterSourcePayload(character);
  const handleCreateSoul = async () => {
    if (!ctx || !canWrite || operating) return;
    const slug = newInstanceSlug.trim();
    if (!slug || !characterPayload) return;
    setOperating(true);
    try {
      const res = await ctx.postStudio<{ id: string }>("/api/studio/instances", {
        slug,
        ...characterPayload
      });
      setNewInstanceSlug("");
      if (character.kind !== "library") setCharacter({ kind: "blank", draft: characterCardDraft() });
      await ctx.refreshSnapshot();
      ctx.showToast(`已创建独立存档实例：${res.id}`);
    } catch (err) {
      ctx.showToast(`创建失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOperating(false);
    }
  };

  const exportCurrentCharacter = async (instanceId: string) => {
    if (!ctx || !canWrite || operating) return;
    setOperating(true);
    try {
      const { card } = await ctx.getAdmin<{ card: CharacterCardV3 }>(
        "instances/" + encodeURIComponent(instanceId) + "/export-card?view=current", undefined, "live"
      );
      downloadJson(instanceId.replace(/\.agent$/u, "") + ".ccv3.json", serializeCharacterCard(card, { format: "json" }));
    } catch (error) {
      ctx.showToast(`角色卡导出失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setOperating(false);
    }
  };

  const validSnapshot = snapshots.data?.snapshot_ids.includes(snapshotId) ?? false;
  const handleRollback = async () => {
    if (!ctx || !canWrite || !validSnapshot || operating) return;
    setOperating(true);
    try {
      const result = await ctx.postAdmin<{ rolled_back_to: string }>("system/snapshots/rollback",
        { mode: rollbackMode, snapshot_id: snapshotId.trim() }, "live");
      await ctx.refreshSnapshot();
      snapshots.refresh();
      setConfirmRollback(false);
      ctx.showToast(`已回滚到 ${result.rolled_back_to}`);
    } catch (error) {
      ctx.showToast(`回滚失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setOperating(false);
    }
  };

  return (
    <MainRoundedCardOutlet domainId="system" activePath={props.pathname} onNavigate={props.onNavigate}>
      <WorkspacePage data-creator-publish-page="true">
        <WorkspaceHeader title="灵魂实例与导出">

        </WorkspaceHeader>

        <WorkspaceSection>
          <WorkspaceRow>
            <h2>脱敏资产导出</h2>
            <WorkspaceStatus data-tone="good">
              {renderConsoleIcon("shield", 12)}
              <span>隐私字段物理剥离</span>
            </WorkspaceStatus>
          </WorkspaceRow>

          <WorkspaceGrid columns={2}>
            <div className="kernelbrand-workspace-stack">
              <strong>包含资产模块：</strong>
              <JellySwitch
                id="pub-inc-bricks"
                checked={incBricks}
                onChange={setIncBricks}
                label="上下文提示块"
              />
              <JellySwitch
                id="pub-inc-lore"
                checked={incLore}
                onChange={setIncLore}
                label="角色卡和实例的世界书"
              />
              <JellySwitch
                id="pub-inc-skills"
                checked={incSkills}
                onChange={setIncSkills}
                label="声明式 SKILL.md 技能集与 ECA 自动化规则 (.flow.yaml)"
              />
              <div className="kernelbrand-workspace-actions">
                <RippleButton
                  variant="primary"
                  data-export-pack="blueprint-template"
                  disabled={!canWrite || operating}
                  onClick={() => void handleExportPack("blueprint-template")}
                >
                  {renderConsoleIcon("download", 14)}
                  <span>导出蓝图模板 (.agent-blueprint.json)</span>
                </RippleButton>
                <RippleButton
                  variant="secondary"
                  data-export-pack="kernelbrandpack"
                  disabled={!canWrite || operating}
                  onClick={() => void handleExportPack("kernelbrandpack")}
                >
                  {renderConsoleIcon("export", 14)}
                  <span>导出完整资产包 (.kernelbrandpack.json)</span>
                </RippleButton>
              </div>
            </div>

            <WorkspaceItem id="publish-audit-report" className="kernelbrand-workspace-inset">
              {publishReport ? (
                <>
                  <strong>脱敏资产包已生成：{publishReport.filename}</strong>
                  <small>
                    SHA-256 指纹：<code>{publishReport.sha256.slice(0, 32)}…</code>
                  </small>
                  <WorkspaceDiff side="after">
                    已剥离 {publishReport.excludedKeys.length} 项敏感隐私字段：
                    {publishReport.excludedKeys.join(", ")}
                  </WorkspaceDiff>
                </>
              ) : (
                <>
                  <strong>隐私脱敏审计清单</strong>
                  <small>原始对话事件 (event_log)</small>
                  <small>个人情景与语义记忆</small>
                  <small>模型 API Key、Owner Token 与本地 Vault 凭据</small>
                </>
              )}
            </WorkspaceItem>
          </WorkspaceGrid>
        </WorkspaceSection>

        <WorkspaceGrid columns={2}>
          <WorkspaceSection>
            <WorkspaceRow>
              <h2>多 .agent 存档实例</h2>
              <WorkspaceStatus data-tone="info">{instances.length} 个存档实例</WorkspaceStatus>
            </WorkspaceRow>
            <div className="kernelbrand-workspace-stack">
              {instances.map((item) => (
                <WorkspaceRow key={item.id} className="kernelbrand-workspace-instance" data-active={item.active} data-character-instance={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <div className="kernelbrand-workspace-mono">{item.path}</div>
                  </div>
                  <div className="kernelbrand-workspace-actions">
                    <WorkspaceStatus data-tone={item.active ? "live" : "info"}>{item.active ? "运行中" : "已就绪"}</WorkspaceStatus>
                    <RippleButton variant="secondary" size="sm" disabled={!canWrite || operating}
                      onClick={() => void exportCurrentCharacter(item.id)}>导出当前角色卡</RippleButton>
                  </div>
                </WorkspaceRow>
              ))}
            </div>
            <div className="kernelbrand-character-editor kernelbrand-workspace-divided">
              <WorkspaceField>
                <label htmlFor="new-instance-slug">实例目录名</label>
                <CompactInput
                  id="new-instance-slug"
                  type="text"
                  placeholder="例如：atlas"
                  value={newInstanceSlug}
                  disabled={!canWrite || operating}
                  onInput={setNewInstanceSlug}
                />
              </WorkspaceField>
              <CharacterSourcePicker source={character} onChange={setCharacter} cards={snap?.hostCards} disabled={!canWrite || operating} />
              <div className="kernelbrand-workspace-actions">
                <RippleButton variant="primary" data-create-new-soul="true"
                  disabled={!canWrite || operating || !newInstanceSlug.trim() || !characterPayload} onClick={() => void handleCreateSoul()}>
                  {renderConsoleIcon("plus", 14)}新建实例
                </RippleButton>
              </div>
            </div>
          </WorkspaceSection>

          <WorkspaceSection>
            <h2>Git 快照回滚与墓碑重放</h2>
            <p className="kernelbrand-workspace-muted">
              回滚至任意历史快照时，存储引擎会强制重放 <code>redaction_ledger.json</code> 防复活账本，确保已物理擦除的隐私记录不会随旧快照恢复。
            </p>
            <WorkspaceGrid columns={2}>
              <WorkspaceField><span id="rollback-snapshot-label">历史快照 ID</span><CompactSelect value={snapshotId} labelId="rollback-snapshot-label"
                disabled={!canWrite || !snapshots.data?.snapshot_ids.length}
                onChange={setSnapshotId} options={[
                  { value: "", label: "选择快照" },
                  ...(snapshots.data?.snapshot_ids ?? []).map((id) => ({ value: id, label: id }))
                ]} /></WorkspaceField>
              <WorkspaceField><span id="rollback-mode-label">回滚模式</span><CompactSelect value={rollbackMode} labelId="rollback-mode-label"
                disabled={!canWrite} onChange={setRollbackMode} options={[
                  { value: "meta_reconciled", label: "透明共识回滚" },
                  { value: "dream_bridge", label: "梦境过渡回滚" },
                  { value: "silent_hard", label: "静默硬回滚" }
                ]} /></WorkspaceField>
            </WorkspaceGrid>
            {!snapshots.data?.snapshot_ids.length ? <WorkspaceReadState {...snapshots}
              empty={canWrite ? "当前没有可选快照。" : "回滚在正式实例中开放。"} onRetry={snapshots.refresh} /> : null}
            <RippleButton variant="danger" disabled={!canWrite || !validSnapshot || operating}
              onClick={() => setConfirmRollback(true)}>回滚到指定快照</RippleButton>
            {confirmRollback ? <WorkspaceConfirm title="回滚正式存档"
              description={<p>将 LIVE 回滚到 <code>{snapshotId.trim()}</code>。服务端会先保存当前存档快照。</p>}
              busy={operating} onCancel={() => setConfirmRollback(false)} onConfirm={() => void handleRollback()} /> : null}
            <WorkspaceItem className="kernelbrand-workspace-inset">
              <strong>容器化自托管部署</strong>
              <WorkspaceCode>docker compose up -d{"\n"}# Healthcheck: GET http://127.0.0.1:4173/healthz</WorkspaceCode>
            </WorkspaceItem>
          </WorkspaceSection>
        </WorkspaceGrid>
      </WorkspacePage>
    </MainRoundedCardOutlet>
  );
}
