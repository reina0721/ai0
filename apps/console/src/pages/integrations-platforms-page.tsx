import { AudienceScopeSchema, type ChannelIntegrations, type PlatformChannelInstance } from "@kernelbrand/protocol";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import { useState, type ReactElement } from "react";

import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, RippleButton } from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import type { ConsoleRoute } from "../router/routes.js";
import {
  WorkspaceCode, WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspacePage,
  WorkspaceRow, WorkspaceSection, WorkspaceStatus
} from "./workspace-layout.js";
import { useAdminResource, WorkspaceConfirm, WorkspaceHeader, WorkspaceReadState } from "./workspace.js";

export interface IntegrationsPlatformsPageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

const BUILTIN_ADAPTERS = new Set(["builtin_webchat", "builtin_terminal"]);

const isExternalClient = (platform: PlatformChannelInstance) =>
  platform.adapterKind === "protocol_v0_ws" && platform.authMode === "scoped_token" && !platform.builtinPluginId;

function localEndpoint(path: string | undefined, websocket = false) {
  if (!path || typeof location === "undefined") return path;
  const url = new URL(path, location.origin);
  if (websocket) url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export function IntegrationsPlatformsPage(props: IntegrationsPlatformsPageProps): ReactElement {
  const ctx = useConsole();
  const canWrite = Boolean(ctx?.mode === "live" && ctx.ownerToken);
  const directory = useAdminResource<ChannelIntegrations>("integrations/platforms");
  const activeSessions = directory.data?.active_sessions ?? [];
  const registered = directory.data?.registered_channels ?? [];
  const platforms = directory.data?.platforms ?? [];
  const clients = platforms.filter(isExternalClient);
  const legacy = platforms.filter(platform => !isExternalClient(platform) && !BUILTIN_ADAPTERS.has(platform.adapterKind));
  const websocketEndpoint = localEndpoint(directory.data?.external_client.websocket_path, true);
  const httpEndpoint = localEndpoint(directory.data?.external_client.http_path);

  const [busyId, setBusyId] = useState<string>();
  const [addOpen, setAddOpen] = useState(false);
  const [newId, setNewId] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newCeiling, setNewCeiling] = useState("only_owner");
  const [newNotes, setNewNotes] = useState("");
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PlatformChannelInstance | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ channelId: string; token: string } | null>(null);

  async function handleCreatePlatform() {
    if (!ctx || !canWrite || creating) return;
    if (!newLabel.trim()) {
      ctx.showToast("请填写客户端名称");
      return;
    }
    const audience = AudienceScopeSchema.safeParse(newCeiling.trim());
    if (!audience.success) {
      ctx.showToast("请输入 only_owner、public_all 或实际的 group:<id>");
      return;
    }
    setCreating(true);
    try {
      await ctx.postAdmin("integrations/platforms", {
        id: newId.trim(), label: newLabel.trim(),
        adapterKind: "protocol_v0_ws", authMode: "scoped_token",
        defaultAudienceCeiling: audience.data, notes: newNotes.trim()
      }, "live");
      setNewId("");
      setNewLabel("");
      setNewCeiling("only_owner");
      setNewNotes("");
      setAddOpen(false);
      directory.refresh();
      ctx.showToast("已保存客户端配置，可为其签发连接授权");
    } catch (err) {
      ctx.showToast(`新增客户端失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreating(false);
    }
  }

  async function handleDeletePlatform() {
    if (!ctx || !canWrite || !deleteTarget || busyId) return;
    setBusyId(deleteTarget.id);
    try {
      await ctx.deleteAdmin(`integrations/platforms/${encodeURIComponent(deleteTarget.id)}`, "live");
      setDeleteTarget(null);
      directory.refresh();
      ctx.showToast(`已移除「${deleteTarget.label}」的配置`);
    } catch (err) {
      ctx.showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(undefined);
    }
  }

  async function handleIssueToken(platform: PlatformChannelInstance) {
    if (!ctx || !canWrite || busyId) return;
    setBusyId(platform.id);
    try {
      const principalId = platform.defaultAudienceCeiling === "only_owner" ? "owner:local" : `adapter:${platform.id}`;
      const res = await ctx.postStudio<{ token: string; channelId: string }>("channel-grants", {
        channelId: platform.id, externalUserId: `client:${platform.id}`,
        principalId, audience: platform.defaultAudienceCeiling, mode: "live"
      });
      setIssuedToken(res);
    } catch (err) {
      ctx.showToast(`签发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(undefined);
    }
  }

  function connectionCount(id: string) {
    return activeSessions.filter(session => session.channel_id === id).length;
  }

  return (
    <MainRoundedCardOutlet domainId="integrations" activePath={props.pathname} onNavigate={props.onNavigate}>
      <WorkspacePage data-platforms-page="true">
        <WorkspaceHeader title="消息平台与交互通道">
          <RippleButton size="sm" variant="secondary" onClick={directory.refresh}>
            {renderConsoleIcon("refresh", 13)} 刷新连接状态
          </RippleButton>
          <RippleButton size="sm" variant="secondary" onClick={() => ctx?.navigateConsole("/config/routing")}>
            配置会话路由
          </RippleButton>
          <RippleButton variant="primary" data-add-platform="true"
            disabled={!canWrite || !directory.data} onClick={() => setAddOpen(true)}>
            {renderConsoleIcon("plus", 14)} 接入外部客户端
          </RippleButton>
        </WorkspaceHeader>

        {!directory.data ? <WorkspaceReadState {...directory} empty="等待运行时网关。" onRetry={directory.refresh} /> : <>
          <WorkspaceSection>
            <WorkspaceRow>
              <h2>已注册通道</h2>
              <RippleButton size="sm" variant="secondary" onClick={() => ctx?.navigateConsole("/capabilities/extensions")}>
                管理渠道扩展
              </RippleButton>
            </WorkspaceRow>
            {registered.length ? <WorkspaceGrid columns={2}>
              {registered.map(channel => {
                const count = connectionCount(channel.channel_id);
                return <WorkspaceItem key={`${channel.plugin_id}/${channel.channel_id}`} as="article" data-registered-channel={channel.channel_id}>
                  <WorkspaceRow>
                    <strong>{channel.display_name}</strong>
                    <WorkspaceStatus data-tone={count ? "live" : "good"}>{count ? `在线 · ${count} 会话` : "已注册"}</WorkspaceStatus>
                  </WorkspaceRow>
                  <WorkspaceRow>
                    <code>{channel.channel_id}</code>
                  </WorkspaceRow>
                </WorkspaceItem>;
              })}
            </WorkspaceGrid> : <small>当前没有已注册的交互通道。</small>}
          </WorkspaceSection>

          <WorkspaceSection>
            <h2>外部客户端</h2>
            {clients.length ? <WorkspaceGrid columns={2}>
              {clients.map(platform => {
                const count = connectionCount(platform.id);
                return <WorkspaceItem key={platform.id} as="article" data-platform-id={platform.id}>
                  <WorkspaceRow>
                    <strong>{platform.label}</strong>
                    <WorkspaceStatus data-tone={count ? "live" : "neutral"}>
                      {count ? `在线 · ${count} 会话` : platform.enabled ? "等待客户端连接" : "已停用"}
                    </WorkspaceStatus>
                  </WorkspaceRow>
                  <small><code>{platform.id}</code> · 授权受众 <code>{platform.defaultAudienceCeiling}</code></small>
                  {platform.notes ? <small>{platform.notes}</small> : null}
                  <WorkspaceRow>
                    <RippleButton size="sm" variant="secondary" disabled={!canWrite || !platform.enabled || Boolean(busyId)}
                      onClick={() => void handleIssueToken(platform)}>签发连接授权</RippleButton>
                    <RippleButton size="sm" variant="ghost" ariaLabel={`移除 ${platform.label}`}
                      disabled={!canWrite || Boolean(busyId)} onClick={() => setDeleteTarget(platform)}>移除配置</RippleButton>
                  </WorkspaceRow>
                </WorkspaceItem>;
              })}
            </WorkspaceGrid> : <small>尚未添加外部客户端。</small>}
          </WorkspaceSection>

          <WorkspaceSection>
            <h2>在线会话</h2>
            {activeSessions.length ? activeSessions.map(session => (
              <WorkspaceItem key={session.session_id} as="article" data-channel-session={session.session_id}>
                <WorkspaceRow>
                  <strong>{session.channel_id}</strong>
                  <WorkspaceStatus data-tone="live">{session.transport === "websocket" ? "WebSocket" : "HTTP/SSE"}</WorkspaceStatus>
                </WorkspaceRow>
                <small>{session.venue_type} · {session.audience_scope}{session.modality ? ` · ${session.modality}` : ""}</small>
              </WorkspaceItem>
            )) : <small>当前无已握手的客户端。</small>}
          </WorkspaceSection>

          {legacy.length ? <WorkspaceSection>
            <h2>历史配置</h2>
            {legacy.map(platform => <WorkspaceItem key={platform.id} as="article" data-legacy-platform={platform.id}>
              <WorkspaceRow>
                <strong>{platform.label}</strong>
                <WorkspaceStatus data-tone="neutral">未绑定适配器</WorkspaceStatus>
              </WorkspaceRow>
              <small><code>{platform.id}</code> · {platform.adapterKind}{platform.endpoint ? ` · ${platform.endpoint}` : ""}</small>
              {platform.notes ? <small>{platform.notes}</small> : null}
              <RippleButton size="sm" variant="ghost" disabled={!canWrite || Boolean(busyId)}
                onClick={() => setDeleteTarget(platform)}>移除配置</RippleButton>
            </WorkspaceItem>)}
          </WorkspaceSection> : null}
        </>}

        <Dialog open={addOpen} onClose={() => !creating && setAddOpen(false)} fullWidth maxWidth="sm">
          <DialogTitle>接入外部客户端</DialogTitle>
          <DialogContent>
            <div className="kernelbrand-workspace-stack">
              <WorkspaceCode>{websocketEndpoint + "\n" + httpEndpoint}</WorkspaceCode>
              <WorkspaceField as="label">客户端名称
                <CompactInput ariaLabel="客户端名称" value={newLabel} onInput={setNewLabel} />
              </WorkspaceField>
              <WorkspaceField as="label">通道 ID（可选）
                <CompactInput ariaLabel="通道 ID" value={newId} onInput={setNewId} placeholder="留空生成唯一 ID" />
              </WorkspaceField>
              <WorkspaceField as="label">授权受众
                <CompactInput ariaLabel="授权受众" value={newCeiling} onInput={setNewCeiling} placeholder="only_owner" />
                <small>支持 only_owner、public_all 或具体的 group:&lt;id&gt;。</small>
              </WorkspaceField>
              <WorkspaceField as="label">备注（可选）
                <CompactInput ariaLabel="备注" value={newNotes} onInput={setNewNotes} />
              </WorkspaceField>
            </div>
          </DialogContent>
          <DialogActions>
            <RippleButton variant="ghost" disabled={creating} onClick={() => setAddOpen(false)}>取消</RippleButton>
            <RippleButton variant="primary" loading={creating} data-confirm-add-platform="true" onClick={() => void handleCreatePlatform()}>
              保存客户端
            </RippleButton>
          </DialogActions>
        </Dialog>

        <Dialog open={Boolean(issuedToken)} onClose={() => setIssuedToken(null)} fullWidth maxWidth="sm">
          <DialogTitle>连接授权已签发</DialogTitle>
          <DialogContent>
            <div className="kernelbrand-workspace-stack">
              <small>通道 <code>{issuedToken?.channelId}</code> · 有效期 1 小时</small>
              <small>HTTP 请求在 <code>Authorization: Bearer &lt;token&gt;</code> 中携带授权。WebSocket 将授权填入 <code>kernelbrand.handshake</code> 的 <code>auth_token</code>。</small>
              <WorkspaceCode>{issuedToken?.token}</WorkspaceCode>
            </div>
          </DialogContent>
          <DialogActions>
            <RippleButton variant="primary" onClick={() => setIssuedToken(null)}>完成</RippleButton>
          </DialogActions>
        </Dialog>

        {deleteTarget ? <WorkspaceConfirm title={`移除「${deleteTarget.label}」`}
          description="连接授权在到期前仍有效，历史会话和路由规则继续保留。"
          busy={busyId === deleteTarget.id}
          onCancel={() => setDeleteTarget(null)} onConfirm={() => void handleDeletePlatform()} /> : null}
      </WorkspacePage>
    </MainRoundedCardOutlet>
  );
}
