import { registeredPages } from "../router/plugin-pages.js";
import {
  WorkspaceCode, WorkspaceItem, WorkspacePage, WorkspaceRow, WorkspaceSection, WorkspaceStatus
} from "./workspace-layout.js";
import {
  ExtEmbodiedV1Schema,
  type ChannelDirectory,
  type ExpressionEnvelope
} from "@kernelbrand/protocol";
import { useState } from "react";

import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, RippleButton } from "../design-system/primitives/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import {
  useAdminResource, WorkspaceHeader, WorkspaceReadState
} from "./workspace.js";

interface SensoryBucket {
  channel_id: string;
  modality: string;
  source_key: string;
  coverage: string;
  summary_text: string;
  freshness_ttl_ms: number;
}

type Topology = ChannelDirectory & { sensory_coverage: SensoryBucket[] };

interface GateStatus {
  debounce_window_ms: number;
  opportunity_pool: Array<{ id: string; lifecycle: string; topic_key?: string }>;
  sensory_coverage: SensoryBucket[];
}

function Coverage({ entries }: { entries: SensoryBucket[] }) {
  if (!entries.length) return <small>尚无感官覆盖记录。</small>;
  return entries.map((entry) => (
    <WorkspaceItem key={`${entry.channel_id}:${entry.modality}:${entry.source_key}`}>
      <WorkspaceRow>
        <strong>{entry.channel_id} · {entry.modality}</strong>
        <WorkspaceStatus data-tone="info">{entry.coverage}</WorkspaceStatus>
      </WorkspaceRow>
      <small>{entry.summary_text} · TTL {entry.freshness_ttl_ms}ms</small>
    </WorkspaceItem>
  ));
}

function ChannelTopology({ gate }: { gate: boolean }) {
  const ctx = useConsole();
  const topology = useAdminResource<Topology>(gate ? undefined : "channels/topology");
  const gateStatus = useAdminResource<GateStatus>(gate ? "channels/thalamic-gate" : undefined);
  const resource = gate ? gateStatus : topology;
  const coverage = gateStatus.data?.sensory_coverage ?? topology.data?.sensory_coverage ?? [];
  return (
    <WorkspacePage data-platforms-page="true">
      <WorkspaceHeader title={gate ? "感官覆盖" : "接入通道"}>
        <RippleButton size="sm" onClick={resource.refresh}>刷新运行状态</RippleButton>
      </WorkspaceHeader>
      {!gate && registeredPages(ctx?.snapshot).filter(page => page.channel_id).map(page =>
        <RippleButton key={page.path} onClick={() => ctx?.navigateConsole(page.path)}>打开 {page.title}</RippleButton>)}
      <WorkspaceSection>
        <WorkspaceRow>
          <h2>{gate ? "共享感官覆盖" : "Protocol v0 接入拓扑"}</h2>
        </WorkspaceRow>
        {!resource.data ? <WorkspaceReadState {...resource} empty="等待控制台连接运行时。" onRetry={resource.refresh} /> : (
          gate ? <Coverage entries={coverage} /> : (
            <>
              <WorkspaceCode>POST /protocol/v0/channel/perception</WorkspaceCode>
              <small>共享运行时会话 · {topology.data?.active_sessions.length ?? 0}</small>
              {topology.data?.active_sessions.map((session) => (
                <WorkspaceItem key={session.session_id} as="article">
                  <strong>{session.channel_id}</strong>
                  <small>{session.venue_type} · {session.audience_scope} · {session.modality}</small>
                </WorkspaceItem>
              ))}
              <small>已注册交互通道：{topology.data?.registered_channels.map((channel) => channel.display_name || channel.channel_id).join("、") || "无"}</small>
            </>
          )
        )}
      </WorkspaceSection>
    </WorkspacePage>
  );
}

function Attention() {
  const resource = useAdminResource<GateStatus>("channels/thalamic-gate");

  return (
    <WorkspacePage>
      <WorkspaceHeader title="注意力机会池" />
      <WorkspaceSection>
        <WorkspaceRow>
          <h2>共享机会池</h2><RippleButton size="sm" onClick={resource.refresh}>刷新</RippleButton>
        </WorkspaceRow>
        {resource.data?.opportunity_pool.length ? resource.data.opportunity_pool.map((opportunity) => (
          <WorkspaceRow key={opportunity.id}>
            <code>{opportunity.topic_key ?? opportunity.id}</code>
            <WorkspaceStatus data-tone="info">{opportunity.lifecycle}</WorkspaceStatus>
          </WorkspaceRow>
        )) : <WorkspaceReadState {...resource} empty="当前没有机会记录。" onRetry={resource.refresh} />}
      </WorkspaceSection>
    </WorkspacePage>
  );
}

