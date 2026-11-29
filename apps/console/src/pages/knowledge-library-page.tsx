import { useInRouterContext, useLocation } from "react-router";
import { useState, type FormEvent } from "react";
import { Plus, Settings2 } from "lucide-react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, RippleButton } from "../design-system/primitives/index.js";
import { WorkspaceHeader, useAdminResource } from "./workspace.js";
import { WorkspaceField, WorkspacePage } from "./workspace-layout.js";
import { KnowledgeSettings } from "./knowledge-settings.js";
import { KnowledgeDirectory, libraryHref, type LibraryView } from "./knowledge-directory.js";
import { CollectionView } from "./knowledge-collection-view.js";
import { Back, Feedback, errorText, knowledgeCollectionsPath, type KnowledgeCatalog } from "./knowledge-library-shared.js";
import "./knowledge-library.css";

export function KnowledgeLibraryPage() {
  const routed = useInRouterContext();
  return routed ? <RoutedKnowledgeLibrary /> : <LibraryWorkspace fragment="" />;
}
function RoutedKnowledgeLibrary() {
  return <LibraryWorkspace fragment={useLocation().hash} />;
}
function LibraryWorkspace({ fragment }: { fragment: string }) {
  const ctx = useConsole();
  const { data: catalog, error, refresh: refreshDirectory } = useAdminResource<KnowledgeCatalog>(knowledgeCollectionsPath);
  const params = new URLSearchParams(fragment.slice(1));
  const id = params.get("library") ?? "";
  const view = params.get("view");
  const initialView: LibraryView =
    view === "access" || view === "import" || view === "failures" ? view : "docs";
  const [panel, setPanel] = useState<"directory" | "create" | "settings">("directory");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [fault, setFault] = useState("");
  const refresh = () => {
    refreshDirectory();
    void ctx?.refreshSnapshot();
  };
  const back = () => {
    if (id) ctx?.navigateConsole("/capabilities/knowledge");
    setPanel("directory");
    setFault("");
  };
  const selected = catalog?.collections.find((c) => c.id === id);
  async function create(event: FormEvent) {
    event.preventDefault();
    if (!ctx || busy || !name.trim()) return;
    setBusy(true);
    setFault("");
    try {
      const row = await ctx.postAdmin<{ id: string }>(knowledgeCollectionsPath, { name: name.trim() });
      ctx.navigateConsole(libraryHref(row.id));
      setName("");
      setPanel("directory");
      refresh();
    } catch (e) {
      setFault(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <WorkspacePage className="kb-page" data-rag-page="true">
      {panel === "settings" ? (
        <>
          <KnowledgeSettings back={back} />
        </>
      ) : panel === "create" ? (
        <>
          <Back onClick={back}>知识库目录</Back>
          <WorkspaceHeader title="新建知识库" />
          <form className="kb-form" onSubmit={create}>
            <WorkspaceField as="label">
              <span>库名</span>
              <CompactInput
                ariaLabel="库名"
                autoFocus
                required
                maxLength={160}
                value={name}
                onInput={setName}
              />
            </WorkspaceField>
            <small>新库默认仅本人可见，可在库内设置受众与挂载。</small>
            <RippleButton variant="primary" type="submit" disabled={busy || !name.trim()}>
              创建知识库
            </RippleButton>
          </form>
        </>
      ) : id ? (
        <>
          {selected && catalog ? (
            <CollectionView
              initialView={initialView}
              key={fragment}
              collection={selected}
              profiles={catalog.profiles}
              back={back}
              refreshCatalog={refresh}
            />
          ) : (
            <>
              {catalog ? (
                <>
                  <p role="status">当前实例中找不到这个知识库。</p>
                  <Back onClick={back}>知识库目录</Back>
                </>
              ) : (
                <small>正在读取知识库…</small>
              )}
            </>
          )}
        </>
      ) : (
        <>
          <WorkspaceHeader title="知识库">
            <RippleButton variant="secondary" onClick={() => setPanel("settings")}>
              <Settings2 size={14} />
              检索设置
            </RippleButton>
            <RippleButton variant="primary" disabled={!ctx?.ownerToken} onClick={() => setPanel("create")}>
              <Plus size={15} />
              新建知识库
            </RippleButton>
          </WorkspaceHeader>
          {!catalog && !error && <small role="status">正在读取目录…</small>}
          {catalog && (
            <KnowledgeDirectory
              libraries={catalog.collections}
              profiles={catalog.profiles}
              enter={(key, view) => ctx?.navigateConsole(libraryHref(key, view))}
            />
          )}
        </>
      )}
      <Feedback error={error || fault} />
      {error && (
        <RippleButton variant="ghost" size="sm" className="kb-back" onClick={refreshDirectory}>
          重新读取
        </RippleButton>
      )}
    </WorkspacePage>
  );
}
