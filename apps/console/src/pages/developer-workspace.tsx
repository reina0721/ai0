import type { WorkspaceChangePreview } from "@kernelbrand/protocol";
import { useCallback, useEffect, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { RippleButton } from "../design-system/primitives/index.js";
import { WorkspacePage, WorkspaceSection, WorkspaceLink } from "./workspace-layout.js";
import { WorkspaceHeader } from "./workspace.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { LanguageNavigation } from "./workspace-language.js";
import { WorkspaceTerminal } from "./workspace-terminal.js";
import { WorkspaceChanges } from "./workspace-changes.js";

export type WorkspaceInvoke = <T>(
  tool: string,
  input: Record<string, unknown>,
  confirmed?: boolean
) => Promise<T>;
export function DeveloperWorkspace() {
  const ctx = useConsole();
  const instance = ctx?.snapshot?.instanceId ?? "";
  return (
    <MainRoundedCardOutlet
      domainId="system"
      activePath="/system/workspace"
      onNavigate={(path) => ctx?.navigateConsole(path)}
    >
      <WorkspacePage>
        <WorkspaceHeader title="开发工作区" />
        {ctx && instance && <WorkspaceControls key={ctx.targetInstance + instance} instanceId={instance} />}
      </WorkspacePage>
    </MainRoundedCardOutlet>
  );
}
function WorkspaceControls({ instanceId }: { instanceId: string }) {
  const ctx = useConsole()!;
  const { postAdmin, getAdmin, targetInstance } = ctx;
  const extension = ctx.snapshot?.extensions.find(entry => entry.id === "builtin.workspace-tools");
  const [tools, setTools] = useState<string[]>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [preview, setPreview] = useState<WorkspaceChangePreview>();
  const [clientId] = useState(() => {
    const key = "kernelbrand.workspace.client." + instanceId + "." + targetInstance;
    const id = sessionStorage.getItem(key) ?? crypto.randomUUID();
    sessionStorage.setItem(key, id);
    return id;
  });
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    getAdmin<{ tools: string[] }>("runtime/workspace", controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setTools(result.tools);
          setError("");
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setTools(undefined);
          setError(String(e));
        }
      });
    return () => controller.abort();
  }, [getAdmin, refresh, extension?.enabled, extension?.rev, extension?.generation]);
  const invoke = useCallback<WorkspaceInvoke>(
    async <T,>(tool: string, input: Record<string, unknown>, confirmed = false) =>
      (
        await postAdmin<{ value: T }>("runtime/workspace", {
          tool: "workspace." + tool,
          input,
          instanceId,
          clientId,
          confirmed
        })
      ).value,
    [postAdmin, clientId, instanceId]
  );
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!tools?.length && (
        <WorkspaceSection>
          <p>{tools ? "请在工作区环境工具箱中启用扩展并设置工作目录。" : "正在读取工作区工具…"}</p>
          <WorkspaceLink href="/capabilities/extensions">打开插件与扩展</WorkspaceLink>
          <RippleButton variant="secondary" onClick={() => setRefresh((n) => n + 1)}>
            刷新工具
          </RippleButton>
        </WorkspaceSection>
      )}
      {tools?.includes("workspace.lsp_diagnostics") && <LanguageNavigation invoke={invoke} />}
      {tools?.includes("workspace.terminal_start") && (
        <WorkspaceTerminal
          invoke={invoke}
          storageKey={"kernelbrand.workspace.terminal." + clientId}
          canPreview={tools.includes("workspace.terminal_preview_changes")}
          onPreview={setPreview}
        />
      )}
      {tools?.includes("workspace.preview_changes") && (
        <WorkspaceChanges invoke={invoke} preview={preview} onPreview={setPreview} />
      )}
    </>
  );
}
