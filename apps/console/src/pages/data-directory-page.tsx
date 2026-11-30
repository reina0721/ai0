import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput } from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import type { ConsoleRoute } from "../router/routes.js";
import { WorkspaceField, WorkspacePage, WorkspaceSection } from "./workspace-layout.js";
import {
  useAdminResource, useWorkspaceDraft, useWorkspaceSave, WorkspaceHeader, WorkspaceReadState, WorkspaceSaveButton
} from "./workspace.js";

const sources = {
  environment: "进程环境变量", dotenv: "本机 .env", default: "系统默认值", explicit: "启动参数"
} as const;

interface DataDirectorySettings {
  activePath: string;
  activeSource: keyof typeof sources;
  configuredPath: string;
  source: keyof typeof sources;
  dotenvValue: string | null;
  envKey: string;
  restartRequired: boolean;
}

export function DataDirectoryPage(props: { pathname: string; onNavigate?: (path: string, route: ConsoleRoute) => void }) {
  const ctx = useConsole();
  const editable = Boolean(ctx?.ownerToken && ctx.mode === "live");
  const path = "system/data-directory";
  const resource = useAdminResource<DataDirectorySettings>(editable ? path : undefined);
  const data = resource.data;
  const draft = useWorkspaceDraft(data?.dotenvValue ?? "");
  const form = useWorkspaceSave("system.storage", draft.dirty, draft.discard, async () => {
    if (!ctx || !data) return;
    resource.setData(await ctx.patchAdmin<DataDirectorySettings>(path, { path: draft.value.trim() || null }, "live"));
  }, "本机数据目录设置已保存", draft.accept);

  return <MainRoundedCardOutlet domainId="system" activePath={props.pathname} onNavigate={props.onNavigate}>
    <WorkspacePage>
      <WorkspaceHeader title="数据与存储">
        {editable && data && <WorkspaceSaveButton form={form} name="保存目录设置" />}
      </WorkspaceHeader>
      <WorkspaceSection>
        <h2>数据目录</h2>
        {!editable ? <p>请使用所有者账户在 LIVE 环境中查看和修改本机数据目录。</p> : data ? <>
          <dl>
            <dt>当前使用</dt><dd><code>{data.activePath}</code>（{sources[data.activeSource]}）</dd>
            <dt>下次启动</dt><dd><code>{data.configuredPath}</code>（{sources[data.source]}）</dd>
          </dl>
          <WorkspaceField as="label" htmlFor="host-data-directory">本机 .env 数据目录</WorkspaceField>
          <CompactInput id="host-data-directory" value={draft.value} onChange={draft.setValue} disabled={form.saving}
            ariaDescribedBy="host-data-directory-help" placeholder="留空以移除本机覆盖值" />
          <small id="host-data-directory-help">保存后写入 <code>{data.envKey}</code>。重启服务后使用新路径，已有数据保留在原目录。</small>
          {(data.source === "environment" || data.source === "explicit") &&
            <p>{sources[data.source]}优先于本机 .env 设置。</p>}
          {data.restartRequired && <p role="status">新目录将在重启后生效。</p>}
        </> : <WorkspaceReadState loading={resource.loading} error={resource.error} empty="等待目录设置" onRetry={resource.refresh} />}
      </WorkspaceSection>
    </WorkspacePage>
  </MainRoundedCardOutlet>;
}
