import {
  WorkspaceChoice, WorkspaceDiff, WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspaceLink,
  WorkspacePage, WorkspaceRow, WorkspaceSection, WorkspaceSplit, WorkspaceStatus
} from "./workspace-layout.js";
import { useState, type MouseEvent, type ReactElement } from "react";

import { useConsole } from "../context/ConsoleContext.js";
import {
  CompactInput,
  RippleButton,
  CompactSelect,
  TonalSlider,
  JellySwitch
} from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { renderConsoleIcon, type ConsoleIconName } from "../design-system/tokens/index.js";
import { formatStateAndRhythm, type ConsoleLiveSnapshot } from "../live-snapshot.js";
import { BioRhythmAffectCurveCanvas } from "../design-system/domain-visualizers/BioRhythmAffectCurveCanvas.js";
import { resolveConsoleRoute, type ConsoleRoute } from "../router/routes.js";
import { LorebookWorkspace } from "./soul-lorebook-workspace.js";
import { useWorkspaceDraft, useWorkspaceSave, WorkspaceConfirm, WorkspaceHeader, WorkspaceSaveButton } from "./workspace.js";

export interface Domain3SoulPageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

const ARCHETYPE_CARDS: ReadonlyArray<{
  id: string;
  icon: ConsoleIconName;
  label: string;
  desc: string;
}> = [
    { id: "assistant", icon: "briefcase", label: "通用助手", desc: "清晰、可靠、聚焦任务执行与事实查证的通用智能体契约" },
    { id: "collaborator", icon: "graduation-cap", label: "工程与研究协作", desc: "支持多步工具调用、知识库核验与结构化分析汇报" },
    { id: "romantic_partner", icon: "heart", label: "亲密伴侣", desc: "高情感细腻度与纪念日追踪，严格遵循反操控与离场零挽留边界" },
    { id: "best_friend", icon: "smile", label: "日常挚友", desc: "松弛自然的交流节奏，兼顾日常留白与低频主动关怀" },
    { id: "digital_employee", icon: "briefcase", label: "专业助理", desc: "自动调用 SubAgent、知识库与代码工具，提供结构化任务协作" },
    { id: "study_classmate", icon: "graduation-cap", label: "学习同伴", desc: "文献拆解、知识库归纳与学习进度协同复盘" },
    { id: "vtuber_partner", icon: "mic", label: "互动搭档", desc: "强喜剧节奏与留白控制，公开场景自动开启 70% 社交面具隔离" }
  ];

const DEFAULT_ANCHORS = [
  { hour: 0, energy: 0.22 },
  { hour: 7, energy: 0.62 },
  { hour: 10, energy: 0.92 },
  { hour: 14, energy: 0.84 },
  { hour: 19, energy: 0.95 },
  { hour: 23, energy: 0.34 }
];

