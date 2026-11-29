import type { AudienceScope, ResolvedSessionRoute, UmoRoutingRule, VenueType } from "@ai0/protocol";
import { useState, type ReactElement } from "react";
import { useInRouterContext, useSearchParams } from "react-router";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, JellySwitch, RippleButton } from "../design-system/primitives/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import { boundModel } from "./model-binding-picker.js";
import {
  WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspacePage, WorkspaceRow, WorkspaceSection, WorkspaceStatus,
  WorkspaceTable, WorkspaceTableBody, WorkspaceTableCell, WorkspaceTableHead, WorkspaceTableRow, WorkspaceTag
} from "./workspace-layout.js";
import { useWorkspaceDraft, useWorkspaceSave, WorkspaceHeader, WorkspaceSaveButton } from "./workspace.js";

export function RoutingRulesEditor(props: { snapshot?: ConsoleLiveSnapshot }): ReactElement {
  return useInRouterContext() ? <RoutedRulesEditor {...props} /> : <RulesEditor {...props} />;
}

function RoutedRulesEditor(props: { snapshot?: ConsoleLiveSnapshot }) {
  const [searchParams] = useSearchParams();
  const suggestedPattern = searchParams.get("umo") ?? "";
  return <RulesEditor key={suggestedPattern} {...props} suggestedPattern={suggestedPattern} />;
}

