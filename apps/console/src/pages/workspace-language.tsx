import type { WorkspaceLanguageResult as LanguageResult, WorkspaceSourcePosition as SourcePosition } from "@kernelbrand/protocol";
import { useState } from "react";
import { CompactInput, RippleButton } from "../design-system/primitives/index.js";
import { WorkspaceSection, WorkspaceRow } from "./workspace-layout.js";
import type { WorkspaceInvoke } from "./developer-workspace.js";

const operations = {
  diagnostics: "诊断",
  definition: "转到定义",
  references: "查找引用",
  hover: "查看类型"
} as const;
export function LanguageNavigation({ invoke }: { invoke: WorkspaceInvoke }) {
  const [path, setPath] = useState("");
  const [line, setLine] = useState("1"),
    [column, setColumn] = useState("1");
  const [result, setResult] = useState<LanguageResult>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function query(op: string) {
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      setResult(
        await invoke<LanguageResult>("lsp_" + op, { path, line: Number(line), column: Number(column) })
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function go(to: SourcePosition) {
    setPath(to.path);
    setLine(String(to.line));
    setColumn(String(to.column));
  }
  return (
    <WorkspaceSection>
      <h2>代码导航</h2>
      <WorkspaceRow>
        <label>
          文件
          <CompactInput ariaLabel="代码文件" value={path} onInput={setPath} placeholder="src/index.ts" />
        </label>
        <label>
          行<CompactInput ariaLabel="代码行" value={line} onInput={setLine} type="number" />
        </label>
        <label>
          列（UTF-16）
          <CompactInput ariaLabel="代码列" value={column} onInput={setColumn} type="number" />
        </label>
      </WorkspaceRow>
      <WorkspaceRow>
        {Object.entries(operations).map(([op, label]) => (
          <RippleButton key={op} disabled={!path.trim() || busy} onClick={() => void query(op)}>
            {label}
          </RippleButton>
        ))}
      </WorkspaceRow>
      {error && <p role="alert">{error}</p>}
      {result && (
        <div aria-live="polite">
          <small>
            {result.path} · 版本 {result.version} · {result.sha256.slice(0, 12)}
          </small>
          {result.diagnostics && <p>{result.diagnostics.length} 项诊断</p>}
          {result.hover !== undefined && <pre>{result.hover || "当前位置无类型信息"}</pre>}
          {result.locations?.length === 0 && <p>未找到位置</p>}
          {[...(result.locations ?? []), ...(result.diagnostics ?? [])].map((entry, i) => (
            <div key={i}>
              <RippleButton variant="ghost" onClick={() => go(entry)}>
                {entry.path} · {entry.line}:{entry.column}
              </RippleButton>
              {"message" in entry && String(entry.message)}
            </div>
          ))}
        </div>
      )}
    </WorkspaceSection>
  );
}
