import { useState } from "react";
import { CompactInput, CompactSelect, RippleButton } from "../design-system/primitives/index.js";
import { WorkspaceRow, WorkspaceSection } from "./workspace-layout.js";
import type { WorkspaceChangePreview as ChangePreview } from "@kernelbrand/protocol";
import type { WorkspaceInvoke } from "./developer-workspace.js";

const kinds = { create: "新建", modify: "修改", delete: "删除", rename: "重命名" };
type Change = { kind: keyof typeof kinds; path: string; to: string; content: string };
const blank: Change = { kind: "modify", path: "", to: "", content: "" };
export function WorkspaceChanges({
  invoke,
  preview,
  onPreview
}: {
  invoke: WorkspaceInvoke;
  preview?: ChangePreview;
  onPreview: (p?: ChangePreview) => void;
}) {
  const [edits, setEdits] = useState<Change[]>([blank]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [git, setGit] = useState(""),
    [message, setMessage] = useState("");
  function edit(i: number, patch: Partial<Change>) {
    onPreview(undefined);
    setMessage("");
    setEdits((prev) => prev.map((v, j) => (i === j ? { ...v, ...patch } : v)));
  }
  async function request(op: "preview" | "apply" | "git") {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (op === "preview")
        onPreview(
          await invoke<ChangePreview>("preview_changes", {
            changes: edits.map((e) =>
              e.kind === "rename"
                ? { kind: e.kind, path: e.path, to: e.to }
                : e.kind === "delete"
                  ? { kind: e.kind, path: e.path }
                  : { kind: e.kind, path: e.path, content: e.content }
            )
          })
        );
      if (op === "apply" && preview) {
        await invoke("apply_changes", { changeSetId: preview.changeSetId }, true);
        setMessage("变更已写入工作区");
        onPreview(undefined);
        setEdits([blank]);
      }
      if (op === "git") {
        const result = await invoke<{ statusLines: string[]; diff: string }>("git_status_diff", {});
        setGit([result.statusLines.join("\n"), result.diff].filter(Boolean).join("\n") || "工作区无差异");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <WorkspaceSection>
      <h2>跨文件变更</h2>
      {edits.map((e, i) => (
        <div key={i}>
          <WorkspaceRow>
            <CompactSelect
              disabled={busy}
              ariaLabel={"操作 " + (i + 1)}
              value={e.kind}
              onChange={(kind) => edit(i, { kind })}
              options={Object.entries(kinds).map(([value, label]) => ({
                value: value as Change["kind"],
                label
              }))}
            />
            <CompactInput
              disabled={busy}
              ariaLabel={"文件路径 " + (i + 1)}
              value={e.path}
              onInput={(path) => edit(i, { path })}
              placeholder="相对文件路径"
            />
            {e.kind === "rename" && (
              <CompactInput disabled={busy} ariaLabel="新路径" value={e.to} onInput={(to) => edit(i, { to })} />
            )}
            {edits.length > 1 && (
              <RippleButton
                disabled={busy}
                onClick={() => {
                  onPreview(undefined);
                  setEdits((prev) => prev.filter((_, j) => i !== j));
                }}
              >
                移除该项
              </RippleButton>
            )}
          </WorkspaceRow>
          {(e.kind === "create" || e.kind === "modify") && (
            <CompactInput
              multiline
              disabled={busy}
              ariaLabel={"文件内容 " + (i + 1)}
              value={e.content}
              onInput={(content) => edit(i, { content })}
            />
          )}
        </div>
      ))}
      <WorkspaceRow>
        <RippleButton
          disabled={busy}
          onClick={() => {
            onPreview(undefined);
            setEdits((prev) => [...prev, blank]);
          }}
        >
          添加文件
        </RippleButton>
        <RippleButton disabled={busy || edits.some((e) => !e.path)} onClick={() => void request("preview")}>
          预览变更
        </RippleButton>
        <RippleButton disabled={busy} onClick={() => void request("git")}>
          查看 Git 差异
        </RippleButton>
      </WorkspaceRow>
      {preview && (
        <div aria-label="逐文件差异">
          {preview.files.map((f) => (
            <article key={f.path}>
              <h3>
                {f.path}
                {f.to && " → " + f.to}
              </h3>
              <pre>{f.diff}</pre>
            </article>
          ))}
          <RippleButton
            variant="primary"
            disabled={busy || !preview.files.length}
            onClick={() => void request("apply")}
          >
            确认写回工作区
          </RippleButton>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {git && <pre aria-label="Git 差异">{git}</pre>}
    </WorkspaceSection>
  );
}
