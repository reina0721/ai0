import type { AgentConfigProfile, RoleArchetype } from "@ai0/protocol";
import LinearProgress from "@mui/material/LinearProgress";
import { useState, type ReactElement } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, JellySwitch, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import { ModelBindingPicker, groupModelsBySource } from "./model-binding-picker.js";
import { WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspacePage, WorkspaceRow, WorkspaceSection, WorkspaceStatus } from "./workspace-layout.js";
import { useAdminResource, useWorkspaceDraft, useWorkspaceSave, WorkspaceHeader, WorkspaceReadState, WorkspaceSaveButton } from "./workspace.js";

interface RuntimeRoute {
  region: string;
  route: { selected_model_id: string; fallback_model_id: string; throttled_downgraded: boolean };
}

const ROLE_OPTIONS: ReadonlyArray<{ value: RoleArchetype; label: string }> = [
  { value: "assistant", label: "通用助手" },
  { value: "collaborator", label: "工程协作" },
  { value: "best_friend", label: "日常挚友" },
  { value: "romantic_partner", label: "亲密伴侣" },
  { value: "digital_employee", label: "专业助理" },
  { value: "study_classmate", label: "学习同伴" },
  { value: "vtuber_partner", label: "互动搭档" }
];

export function ProfilesEditor(props: { snapshot?: ConsoleLiveSnapshot }): ReactElement {
  const ctx = useConsole();
  const instanceProfiles = props.snapshot?.instanceProfiles;
  const chatSources = groupModelsBySource(props.snapshot?.infrastructure, "chat");
  const guardSources = groupModelsBySource(props.snapshot?.infrastructure, "guard_lora", "chat");
  const knowledgePacks = props.snapshot?.knowledgePacks ?? [];
  const runtimeRoutes = useAdminResource<{ regions: RuntimeRoute[] }>("models/routing");

  const draft = useWorkspaceDraft({
    defaultProfileId: instanceProfiles?.defaultProfileId ?? "",
    profiles: instanceProfiles?.profiles ?? []
  });
  const [selectedId, setSelectedId] = useState("");
  const activeProfile =
    draft.value.profiles.find((p) => p.id === selectedId) ??
    draft.value.profiles.find((p) => p.id === draft.value.defaultProfileId) ??
    draft.value.profiles[0];

  const form = useWorkspaceSave(
    "config.profiles",
    draft.dirty,
    draft.discard,
    async () => {
      await ctx?.putAdmin("config/profiles", {
        defaultProfileId: draft.value.defaultProfileId,
        profiles: draft.value.profiles
      }, "live");
      runtimeRoutes.refresh();
    },
    "配置文件已保存并同步至运行时路由",
    draft.accept
  );

  const updateActive = (patch: Partial<AgentConfigProfile>) => {
    if (!activeProfile) return;
    draft.setValue((prev) => ({
      ...prev,
      profiles: prev.profiles.map((item) => (item.id === activeProfile.id ? { ...item, ...patch } : item))
    }));
  };

  const handleCreateProfile = () => {
    const id = `profile_${Date.now().toString(36)}`;
    const next: AgentConfigProfile = {
      id,
      name: `自定义配置 ${draft.value.profiles.length + 1}`,
      description: "按场景组装的模型、门控与能力策略",
      roleArchetype: "assistant",
      computeRegionOverrides: {},
      computeBudgetPolicy: {
        dailyTokenBudget: 300000,
        usedTokensToday: 0,
        throttleThresholdPct: 25,
        emergencyReservePct: 5,
        autoDowngradeEnabled: true
      },
      conversationGate: {
        debounceMs: 1200,
        focusHysteresisMs: 4000,
        habituationDecayRate: 0.18,
        retractDraftAwareness: true,
        neverBroadcastAll: true,
        triggerAt: true,
        triggerNickname: true,
        triggerKeywords: [],
        proactiveReplyRatePct: 15,
        rateLimitPerMin: 12
      },
      socialMaskEnabled: false,
      socialMaskDampingPct: 70,
      maxContextTokens: 2200,
      knowledgeCollectionIds: [],
      voiceReplyEnabled: false,
      allowedExtensionIds: ["*"],
      allowExternalTools: true
    };
    draft.setValue((prev) => ({ ...prev, profiles: [...prev.profiles, next] }));
    setSelectedId(id);
  };

  const handleDeleteActive = () => {
    if (!activeProfile || draft.value.profiles.length <= 1) return;
    const remaining = draft.value.profiles.filter((p) => p.id !== activeProfile.id);
    const nextDefault = draft.value.defaultProfileId === activeProfile.id
      ? remaining[0]!.id
      : draft.value.defaultProfileId;
    draft.setValue({ defaultProfileId: nextDefault, profiles: remaining });
    setSelectedId(remaining[0]!.id);
  };

  const meta = activeProfile?.computeBudgetPolicy;
  const remainPct = meta
    ? Math.max(0, 100 - Math.round((meta.usedTokensToday / Math.max(1, meta.dailyTokenBudget)) * 100))
    : undefined;

  return (
    <WorkspacePage data-profiles-page="true">
      <WorkspaceHeader title="配置文件 (Profiles)">
        <RippleButton size="sm" variant="secondary" onClick={() => ctx?.navigateConsole("/integrations/providers")}>
          {renderConsoleIcon("models", 13)}
          <span>管理服务提供商池</span>
        </RippleButton>
        <RippleButton size="sm" variant="secondary" disabled={!form.canWrite} data-create-profile="true" onClick={handleCreateProfile}>
          {renderConsoleIcon("plus", 13)}
          <span>新建配置文件</span>
        </RippleButton>
        <WorkspaceSaveButton form={form} />
      </WorkspaceHeader>

      <WorkspaceSection>
        <WorkspaceRow>
          <div className="ai0-workspace-actions" role="tablist" aria-label="配置文件切换">
            {draft.value.profiles.map((prof) => {
              const isSelected = prof.id === activeProfile?.id;
              const isDefault = prof.id === draft.value.defaultProfileId;
              return (
                <RippleButton
                  key={prof.id}
                  size="sm"
                  variant={isSelected ? "primary" : "secondary"}
                  data-select-profile={prof.id}
                  onClick={() => setSelectedId(prof.id)}
                >
                  <span>{prof.name}{isDefault ? " · 默认" : ""}</span>
                </RippleButton>
              );
            })}
          </div>
          {activeProfile ? (
            <div className="ai0-workspace-actions">
              {activeProfile.id !== draft.value.defaultProfileId ? (
                <RippleButton
                  size="sm"
                  variant="ghost"
                  disabled={!form.canWrite}
                  onClick={() => draft.setValue((prev) => ({ ...prev, defaultProfileId: activeProfile.id }))}
                >
                  设为默认兜底
                </RippleButton>
              ) : (
                <WorkspaceStatus data-tone="accent">全局默认配置</WorkspaceStatus>
              )}
              {draft.value.profiles.length > 1 ? (
                <RippleButton size="sm" variant="ghost" disabled={!form.canWrite} onClick={handleDeleteActive}>
                  {renderConsoleIcon("trash", 13)}
                </RippleButton>
              ) : null}
            </div>
          ) : null}
        </WorkspaceRow>
      </WorkspaceSection>

      {activeProfile ? (
        <>
          <WorkspaceSection>
            <h2>1. 基础信息与主力模型选择</h2>
            <WorkspaceGrid columns={2}>
              <WorkspaceField>
                <label>配置文件名称</label>
                <CompactInput
                  value={activeProfile.name}
                  disabled={!form.canWrite}
                  onInput={(name) => updateActive({ name })}
                />
              </WorkspaceField>
              <WorkspaceField>
                <span>关系契约定位</span>
                <CompactSelect
                  ariaLabel="关系契约定位"
                  value={activeProfile.roleArchetype}
                  disabled={!form.canWrite}
                  options={ROLE_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
                  onChange={(roleArchetype) => updateActive({ roleArchetype: roleArchetype as RoleArchetype })}
                />
              </WorkspaceField>
            </WorkspaceGrid>
            <WorkspaceField>
              <label>适用场景说明</label>
              <CompactInput
                value={activeProfile.description}
                disabled={!form.canWrite}
                onInput={(description) => updateActive({ description })}
              />
            </WorkspaceField>

            <ModelBindingPicker
              label="主力对话"
              sources={chatSources}
              value={activeProfile.primaryChat}
              disabled={!form.canWrite}
              emptyLabel="继承宿主默认模型"
              emptyModelLabel="继承宿主默认模型"
              onChange={(primaryChat) => updateActive({ primaryChat })}
            />

            <details className="ai0-workspace-inset">
              <summary style={{ cursor: "pointer", fontWeight: 620, fontSize: 12.5 }}>
                高级：分工作区异构路由（W2 规划 / W3 整理 / W4 多模态 / L0 策略守卫）与算力 QoS 预算（可选）
              </summary>
              <div className="ai0-workspace-stack" style={{ marginTop: 10 }}>
                <small>未单独指定的区域将自动继承上方「主力对话」模型。</small>
                <ModelBindingPicker
                  label="低余量降级备用"
                  sources={chatSources}
                  value={activeProfile.computeRegionOverrides.fallbackChat}
                  emptyLabel="继承主力对话模型"
                  emptyModelLabel="继承主力对话模型"
                  disabled={!form.canWrite}
                  onChange={(fallbackChat) =>
                    updateActive({ computeRegionOverrides: { ...activeProfile.computeRegionOverrides, fallbackChat } })
                  }
                />
                <ModelBindingPicker
                  label="W2 多步任务规划"
                  sources={chatSources}
                  value={activeProfile.computeRegionOverrides.W2_agency_planner}
                  emptyLabel="继承主力对话模型"
                  emptyModelLabel="继承主力对话模型"
                  disabled={!form.canWrite}
                  onChange={(W2_agency_planner) =>
                    updateActive({ computeRegionOverrides: { ...activeProfile.computeRegionOverrides, W2_agency_planner } })
                  }
                />
                <ModelBindingPicker
                  label="W3 后台记忆整理"
                  sources={chatSources}
                  value={activeProfile.computeRegionOverrides.W3_background_consolidation}
                  emptyLabel="继承主力对话模型"
                  emptyModelLabel="继承主力对话模型"
                  disabled={!form.canWrite}
                  onChange={(W3_background_consolidation) =>
                    updateActive({ computeRegionOverrides: { ...activeProfile.computeRegionOverrides, W3_background_consolidation } })
                  }
                />
                <ModelBindingPicker
                  label="W4 多模态理解"
                  sources={chatSources}
                  value={activeProfile.computeRegionOverrides.W4_multimodal}
                  emptyLabel="继承主力对话模型"
                  emptyModelLabel="继承主力对话模型"
                  disabled={!form.canWrite}
                  onChange={(W4_multimodal) =>
                    updateActive({ computeRegionOverrides: { ...activeProfile.computeRegionOverrides, W4_multimodal } })
                  }
                />
                <ModelBindingPicker
                  label="L0 策略守卫"
                  sources={guardSources}
                  value={activeProfile.computeRegionOverrides.L0_policy_guard}
                  emptyLabel="继承主力对话模型"
                  emptyModelLabel="继承主力对话模型"
                  disabled={!form.canWrite}
                  onChange={(L0_policy_guard) =>
                    updateActive({ computeRegionOverrides: { ...activeProfile.computeRegionOverrides, L0_policy_guard } })
                  }
                />

                <WorkspaceItem>
                  <WorkspaceRow>
                    <strong>每日 Token 算力 QoS 预算</strong>
                    <strong>{remainPct === undefined ? "—" : `余量 ${remainPct}%`}</strong>
                  </WorkspaceRow>
                  {remainPct !== undefined ? (
                    <LinearProgress className="ai0-workspace-meter" variant="determinate" value={remainPct} />
                  ) : null}
                  <WorkspaceGrid columns={3}>
                    <WorkspaceField>
                      <label>每日 Token 上限</label>
                      <CompactInput
                        type="number"
                        step={10000}
                        value={activeProfile.computeBudgetPolicy.dailyTokenBudget}
                        disabled={!form.canWrite}
                        onInput={(v) =>
                          updateActive({
                            computeBudgetPolicy: { ...activeProfile.computeBudgetPolicy, dailyTokenBudget: Math.max(10000, Number(v) || 300000) }
                          })
                        }
                      />
                    </WorkspaceField>
                    <WorkspaceField>
                      <label>QoS 降级阈值 (%)</label>
                      <CompactInput
                        type="number"
                        min={5}
                        max={50}
                        unit="%"
                        value={activeProfile.computeBudgetPolicy.throttleThresholdPct}
                        disabled={!form.canWrite}
                        onInput={(v) =>
                          updateActive({
                            computeBudgetPolicy: { ...activeProfile.computeBudgetPolicy, throttleThresholdPct: Math.max(5, Math.min(50, Number(v) || 25)) }
                          })
                        }
                      />
                    </WorkspaceField>
                    <div style={{ alignSelf: "end" }}>
                      <JellySwitch
                        label="低余量自动降级"
                        checked={activeProfile.computeBudgetPolicy.autoDowngradeEnabled}
                        disabled={!form.canWrite}
                        onChange={(autoDowngradeEnabled) =>
                          updateActive({ computeBudgetPolicy: { ...activeProfile.computeBudgetPolicy, autoDowngradeEnabled } })
                        }
                      />
                    </div>
                  </WorkspaceGrid>
                </WorkspaceItem>

                <WorkspaceItem>
                  <WorkspaceRow>
                    <strong>内核当前生效路由</strong>
                    <RippleButton size="sm" variant="ghost" onClick={runtimeRoutes.refresh}>刷新</RippleButton>
                  </WorkspaceRow>
                  {runtimeRoutes.data?.regions.length ? runtimeRoutes.data.regions.map(({ region, route }) => (
                    <WorkspaceRow key={region}>
                      <code>{region}</code>
                      <small>{route.selected_model_id}{route.throttled_downgraded ? " · 已降级" : ""}</small>
                    </WorkspaceRow>
                  )) : <WorkspaceReadState {...runtimeRoutes} empty="等待连接运行时路由状态。" onRetry={runtimeRoutes.refresh} />}
                </WorkspaceItem>
              </div>
            </details>
          </WorkspaceSection>

          <WorkspaceGrid columns={2}>
            <WorkspaceSection>
              <h2>2. 对话节奏、防抖与注意力门控</h2>
              <small>统一控制跨平台话轮合并、焦点仲裁与防刷频率，不再散落在具体接入通道中。</small>
              <WorkspaceGrid columns={2}>
                <WorkspaceField>
                  <label>话轮合并防抖</label>
                  <CompactInput
                    type="number"
                    min={0}
                    unit="ms"
                    value={activeProfile.conversationGate.debounceMs}
                    disabled={!form.canWrite}
                    onInput={(v) =>
                      updateActive({
                        conversationGate: { ...activeProfile.conversationGate, debounceMs: Math.max(0, Number(v) || 0) }
                      })
                    }
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <label>多端焦点保持窗口</label>
                  <CompactInput
                    type="number"
                    min={0}
                    unit="ms"
                    value={activeProfile.conversationGate.focusHysteresisMs}
                    disabled={!form.canWrite}
                    onInput={(v) =>
                      updateActive({
                        conversationGate: { ...activeProfile.conversationGate, focusHysteresisMs: Math.max(0, Number(v) || 0) }
                      })
                    }
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <label>每分钟回复速率上限</label>
                  <CompactInput
                    type="number"
                    min={1}
                    max={120}
                    unit="/min"
                    value={activeProfile.conversationGate.rateLimitPerMin}
                    disabled={!form.canWrite}
                    onInput={(v) =>
                      updateActive({
                        conversationGate: { ...activeProfile.conversationGate, rateLimitPerMin: Math.max(1, Number(v) || 12) }
                      })
                    }
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <label>感官习惯化衰减率</label>
                  <CompactInput
                    type="number"
                    min={0.01}
                    max={1}
                    step={0.02}
                    value={activeProfile.conversationGate.habituationDecayRate}
                    disabled={!form.canWrite}
                    onInput={(v) =>
                      updateActive({
                        conversationGate: { ...activeProfile.conversationGate, habituationDecayRate: Math.max(0.01, Math.min(1, Number(v) || 0.18)) }
                      })
                    }
                  />
                </WorkspaceField>
              </WorkspaceGrid>
              <WorkspaceGrid columns={2}>
                <JellySwitch
                  label="感知输入草稿撤回"
                  checked={activeProfile.conversationGate.retractDraftAwareness}
                  disabled={!form.canWrite}
                  onChange={(retractDraftAwareness) =>
                    updateActive({ conversationGate: { ...activeProfile.conversationGate, retractDraftAwareness } })
                  }
                />
                <JellySwitch
                  label="禁止全通道同时广播"
                  checked={activeProfile.conversationGate.neverBroadcastAll}
                  disabled={!form.canWrite}
                  onChange={(neverBroadcastAll) =>
                    updateActive({ conversationGate: { ...activeProfile.conversationGate, neverBroadcastAll } })
                  }
                />
                <JellySwitch
                  label="@ 提及触发回复"
                  checked={activeProfile.conversationGate.triggerAt}
                  disabled={!form.canWrite}
                  onChange={(triggerAt) =>
                    updateActive({ conversationGate: { ...activeProfile.conversationGate, triggerAt } })
                  }
                />
                <JellySwitch
                  label="昵称唤醒触发"
                  checked={activeProfile.conversationGate.triggerNickname}
                  disabled={!form.canWrite}
                  onChange={(triggerNickname) =>
                    updateActive({ conversationGate: { ...activeProfile.conversationGate, triggerNickname } })
                  }
                />
              </WorkspaceGrid>
            </WorkspaceSection>

            <WorkspaceSection>
              <h2>3. 隐私社交面具与通用能力挂载</h2>
              <WorkspaceGrid columns={2}>
                <WorkspaceField>
                  <label>上下文黑板 Token 上限</label>
                  <CompactInput
                    type="number"
                    min={600}
                    max={8000}
                    step={200}
                    unit="tok"
                    value={activeProfile.maxContextTokens}
                    disabled={!form.canWrite}
                    onInput={(v) => updateActive({ maxContextTokens: Math.max(600, Number(v) || 2200) })}
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <label>社交面具情绪阻尼 (%)</label>
                  <CompactInput
                    type="number"
                    min={0}
                    max={100}
                    unit="%"
                    value={activeProfile.socialMaskDampingPct}
                    disabled={!form.canWrite || !activeProfile.socialMaskEnabled}
                    onInput={(v) => updateActive({ socialMaskDampingPct: Math.max(0, Math.min(100, Number(v) || 0)) })}
                  />
                </WorkspaceField>
              </WorkspaceGrid>
              <WorkspaceGrid columns={2}>
                <JellySwitch
                  label="启用公开社交面具隔离"
                  checked={activeProfile.socialMaskEnabled}
                  disabled={!form.canWrite}
                  onChange={(socialMaskEnabled) => updateActive({ socialMaskEnabled })}
                />
                <JellySwitch
                  label="允许调用外部工具 / MCP"
                  checked={activeProfile.allowExternalTools}
                  disabled={!form.canWrite}
                  onChange={(allowExternalTools) => updateActive({ allowExternalTools })}
                />
                <JellySwitch
                  label="启用语音合成自动播报"
                  checked={activeProfile.voiceReplyEnabled}
                  disabled={!form.canWrite}
                  onChange={(voiceReplyEnabled) => updateActive({ voiceReplyEnabled })}
                />
              </WorkspaceGrid>

              <WorkspaceItem>
                <strong>已挂载知识库集合</strong>
                <div className="ai0-workspace-actions">
                  {knowledgePacks.length === 0 ? <small>尚未创建知识库集合，可前往「通用能力 → 知识库」导入。</small> : null}
                  {knowledgePacks.map((pack) => {
                    const mounted = activeProfile.knowledgeCollectionIds.includes(pack.id);
                    return (
                      <RippleButton
                        key={pack.id}
                        size="sm"
                        variant={mounted ? "primary" : "secondary"}
                        disabled={!form.canWrite}
                        onClick={() => {
                          const next = mounted
                            ? activeProfile.knowledgeCollectionIds.filter((id) => id !== pack.id)
                            : [...activeProfile.knowledgeCollectionIds, pack.id];
                          updateActive({ knowledgeCollectionIds: next });
                        }}
                      >
                        {mounted ? renderConsoleIcon("check", 12) : renderConsoleIcon("plus", 12)}
                        <span>{pack.name} ({pack.documents})</span>
                      </RippleButton>
                    );
                  })}
                </div>
              </WorkspaceItem>
            </WorkspaceSection>
          </WorkspaceGrid>
        </>
      ) : null}
    </WorkspacePage>
  );
}