function RulesEditor(props: { snapshot?: ConsoleLiveSnapshot; suggestedPattern?: string }): ReactElement {
  const ctx = useConsole();
  const instanceProfiles = props.snapshot?.instanceProfiles;
  const profiles = instanceProfiles?.profiles ?? [];
  const draft = useWorkspaceDraft<UmoRoutingRule[]>(instanceProfiles?.routingRules ?? []);

  const [newLabel, setNewLabel] = useState("");
  const [newPattern, setNewPattern] = useState(props.suggestedPattern ?? "");
  const [newPriority, setNewPriority] = useState(50);
  const [newScope, setNewScope] = useState<AudienceScope>("only_owner");
  const [newProfileId, setNewProfileId] = useState("");
  const pickedProfileId = newProfileId || profiles[0]?.id || "";

  // Live UMO routing simulator
  const [testChannel, setTestChannel] = useState("builtin.webchat");
  const [testVenue, setTestVenue] = useState<VenueType>("private_1on1");
  const [testSession, setTestSession] = useState("owner:local");
  const [testCeiling, setTestCeiling] = useState<AudienceScope>("only_owner");
  const [testResult, setTestResult] = useState<ResolvedSessionRoute | null>(null);
  const [testing, setTesting] = useState(false);
  const { model, source } = boundModel(props.snapshot?.infrastructure, testResult?.primaryChat);

  const form = useWorkspaceSave(
    "config.routing",
    draft.dirty,
    draft.discard,
    async () => {
      await ctx?.putAdmin("config/routing-rules", { routingRules: draft.value }, "live");
    },
    "会话路由规则已保存",
    draft.accept
  );

  const handleAddRule = () => {
    if (!pickedProfileId) return;
    const rule: UmoRoutingRule = {
      id: `rule_${Date.now().toString(36)}`,
      priority: newPriority,
      label: newLabel.trim() || "自定义会话路由",
      umoPattern: newPattern.trim() || "*:*:*",
      audienceScope: newScope,
      profileId: pickedProfileId,
      enabled: true
    };
    draft.setValue((prev) => [...prev, rule]);
    setNewLabel("");
    setNewPattern("");
  };

  const handleTestRoute = async () => {
    if (!ctx || testing) return;
    setTesting(true);
    try {
      const res = await ctx.postAdmin<{ route: ResolvedSessionRoute }>("config/routing-rules/test", {
        channelId: testChannel,
        venueType: testVenue,
        sessionKey: testSession,
        maxAudienceCeiling: testCeiling
      });
      setTestResult(res.route);
    } catch (err) {
      ctx.showToast(`路由测试失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <WorkspacePage data-profiles-rules-page="true">
      <WorkspaceHeader title="会话路由规则 (UMO)">
        <WorkspaceSaveButton form={form} />
      </WorkspaceHeader>

      <WorkspaceSection>
        <WorkspaceRow>
          <h2>按 UMO 路由至对应配置文件</h2>
          <small>格式：<code>平台ID:场合类型:会话或用户ID</code>（支持 <code>*</code> 通配，优先级数字越小越先匹配，未命中则走全局默认配置）。</small>
        </WorkspaceRow>

        <WorkspaceTable>
          <WorkspaceTableHead>
            <WorkspaceTableRow>
              <WorkspaceTableCell component="th" scope="col">启用</WorkspaceTableCell>
              <WorkspaceTableCell component="th" scope="col">优先级</WorkspaceTableCell>
              <WorkspaceTableCell component="th" scope="col">规则名称与 UMO 模式</WorkspaceTableCell>
              <WorkspaceTableCell component="th" scope="col">受众等级</WorkspaceTableCell>
              <WorkspaceTableCell component="th" scope="col">目标配置文件</WorkspaceTableCell>
              <WorkspaceTableCell component="th" scope="col">操作</WorkspaceTableCell>
            </WorkspaceTableRow>
          </WorkspaceTableHead>
          <WorkspaceTableBody>
            {draft.value.map((rule) => {
              const targetProf = profiles.find((p) => p.id === rule.profileId);
              return (
                <WorkspaceTableRow key={rule.id} data-rule-id={rule.id}>
                  <WorkspaceTableCell>
                    <JellySwitch
                      checked={rule.enabled}
                      disabled={!form.canWrite}
                      ariaLabel={`启用 ${rule.label}`}
                      onChange={(enabled) =>
                        draft.setValue((prev) => prev.map((item) => (item.id === rule.id ? { ...item, enabled } : item)))
                      }
                    />
                  </WorkspaceTableCell>
                  <WorkspaceTableCell><code>{rule.priority}</code></WorkspaceTableCell>
                  <WorkspaceTableCell>
                    <strong>{rule.label}</strong>
                    <div className="ai0-workspace-mono">{rule.umoPattern}</div>
                  </WorkspaceTableCell>
                  <WorkspaceTableCell>
                    <WorkspaceStatus data-tone={rule.audienceScope === "only_owner" ? "accent" : rule.audienceScope === "public_all" ? "warn" : "info"}>
                      {rule.audienceScope}
                    </WorkspaceStatus>
                  </WorkspaceTableCell>
                  <WorkspaceTableCell>{targetProf?.name ?? rule.profileId}</WorkspaceTableCell>
                  <WorkspaceTableCell>
                    <RippleButton
                      size="sm"
                      variant="ghost"
                      disabled={!form.canWrite}
                      ariaLabel={`删除 ${rule.label}`}
                      onClick={() => draft.setValue((prev) => prev.filter((item) => item.id !== rule.id))}
                    >
                      {renderConsoleIcon("trash", 13)}
                    </RippleButton>
                  </WorkspaceTableCell>
                </WorkspaceTableRow>
              );
            })}
          </WorkspaceTableBody>
        </WorkspaceTable>

        <WorkspaceGrid columns={4} className="ai0-workspace-divided">
          <WorkspaceField>
            <label>规则名称</label>
            <CompactInput id="new-rule-label" value={newLabel} onInput={setNewLabel} placeholder="例如：QQ 公开群聊" />
          </WorkspaceField>
          <WorkspaceField>
            <label>UMO 匹配模式</label>
            <CompactInput id="new-rule-umo" value={newPattern} onInput={setNewPattern} placeholder="qq.*:group_chat:*" />
          </WorkspaceField>
          <WorkspaceField>
            <span>受众隔离等级</span>
            <CompactSelect
              ariaLabel="受众隔离等级"
              value={newScope}
              onChange={(v) => setNewScope(v as AudienceScope)}
              options={[
                { value: "only_owner", label: "only_owner (仅主账户)" },
                { value: "group:default", label: "group:default (受限群组)" },
                { value: "public_all", label: "public_all (公开隔离)" }
              ]}
            />
          </WorkspaceField>
          <WorkspaceField>
            <span>路由至配置文件</span>
            <CompactSelect
              ariaLabel="路由至配置文件"
              value={pickedProfileId}
              onChange={setNewProfileId}
              options={profiles.map((p) => ({ value: p.id, label: p.name }))}
            />
          </WorkspaceField>
        </WorkspaceGrid>
        <WorkspaceRow>
          <div className="ai0-workspace-actions">
            <CompactInput
              type="number"
              min={0}
              max={1000}
              ariaLabel="规则优先级"
              value={newPriority}
              className="ai0-workspace-count"
              onInput={(v) => setNewPriority(Math.max(0, Number(v) || 50))}
            />
            <small>优先级（数字越小越优先）</small>
          </div>
          <RippleButton variant="secondary" disabled={!form.canWrite} data-add-custom-rule="true" onClick={handleAddRule}>
            {renderConsoleIcon("plus", 13)}
            <span>加入规则列表（保存后生效）</span>
          </RippleButton>
        </WorkspaceRow>
      </WorkspaceSection>

      <WorkspaceSection>
        <WorkspaceRow>
          <h2>在线 UMO 路由命中测试</h2>
          <RippleButton size="sm" variant="primary" loading={testing} data-test-umo-route="true" onClick={() => void handleTestRoute()}>
            {renderConsoleIcon("play", 12)}
            <span>测试命中</span>
          </RippleButton>
        </WorkspaceRow>
        <WorkspaceGrid columns={4}>
          <WorkspaceField>
            <label>来源平台 / Channel ID</label>
            <CompactInput value={testChannel} onInput={setTestChannel} />
          </WorkspaceField>
          <WorkspaceField>
            <span>场合类型</span>
            <CompactSelect
              ariaLabel="场合类型"
              value={testVenue}
              onChange={(v) => setTestVenue(v as VenueType)}
              options={[
                { value: "private_1on1", label: "private_1on1 (私聊)" },
                { value: "group_chat", label: "group_chat (群聊)" },
                { value: "public_livestream", label: "public_livestream (直播间)" },
                { value: "local_ambient", label: "local_ambient (本地环境)" }
              ]}
            />
          </WorkspaceField>
          <WorkspaceField>
            <label>会话 / 用户标识</label>
            <CompactInput value={testSession} onInput={setTestSession} />
          </WorkspaceField>
          <WorkspaceField>
            <span>通道受众上限</span>
            <CompactSelect
              ariaLabel="通道受众上限"
              value={testCeiling}
              onChange={(v) => setTestCeiling(v as AudienceScope)}
              options={[
                { value: "only_owner", label: "only_owner" },
                { value: "group:default", label: "group:default" },
                { value: "public_all", label: "public_all" }
              ]}
            />
          </WorkspaceField>
        </WorkspaceGrid>
        {testResult ? (
          <WorkspaceItem className="ai0-workspace-inset" data-umo-test-result="true">
            <WorkspaceRow>
              <strong>命中配置：{testResult.profileName}</strong>
              <div className="ai0-workspace-actions">
                <WorkspaceTag>模型：{source && model ? source.label + " / " + model.modelId : testResult.primaryChat?.modelInstanceId ?? "继承宿主默认模型"}</WorkspaceTag>
                <WorkspaceStatus data-tone={testResult.socialMaskActive ? "warn" : "good"}>
                  有效受众：{testResult.effectiveAudienceScope}{testResult.audienceDowngradedByCeiling ? "（已被通道上限强制降级）" : ""}
                </WorkspaceStatus>
              </div>
            </WorkspaceRow>
            <small>
              UMO: <code>{testResult.umo}</code> · 匹配规则：{testResult.matchedRuleLabel} · 防抖 {testResult.debounceMs}ms · 上下文上限 {testResult.maxContextTokens} tok
            </small>
          </WorkspaceItem>
        ) : null}
      </WorkspaceSection>
    </WorkspacePage>
  );
}
