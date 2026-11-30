import {
  WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspaceLink,
  WorkspacePage, WorkspaceRow, WorkspaceSection, WorkspaceStatus
} from "./workspace-layout.js";
import { useState, type MouseEvent, type ReactElement } from "react";
import type { CharacterCardV3 } from "@kernelbrand/sdk/character-card";

import { useConsole } from "../context/ConsoleContext.js";
import {
  CompactInput,
  RippleButton,
  CompactSelect,
  TonalSlider
} from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import { formatStateAndRhythm, type ConsoleLiveSnapshot } from "../live-snapshot.js";
import { BioRhythmAffectCurveCanvas } from "../design-system/domain-visualizers/BioRhythmAffectCurveCanvas.js";
import { resolveConsoleRoute, type ConsoleRoute } from "../router/routes.js";
import { LorebookWorkspace } from "./soul-lorebook-workspace.js";
import { useAdminResource, useWorkspaceDraft, useWorkspaceSave, WorkspaceConfirm, WorkspaceHeader, WorkspaceReadState, WorkspaceSaveButton } from "./workspace.js";
import {
  characterCardDraft, CharacterCardEditor, CharacterCardImport, characterLibraryOptions, readCharacterCardDraft,
  validCharacterCardDraft, type CharacterImportReview
} from "./character-card-editor.js";

export interface Domain3SoulPageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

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
  const { anchors, sensitivity, moodHalfLife, tensionHalfLife, maxProactive, subtextTension, baseMood, dndStartHour, dndEndHour } = bio.value;
  const setBio = <K extends keyof typeof bio.value>(key: K, value: (typeof bio.value)[K]) =>
    bio.setValue((previous) => ({ ...previous, [key]: value }));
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
                className="kernelbrand-workspace-chart"
              >
                <line x1="20" y1="30" x2="580" y2="30" stroke="var(--kernelbrand-surface-container-high)" strokeWidth="1" />
                <line x1="20" y1="80" x2="580" y2="80" stroke="var(--kernelbrand-surface-container-high)" strokeWidth="1" />
                <line x1="20" y1="130" x2="580" y2="130" stroke="var(--kernelbrand-surface-container-high)" strokeWidth="1" />
                <polyline
                  id="circadian-curve-line"
                  fill="none"
                  stroke="var(--kernelbrand-accent)"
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
                      fill="var(--kernelbrand-surface-main-card)"
                      stroke="var(--kernelbrand-accent)"
                      strokeWidth="2.2"
                    />
                    <text
                      x={(a.hour / 23) * 560 + 20}
                      y="148"
                      textAnchor="middle"
                      fontSize="10.5"
                      fill="var(--kernelbrand-on-surface-muted)"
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

  const library = routeId === "config.distiller";

  return (
    <MainRoundedCardOutlet domainId="config" activePath={props.pathname} onNavigate={props.onNavigate}>
      {library
        ? <CharacterLibraryWorkspace key={snap?.instanceId} snapshot={snap} />
        : <CharacterInstanceWorkspace key={snap?.instanceId} snapshot={snap} onBlackboard={navClick("/config/blackboard")} />}
    </MainRoundedCardOutlet>
  );
}