function Media({ snapshot }: { snapshot?: ConsoleLiveSnapshot }) {
  const ctx = useConsole();
  const mediaModels = snapshot?.infrastructure?.modelInstances.filter((model) =>
    model.capabilityKind === "tts" || model.capabilityKind === "stt" || model.capabilityKind === "guard_lora") ?? [];
  const sources = new Map(snapshot?.infrastructure?.providerSources.map((source) => [source.id, source]));
  const extensions = snapshot?.extensions.filter((extension) =>
    extension.facets.some((bus) => bus.startsWith("ext.media"))) ?? [];
  const intent = snapshot?.latestTrace?.steps.step7_emitted_intent;
  return (
    <WorkspacePage>
      <WorkspaceHeader title="语音与表现管线">
        <RippleButton onClick={() => ctx?.navigateConsole("/integrations/providers")}>配置服务商</RippleButton>
      </WorkspaceHeader>
      <WorkspaceSection>
        <h2>语音与多模态服务</h2>
        {mediaModels.length ? mediaModels.map((model) => (
          <WorkspaceRow key={model.id}>
            <strong>{sources.get(model.sourceId)?.label ?? model.sourceId} · {model.capabilityKind.toUpperCase()}</strong>
            <small>{model.modelId} · {model.enabled && sources.get(model.sourceId)?.enabled ? "已启用" : "未启用"}</small>
          </WorkspaceRow>
        )) : <small>当前未配置语音或多模态服务。</small>}
      </WorkspaceSection>
      <WorkspaceSection>
        <h2>管线扩展</h2>
        {extensions.length ? extensions.map((extension) => (
          <WorkspaceRow key={extension.id}>
            <code>{extension.id}</code>
            <small>{extension.facets.join("、")} · {extension.carrier}</small>
          </WorkspaceRow>
        )) : <small>当前实例未注册媒体管线扩展。</small>}
      </WorkspaceSection>
      <WorkspaceSection>
        <h2>最近意图的表现能力</h2>
        {intent ? (
          <><code>{intent.intent_id}</code><small>{intent.extensions_attached.join("、") || "该意图没有表现扩展。"}</small></>
        ) : <small>等待本实例产生表达意图。</small>}
        <small>可在交互通道协议模拟器查看返回的实际表现关键帧。</small>
      </WorkspaceSection>
    </WorkspacePage>
  );
}

function Simulator() {
  const ctx = useConsole();
  const [text, setText] = useState("");
  const [audience, setAudience] = useState<"only_owner" | "public_all">("only_owner");
  const [result, setResult] = useState<{ expression?: ExpressionEnvelope }>();
  const [running, setRunning] = useState(false);
  const sandbox = ctx?.mode === "sandbox";
  const expression = result?.expression;
  const embodied = ExtEmbodiedV1Schema.safeParse(expression?.extensions?.["ext.embodied.v1"]);

  const run = async () => {
    if (!ctx || !sandbox || !text.trim() || running) return;
    setRunning(true);
    setResult(undefined);
    try {
      setResult(await ctx.postAdmin<{ expression?: ExpressionEnvelope }>("sandbox/inject", {
        channel_id: "console.simulator", summary_text: text.trim(), modality: "text",
        venue_type: audience === "only_owner" ? "private_1on1" : "public_livestream", audience_scope: audience
      }, "sandbox:console"));
      await ctx.refreshSnapshot("sandbox");
    } catch (error) {
      ctx.showToast(`模拟失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <WorkspacePage>
      <WorkspaceHeader title="协议模拟器">
        {sandbox ? <WorkspaceStatus data-tone="sandbox">sandbox:console</WorkspaceStatus>
          : <RippleButton onClick={() => ctx?.setMode("sandbox")}>切换到沙盒</RippleButton>}
      </WorkspaceHeader>
      <WorkspaceSection>
        <h2>注入文本感知</h2>
        <CompactSelect ariaLabel="受众" value={audience} onChange={setAudience}
          options={[{ value: "only_owner", label: "仅主账户" }, { value: "public_all", label: "公开场合" }]} />
        <CompactInput multiline rows={3} ariaLabel="模拟文本" value={text} onInput={setText} />
        <RippleButton variant="primary" disabled={!sandbox || !text.trim()} loading={running} onClick={() => void run()}>运行模拟</RippleButton>
      </WorkspaceSection>
      <WorkspaceSection aria-live="polite">
        <h2>表达回执</h2>
        {sandbox && expression ? (
          <>
            <p>{expression.fallback_text}</p>
            {embodied.success && embodied.data.keyframes?.map((frame, index) => (
              <div key={`${frame.sync_anchor}:${index}`}><code>{frame.sync_anchor}</code> <small>{frame.expression?.tag ?? frame.attention?.behavior}</small></div>
            ))}
          </>
        ) : <small>表达结果会在沙盒模拟完成后显示。</small>}
      </WorkspaceSection>
    </WorkspacePage>
  );
}

export function ChannelControlWorkspace({ routeId, snapshot }: { routeId?: string; snapshot?: ConsoleLiveSnapshot }) {
  switch (routeId) {
    case "channels.attention": return <Attention />;
    case "channels.thalamic-gate": return <ChannelTopology gate />;
    case "channels.media-pipeline": return <Media snapshot={snapshot} />;
    case "channels.simulator": return <Simulator />;
    default: return <ChannelTopology gate={false} />;
  }
}