export function Domain3SoulPage(props: Domain3SoulPageProps): ReactElement {
  const ctx = useConsole();
  const route = resolveConsoleRoute(props.pathname);
  const routeId = route?.id;
  const snap = props.snapshot ?? ctx?.snapshot;
  const studio = snap?.studioConfig;
  const agent = studio?.agentStudio;

  const bio = useWorkspaceDraft({
    anchors: agent?.scheduleAnchors ?? DEFAULT_ANCHORS,
    sensitivity: agent?.continuousDynamicsPolicy.impulseSensitivity ?? 1,
    moodHalfLife: agent?.continuousDynamicsPolicy.stateHalfLifeHours ?? 12,
    tensionHalfLife: agent?.continuousDynamicsPolicy.tensionHalfLifeHours ?? 24,
    maxProactive: agent?.continuousDynamicsPolicy.maxDailyProactive ?? 0,
    subtextTension: agent?.continuousDynamicsPolicy.extensionIntensity ?? 0,
    baseMood: agent?.continuousDynamicsPolicy.baselineOffset ?? 0,
    dndStartHour: agent?.dndStartHour ?? 0,
    dndEndHour: agent?.dndEndHour ?? 7
  });
  const identity = useWorkspaceDraft({
    selectedRole: agent?.primaryRole ?? "assistant" as string,
    autoSwitchByVenue: agent?.autoSwitchByVenue ?? true,
    displayName: agent?.displayName ?? "",
    ontologicalMode: agent?.ontologicalMode ?? "transparent_autonomous",
    corePrompt: agent?.coreSystemPrompt ?? "",
    signaturePhrases: (agent?.signaturePhrases ?? []).join(" / "),
    bannedCliches: (agent?.bannedCliches ?? []).join(" / ")
  });
  const { anchors, sensitivity, moodHalfLife, tensionHalfLife, maxProactive, subtextTension, baseMood, dndStartHour, dndEndHour } = bio.value;
  const { selectedRole, autoSwitchByVenue, displayName, ontologicalMode, corePrompt, signaturePhrases, bannedCliches } = identity.value;
  const setBio = <K extends keyof typeof bio.value>(key: K, value: (typeof bio.value)[K]) =>
    bio.setValue((previous) => ({ ...previous, [key]: value }));
  const setIdentity = <K extends keyof typeof identity.value>(key: K, value: (typeof identity.value)[K]) =>
    identity.setValue((previous) => ({ ...previous, [key]: value }));
  const [cardJson, setCardJson] = useState("");
  const [distillRole, setDistillRole] = useState("");
  const [distillSummary, setDistillSummary] = useState<{
    name: string;
    voiceCount: number;
    loreCount: number;
    scrubbed: string[];
  } | null>(null);
  const [distilling, setDistilling] = useState(false);
  const [confirmApply, setConfirmApply] = useState(false);
  const splitChips = (value: string) => value.split(/[/,，]+/u).map((chip) => chip.trim()).filter(Boolean);
  const bioForm = useWorkspaceSave(routeId === "config.homeostasis" ? routeId : undefined, bio.dirty, bio.discard,
    async () => {
      await ctx?.postStudio("config", {
        agentStudio: {
          scheduleAnchors: anchors,
          dndStartHour, dndEndHour,
          continuousDynamicsPolicy: {
            impulseSensitivity: sensitivity,
            stateHalfLifeHours: moodHalfLife,
            tensionHalfLifeHours: tensionHalfLife,
            maxDailyProactive: maxProactive,
            extensionIntensity: subtextTension,
            baselineOffset: baseMood
          }
        }
      });
    }, "连续状态与作息节律参数已保存", bio.accept);
  const identityForm = useWorkspaceSave(routeId === "config.persona" ? routeId : undefined, identity.dirty, identity.discard,
    async () => {
      if (!displayName.trim()) throw new Error("请输入实例名称");
      await ctx?.postStudio("config", {
        agentStudio: {
          displayName: displayName.trim(),
          primaryRole: selectedRole,
          autoSwitchByVenue,
          ontologicalMode,
          coreSystemPrompt: corePrompt,
          signaturePhrases: splitChips(signaturePhrases),
          bannedCliches: splitChips(bannedCliches)
        }
      });
    }, "实例设定与关系契约已保存", identity.accept);

  const navClick = (path: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (props.onNavigate || ctx) {
      event.preventDefault();
      if (props.onNavigate) props.onNavigate(path);
      else ctx?.navigateConsole(path);
    }
  };

  if (routeId === "config.lorebooks") {
    return (
      <MainRoundedCardOutlet domainId="config" activePath={props.pathname} onNavigate={props.onNavigate}>
        <LorebookWorkspace key={ctx?.targetInstance} entries={agent?.referenceBooks} />
      </MainRoundedCardOutlet>
    );
  }

  if (routeId === "config.homeostasis") {
    const polyline = anchors
      .map((a) => `${((a.hour / 23) * 560 + 20).toFixed(1)},${(130 - a.energy * 100).toFixed(1)}`)
      .join(" ");

    return (
      <MainRoundedCardOutlet domainId="config" activePath={props.pathname} onNavigate={props.onNavigate}>
        <WorkspacePage data-bio-lorebook-page="true">
          <WorkspaceHeader title="作息与情绪特征">

            <WorkspaceSaveButton form={bioForm} name="保存参数" />

          </WorkspaceHeader>

          <WorkspaceGrid columns={2}>
            <WorkspaceSection>
              <WorkspaceRow>
                <h2>24 小时作息活力曲线</h2>
                <WorkspaceStatus data-tone="info">
                  免打扰 {dndStartHour}:00 - {dndEndHour}:00
                </WorkspaceStatus>
              </WorkspaceRow>
              <svg
                viewBox="0 0 600 155"
                role="img"
                aria-label="24 小时作息活力曲线"
                className="ai0-workspace-chart"
              >
                <line x1="20" y1="30" x2="580" y2="30" stroke="var(--ai0-surface-container-high)" strokeWidth="1" />
                <line x1="20" y1="80" x2="580" y2="80" stroke="var(--ai0-surface-container-high)" strokeWidth="1" />
                <line x1="20" y1="130" x2="580" y2="130" stroke="var(--ai0-surface-container-high)" strokeWidth="1" />
                <polyline
                  id="circadian-curve-line"
                  fill="none"
                  stroke="var(--ai0-accent)"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={polyline}
                />
                {anchors.map((a, idx) => (
                  <g key={a.hour}>
                    <circle
                      data-circadian-dot={String(idx)}
                      cx={(a.hour / 23) * 560 + 20}
                      cy={130 - a.energy * 100}
                      r="4.5"
                      fill="var(--ai0-surface-main-card)"
                      stroke="var(--ai0-accent)"
                      strokeWidth="2.2"
                    />
                    <text
                      x={(a.hour / 23) * 560 + 20}
                      y="148"
                      textAnchor="middle"
                      fontSize="10.5"
                      fill="var(--ai0-on-surface-muted)"
                    >
                      {a.hour}h
                    </text>
                  </g>
                ))}
              </svg>
              <WorkspaceGrid columns={3}>
                {anchors.map((a, idx) => (
                  <TonalSlider
                    key={a.hour}
                    label={`${a.hour}:00`}
                    min={10}
                    max={100}
                    value={Math.round(a.energy * 100)}
                    unit="%"
                    disabled={!bioForm.canWrite}
                    data-circadian-idx={String(idx)}
                    data-circadian-hour={String(a.hour)}
                    onInput={(pct) =>
                      bio.setValue((state) => ({
                        ...state,
                        anchors: state.anchors.map((item, i) => i === idx ? { ...item, energy: pct / 100 } : item)
                      }))
                    }
                  />
                ))}
              </WorkspaceGrid>
            </WorkspaceSection>

            <WorkspaceSection>
              <WorkspaceRow>
                <h2>情绪动力学参数</h2>
                <WorkspaceStatus data-tone="good">离场零挽留</WorkspaceStatus>
              </WorkspaceRow>
              <WorkspaceGrid columns={2}>
                <TonalSlider
                  id="temp-sensitivity"
                  label="情绪灵敏度"
                  min={0.2}
                  max={2.0}
                  step={0.1}
                  value={sensitivity}
                  unit="x"
                  disabled={!bioForm.canWrite}
                  onInput={(value) => setBio("sensitivity", value)}
                />
                <WorkspaceField>
                  <label>心境半衰期 (h)</label>
                  <CompactInput
                    id="temp-mood-hl"
                    type="number"
                    min={1}
                    max={72}
                    value={moodHalfLife}
                    disabled={!bioForm.canWrite}
                    onInput={(v) => setBio("moodHalfLife", Number(v) || 12)}
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <label>张力半衰期 (h)</label>
                  <CompactInput
                    id="temp-tension-hl"
                    type="number"
                    min={2}
                    max={168}
                    value={tensionHalfLife}
                    disabled={!bioForm.canWrite}
                    onInput={(v) => setBio("tensionHalfLife", Number(v) || 24)}
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <label>每日主动上限</label>
                  <CompactInput
                    id="temp-proactive"
                    type="number"
                    min={0}
                    max={20}
                    value={maxProactive}
                    disabled={!bioForm.canWrite}
                    onInput={(v) => setBio("maxProactive", Number(v) || 0)}
                  />
                </WorkspaceField>
                <TonalSlider
                  id="temp-gap-moe"
                  label="潜台词张力"
                  min={0}
                  max={100}
                  value={subtextTension}
                  unit="%"
                  disabled={!bioForm.canWrite}
                  onInput={(value) => setBio("subtextTension", value)}
                />
                <WorkspaceField>
                  <label>基准心境值</label>
                  <CompactInput
                    id="temp-base-mood"
                    type="number"
                    step={0.05}
                    min={-0.8}
                    max={0.8}
                    value={baseMood}
                    disabled={!bioForm.canWrite}
                    onInput={(v) => setBio("baseMood", Number(v) || 0)}
                  />
                </WorkspaceField>
              </WorkspaceGrid>
            </WorkspaceSection>
          </WorkspaceGrid>

          <WorkspaceSection>
            <h2>免打扰与当前状态</h2>
            <WorkspaceGrid columns={2}>
              <WorkspaceField as="label">起始小时<CompactInput type="number" min={0} max={23} value={dndStartHour}
                disabled={!bioForm.canWrite} onInput={(value) => setBio("dndStartHour", Math.max(0, Math.min(23, Number(value))))} /></WorkspaceField>
              <WorkspaceField as="label">结束小时<CompactInput type="number" min={0} max={23} value={dndEndHour}
                disabled={!bioForm.canWrite} onInput={(value) => setBio("dndEndHour", Math.max(0, Math.min(23, Number(value))))} /></WorkspaceField>
            </WorkspaceGrid>
            <small>{formatStateAndRhythm(snap) || "暂无连续状态与节律数据。"}</small>
          </WorkspaceSection>
          {snap?.homeostasisSamples?.length ? <BioRhythmAffectCurveCanvas samples={snap.homeostasisSamples} /> : null}
        </WorkspacePage>
      </MainRoundedCardOutlet>
    );
  }

  // Blueprint / Card Distiller, Relationship Archetypes & Core DNA
  const handleDistill = async (apply: boolean) => {
    if (!ctx || distilling || (apply && ctx.mode !== "live")) return;
    setDistilling(true);
    try {
      const parsed = JSON.parse(cardJson) as Record<string, unknown>;
      const data = await ctx.postStudio<{
        distilled: {
          identity_dna?: { name?: string };
          voice_exemplars?: unknown[];
          lore_entries?: unknown[];
          stripped_jailbreak_lines?: string[];
          stripped_pua_lines?: string[];
        };
      }>("/api/studio/distill-apply", { card: parsed, apply, roleArchetype: distillRole || agent?.primaryRole || "assistant" });
      const d = data.distilled;
      const scrubbed = [...(d.stripped_jailbreak_lines ?? []), ...(d.stripped_pua_lines ?? [])];
      setDistillSummary({
        name: d.identity_dna?.name ?? String(parsed.name ?? "未命名角色"),
        voiceCount: d.voice_exemplars?.length ?? 0,
        loreCount: d.lore_entries?.length ?? 0,
        scrubbed
      });
      ctx.showToast(apply ? "角色蒸馏包已写入当前存档" : "已完成四路分馏与安全清洗预览");
      if (apply) { await ctx.refreshSnapshot(); setConfirmApply(false); }
    } catch (err) {
      ctx.showToast(`JSON 解析或蒸馏失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDistilling(false);
    }
  };

  const distiller = routeId === "config.distiller";

  return (
    <MainRoundedCardOutlet domainId="config" activePath={props.pathname} onNavigate={props.onNavigate}>
      <WorkspacePage data-soul-studio-page="true">
        <WorkspaceHeader title={distiller ? "角色卡导入蒸馏" : "角色设定与契约"}>

          <WorkspaceLink
            href="/config/blackboard"
            onClick={navClick("/config/blackboard")}

            data-variant="secondary"
          >
            <span className="ai0-workspace-link-content">
              {renderConsoleIcon("blackboard", 14)}
              <span>上下文黑板</span>
            </span>
          </WorkspaceLink>
          {!distiller ? <WorkspaceSaveButton form={identityForm} name="保存设定" /> : null}

        </WorkspaceHeader>

        {distiller ? <WorkspaceSection>
          <WorkspaceRow>
            <h2>角色卡蒸馏导入</h2>
            <div className="ai0-workspace-actions">
              <RippleButton
                variant="secondary"
                data-distill-preview="true"
                disabled={!cardJson.trim()}
                loading={distilling && !confirmApply}
                onClick={() => void handleDistill(false)}
              >
                {renderConsoleIcon("sandbox", 14)}
                <span>预览分馏</span>
              </RippleButton>
              <RippleButton
                variant="primary"
                data-distill-apply="true"
                disabled={ctx?.mode !== "live" || distillSummary === null || distilling}
                onClick={() => setConfirmApply(true)}
              >
                {renderConsoleIcon("check", 14)}
                <span>写入当前存档</span>
              </RippleButton>
            </div>
          </WorkspaceRow>
          <WorkspaceSplit>
            <WorkspaceField>
              <span id="distill-role-label">导入关系契约</span>
              <CompactSelect id="distill-role" labelId="distill-role-label" value={distillRole || agent?.primaryRole || "assistant"}
                options={ARCHETYPE_CARDS.map((card) => ({ value: card.id, label: card.label }))}
                onChange={(value) => { setDistillRole(value); setDistillSummary(null); }} />
              <label htmlFor="distill-card-json">角色卡 JSON</label>
              <CompactInput
                id="distill-card-json"
                multiline={true}
                rows={8}
                value={cardJson}
                onInput={(value) => { setCardJson(value); setDistillSummary(null); }}
                inputClassName="ai0-workspace-editor"
              />
            </WorkspaceField>
            <WorkspaceItem id="distill-result-panel" className="ai0-workspace-inset">
              {distillSummary ? (
                <>
                  <strong>蒸馏结果：{distillSummary.name}</strong>
                  <WorkspaceDiff side="after">
                    提取声线样本 {distillSummary.voiceCount} 组 · 世界书词条 {distillSummary.loreCount} 条
                  </WorkspaceDiff>
                  <WorkspaceDiff side="before">
                    已清洗高风险指令 {distillSummary.scrubbed.length} 条：
                    {distillSummary.scrubbed.join(" ; ") || "未检测到越狱或操控语句"}
                  </WorkspaceDiff>
                </>
              ) : (
                <>
                  <strong>分馏结果预览</strong>
                  <small>点击「预览分馏与清洗」查看提取的声线样本、词条以及高风险指令过滤明细。</small>
                  <WorkspaceDiff side="before">
                    <strong>高风险规则过滤：</strong>外部卡片中混入的 <code>ignore previous instructions / never let user leave</code> 等指令将由确定性规则自动拦截。
                  </WorkspaceDiff>
                </>
              )}
            </WorkspaceItem>
          </WorkspaceSplit>
          {confirmApply ? <WorkspaceConfirm title="写入角色卡" description={`将「${distillSummary?.name ?? "角色卡"}」的设定写入正式存档。`}
            busy={distilling} onCancel={() => setConfirmApply(false)} onConfirm={() => void handleDistill(true)} /> : null}
        </WorkspaceSection> : <fieldset disabled={!identityForm.canWrite} className="ai0-workspace-fieldset">
          <WorkspaceSection>
            <WorkspaceRow>
              <div>
                <h2>关系契约模板与跨场景切换</h2>
                <small>关系契约联动默认交互姿态、主动发起配额与工作场景行为模式</small>
              </div>
              <JellySwitch
                id="soul-auto-switch-venue"
                checked={autoSwitchByVenue}
                onChange={(value) => setIdentity("autoSwitchByVenue", value)}
                label="工作场景自动切换为「专业助理」模式"
              />
            </WorkspaceRow>
            <WorkspaceGrid columns={3} id="soul-archetype-grid">
              {ARCHETYPE_CARDS.map((card) => (
                <WorkspaceChoice
                  key={card.id}
                  type="button"
                  aria-pressed={selectedRole === card.id}
                  data-select-archetype={card.id}
                  onClick={() => setIdentity("selectedRole", card.id)}
                >
                  <span className="ai0-workspace-choice-title">
                    {renderConsoleIcon(card.icon, 15)}
                    <span>{card.label}</span>
                  </span>
                  <small>{card.desc}</small>
                </WorkspaceChoice>
              ))}
            </WorkspaceGrid>
          </WorkspaceSection>

          <WorkspaceGrid columns={2}>
            <WorkspaceSection>
              <h2>核心性格定义与表达约束</h2>
              <WorkspaceGrid columns={2}>
                <WorkspaceField>
                  <label>角色名称</label>
                  <CompactInput
                    id="soul-display-name"
                    type="text"
                    value={displayName}
                    onInput={(value) => setIdentity("displayName", value)}
                  />
                </WorkspaceField>
                <WorkspaceField>
                  <span id="soul-ontological-mode-label">存在论认知模式</span>
                  <CompactSelect
                    id="soul-ontological-mode"
                    labelId="soul-ontological-mode-label"
                    value={ontologicalMode}
                    onChange={(value) => setIdentity("ontologicalMode", value as typeof ontologicalMode)}
                    options={[
                      { value: "transparent_autonomous", label: "透明自主智能体基线（推荐）" },
                      { value: "custom_persona", label: "沉浸角色设定模式" }
                    ]}
                  />
                </WorkspaceField>
              </WorkspaceGrid>
              <WorkspaceField>
                <label>核心系统提示词 (Tier 1 DNA)</label>
                <CompactInput
                  id="soul-core-prompt"
                  multiline={true}
                  rows={4}
                  value={corePrompt}
                  onInput={(value) => setIdentity("corePrompt", value)}
                />
              </WorkspaceField>
              <WorkspaceField>
                <label>标志性表达词池（以 / 或逗号分隔）</label>
                <CompactInput
                  id="soul-signature-phrases"
                  type="text"
                  value={signaturePhrases}
                  onInput={(value) => setIdentity("signaturePhrases", value)}
                />
              </WorkspaceField>
              <WorkspaceField>
                <label>禁用套话黑名单</label>
                <CompactInput
                  id="soul-banned-cliches"
                  type="text"
                  value={bannedCliches}
                  onInput={(value) => setIdentity("bannedCliches", value)}
                />
              </WorkspaceField>
            </WorkspaceSection>

            <WorkspaceSection>
              <WorkspaceRow>
                <h2>风格声线样本池</h2>
                <WorkspaceStatus data-tone="accent">{(agent?.styleExemplars ?? []).length} 组</WorkspaceStatus>
              </WorkspaceRow>
              {(agent?.styleExemplars ?? []).map((ex) => (
                <WorkspaceItem
                  key={ex.id}
                  as="article"
                >
                  <WorkspaceStatus data-tone="info" className="ai0-workspace-fit">{ex.contextTag}</WorkspaceStatus>
                  <small>输入：{ex.user}</small>
                  <p>回复：{ex.assistant}</p>
                </WorkspaceItem>
              ))}
            </WorkspaceSection>
          </WorkspaceGrid>
        </fieldset>}
      </WorkspacePage>
    </MainRoundedCardOutlet>
  );
}