function CharacterInstanceWorkspace({ snapshot, onBlackboard }: {
  snapshot?: ConsoleLiveSnapshot;
  onBlackboard: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const ctx = useConsole();
  const agent = snapshot?.studioConfig?.agentStudio;
  const draft = useWorkspaceDraft(characterCardDraft(agent?.currentCharacterCard, agent?.displayName, agent?.coreSystemPrompt));
  const form = useWorkspaceSave("config.persona", draft.dirty, draft.discard, async () => {
    await ctx?.postStudio("config", { agentStudio: { currentCharacterCard: readCharacterCardDraft(draft.value) } });
  }, "当前实例角色卡已保存", draft.accept);
  const available = snapshot?.hasActiveInstance !== false;

  return (
    <WorkspacePage data-soul-studio-page="true">
      <WorkspaceHeader title="角色设定与契约">
        <WorkspaceLink href="/config/blackboard" onClick={onBlackboard} data-variant="secondary">
          {renderConsoleIcon("blackboard", 14)}上下文黑板
        </WorkspaceLink>
        <WorkspaceSaveButton form={{ ...form, dirty: form.dirty && validCharacterCardDraft(draft.value), canWrite: form.canWrite && available }}
          name="保存设定" />
      </WorkspaceHeader>
      <WorkspaceSection>
        <h2>当前实例角色卡</h2>
        {available ? (
          <CharacterCardEditor draft={draft.value} onChange={draft.setValue} disabled={!form.canWrite || form.saving} />
        ) : <small>创建实例后可编辑该实例的角色卡。</small>}
      </WorkspaceSection>
    </WorkspacePage>
  );
}

function countRemoved(value: string[] | number | undefined): number {
  return Array.isArray(value) ? value.length : value ?? 0;
}

type LibrarySelection = { kind: "import" | "blank" } | { kind: "library"; cardId: string };

function CharacterLibraryWorkspace({ snapshot }: { snapshot?: ConsoleLiveSnapshot }) {
  const ctx = useConsole();
  const cards = snapshot?.hostCards;
  const [selection, setSelection] = useState<LibrarySelection>({ kind: "import" });
  const [pendingSelection, setPendingSelection] = useState<LibrarySelection>();
  const { kind } = selection;
  const cardId = kind === "library" ? selection.cardId : "";
  const [review, setReview] = useState<CharacterImportReview | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);
  const [applying, setApplying] = useState(false);
  const selected = useAdminResource<{ card: CharacterCardV3 }>(kind === "library" && cardId
    ? "cards/" + encodeURIComponent(cardId)
    : undefined);
  const source = kind === "library" && selected.data ? characterCardDraft(selected.data.card)
    : kind === "import" && review ? characterCardDraft(review.card)
    : kind === "blank" ? characterCardDraft()
    : null;
  const draft = useWorkspaceDraft(source);
  const current = draft.value;
  const validDraft = Boolean(current && validCharacterCardDraft(current));
  const discard = () => {
    draft.discard();
    setReview(null);
  };
  const form = useWorkspaceSave("config.distiller", draft.dirty || (kind === "import" && review !== null),
    discard, async () => {
      if (!current) throw new Error("请选择或创建角色卡。");
      const saved = await ctx?.postAdmin<{ cardId: string }>("cards", {
        card: readCharacterCardDraft(current), ...(cardId ? { cardId } : {})
      }, "live");
      if (saved) {
        setSelection({ kind: "library", cardId: saved.cardId });
        setReview(null);
        selected.refresh();
      }
    }, "角色卡已保存到角色库。", draft.accept
  );
  const operating = form.saving || applying || !ctx?.ownerToken;
  function select(next: LibrarySelection) {
    if (next.kind === selection.kind && (next.kind !== "library" || next.cardId === cardId)) return;
    if (form.dirty) setPendingSelection(next);
    else { discard(); setSelection(next); }
  }

  const stripped = countRemoved(review?.distilled?.stripped_jailbreak_lines)
    + countRemoved(review?.distilled?.stripped_manipulative_lines ?? review?.distilled?.stripped_pua_lines);

  const apply = async () => {
    if (!ctx || !current || !form.canWrite || !validDraft || operating || !snapshot?.hasActiveInstance) return;
    setApplying(true);
    try {
      await ctx.postStudio("config", { agentStudio: { currentCharacterCard: readCharacterCardDraft(current) } });
      setConfirmApply(false);
      await ctx.refreshSnapshot();
      ctx.showToast("角色卡已应用到当前实例。");
    } catch (error) {
      ctx.showToast(`角色卡保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setApplying(false);
    }
  };

  return (
    <WorkspacePage data-soul-studio-page="true">
      <WorkspaceHeader title="角色卡导入蒸馏">
        <WorkspaceLink href="/soul/persona" onClick={ctx ? (event) => {
          event.preventDefault();
          ctx.navigateConsole("/soul/persona");
        } : undefined}>当前实例角色卡</WorkspaceLink>
      </WorkspaceHeader>
      <WorkspaceSection>
        <WorkspaceRow>
          <h2>角色库</h2>
          <div className="kernelbrand-workspace-actions">
            <RippleButton size="sm" variant={kind === "import" ? "primary" : "secondary"} disabled={operating}
              onClick={() => select({ kind: "import" })}>导入卡片</RippleButton>
            <RippleButton size="sm" variant={kind === "blank" ? "primary" : "secondary"} disabled={operating}
              onClick={() => select({ kind: "blank" })}>新建空白卡</RippleButton>
          </div>
        </WorkspaceRow>
        <WorkspaceField>
          <span>已保存的角色卡</span>
          <CompactSelect ariaLabel="已保存的角色卡" value={cardId} disabled={!cards?.length || operating}
            options={characterLibraryOptions(cards, "选择要编辑的角色卡")}
            onChange={(id) => select(id ? { kind: "library", cardId: id } : { kind: "import" })} />
        </WorkspaceField>
        {kind === "import" && <CharacterCardImport disabled={operating} onReview={(next) => {
          setReview(next);
          draft.discard();
        }} />}
        {kind === "library" && cardId && !current && <WorkspaceReadState loading={selected.loading} error={selected.error}
          onRetry={selected.refresh} empty="未找到这张角色卡。" />}
        {current && (
          <>
            {kind === "import" && stripped > 0 && <small role="status">导入清理了 {stripped} 条指令。</small>}
            <CharacterCardEditor key={kind + cardId} draft={current} onChange={draft.setValue} disabled={operating}
              readOnly={kind === "library" && !form.canWrite} />
            <div className="kernelbrand-workspace-actions">
              <RippleButton variant="primary" disabled={!form.canWrite || !validDraft || !form.dirty || operating} loading={form.saving}
                onClick={() => void form.save()}>{kind === "library" ? "保存角色卡" : "保存到角色库"}</RippleButton>
              <RippleButton variant="secondary" disabled={!form.canWrite || !validDraft || operating || !snapshot?.hasActiveInstance}
                data-distill-apply="true" onClick={() => setConfirmApply(true)}>应用到当前实例</RippleButton>
            </div>
          </>
        )}
        {confirmApply && <WorkspaceConfirm title="应用到当前实例"
          description={`将当前实例的角色卡替换为「${current?.name ?? ""}」。`}
          busy={applying} onCancel={() => setConfirmApply(false)} onConfirm={() => void apply()} />}
        {pendingSelection && <WorkspaceConfirm title="丢弃未保存的角色卡修改"
          description="切换角色卡后将清除当前草稿。"
          onCancel={() => setPendingSelection(undefined)} onConfirm={() => {
            discard();
            setSelection(pendingSelection);
            setPendingSelection(undefined);
          }} />}
      </WorkspaceSection>
    </WorkspacePage>
  );
}
