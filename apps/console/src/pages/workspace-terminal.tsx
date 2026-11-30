import type { WorkspaceTerminalHandle, WorkspaceTerminalPage as TerminalPage } from "@kernelbrand/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { CompactInput, CompactSelect, RippleButton } from "../design-system/primitives/index.js";
import { WorkspaceRow, WorkspaceSection } from "./workspace-layout.js";
import type { WorkspaceChangePreview as ChangePreview } from "@kernelbrand/protocol";
import type { WorkspaceInvoke } from "./developer-workspace.js";

interface Handle extends WorkspaceTerminalHandle { columns?: number; rows?: number }
export function WorkspaceTerminal({
  invoke,
  storageKey,
  canPreview,
  onPreview
}: {
  invoke: WorkspaceInvoke;
  storageKey: string;
  canPreview: boolean;
  onPreview(p: ChangePreview): void;
}) {
  const [handle, setHandle] = useState<Handle | undefined>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(storageKey) ?? "null") ?? undefined;
    } catch {
      return;
    }
  });
  const [backend, setBackend] = useState<Handle["backend"]>("docker"),
    [mode, setMode] = useState<Handle["mode"]>("pty");
  const [text, setText] = useState(""),
    [columns, setColumns] = useState(String(handle?.columns ?? 80)),
    [rows, setRows] = useState(String(handle?.rows ?? 24));
  const size = useRef({ cols: handle?.columns ?? 80, rows: handle?.rows ?? 24 });
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState("");
  const [transcript, setTranscript] = useState(""),
    [attempt, setAttempt] = useState(0);
  const container = useRef<HTMLDivElement>(null),
    term = useRef<Terminal | undefined>(undefined);
  const sendQueue = useRef(Promise.resolve());
  const send = useCallback(
    (data: string) => {
      if (!handle) return;
      sendQueue.current = sendQueue.current
        .then(async () => {
          await invoke("terminal_input", { sessionId: handle.sessionId, text: data });
        })
        .catch((e) => setError(String(e)));
    },
    [invoke, handle]
  );
  useEffect(() => {
    if (!handle || !container.current) return;
    let timer: ReturnType<typeof setTimeout>,
      active = true,
      cursor = 0;
    const node = container.current;
    setError("");
    setTranscript("");
    setStatus("");
    async function run() {
      if (handle!.mode === "pty") {
        const { Terminal } = await import("@xterm/xterm");
        if (!active) return;
        const terminal = new Terminal({ ...size.current, scrollback: 2000, screenReaderMode: true });
        terminal.open(node);
        terminal.onData(send);
        term.current = terminal;
      }
      async function read() {
        const page = await invoke<TerminalPage>("terminal_read", { sessionId: handle!.sessionId, cursor });
        if (!active) return;
        const output =
          (page.dropped ? "[部分历史输出已过期]\r\n" : "") + page.output.map((s) => s.text).join("");
        cursor = page.nextCursor;
        term.current?.write(output);
        if (output) setTranscript((previous) => (previous + output).slice(-65_536));
        setStatus(page.status + (page.exitCode != null ? " (" + page.exitCode + ")" : ""));
        if (page.status === "running")
          timer = setTimeout(
            () =>
              void read().catch((e) => {
                if (active) {
                  setStatus("连接已中断");
                  setError(String(e));
                }
              }),
            250
          );
      }
      await read();
    }
    void run().catch((e) => {
      if (active) setError(String(e));
    });
    return () => {
      active = false;
      clearTimeout(timer);
      term.current?.dispose();
      term.current = undefined;
    };
  }, [handle, invoke, send, attempt]);
  function forget() {
    sessionStorage.removeItem(storageKey);
    setHandle(undefined);
    setError("");
    setStatus("");
  }
  async function act(action: "start" | "resize" | "close" | "preview") {
    setBusy(true);
    setError("");
    try {
      if (action === "start") {
        const h = await invoke<Handle>("terminal_start", {
          backend,
          mode,
          columns: Number(columns),
          rows: Number(rows)
        });
        size.current = { cols: Number(columns), rows: Number(rows) };
        sessionStorage.setItem(
          storageKey,
          JSON.stringify({ ...h, columns: size.current.cols, rows: size.current.rows })
        );
        setHandle(h);
      } else if (handle) {
        const input = { sessionId: handle.sessionId };
        if (action === "close") {
          await invoke("terminal_close", input);
          forget();
        }
        if (action === "resize") {
          await invoke("terminal_resize", { ...input, columns: Number(columns), rows: Number(rows) });
          size.current = { cols: Number(columns), rows: Number(rows) };
          sessionStorage.setItem(
            storageKey,
            JSON.stringify({ ...handle, columns: size.current.cols, rows: size.current.rows })
          );
          term.current?.resize(Number(columns), Number(rows));
        }
        if (action === "preview") onPreview(await invoke("terminal_preview_changes", input));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <WorkspaceSection>
      <h2>交互终端</h2>
      {!handle && (
        <WorkspaceRow>
          <CompactSelect
            ariaLabel="终端后端"
            value={backend}
            onChange={setBackend}
            options={[
              { value: "docker", label: "Docker 工作副本" },
              { value: "host", label: "宿主工作区" }
            ]}
          />
          <CompactSelect
            ariaLabel="终端模式"
            value={mode}
            onChange={setMode}
            options={[
              { value: "pty", label: "PTY" },
              { value: "pipe", label: "管道" }
            ]}
          />
          <RippleButton disabled={busy} onClick={() => void act("start")}>
            启动终端
          </RippleButton>
        </WorkspaceRow>
      )}
      {handle && (
        <>
          <p>
            {handle.backend} · {handle.mode} · {status}
          </p>
          <div ref={container} aria-label="交互终端屏幕" />
          {handle.mode === "pipe" && <pre aria-label="终端输出">{transcript}</pre>}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send(text + (handle.mode === "pty" ? "\r" : "\n"));
              setText("");
            }}
          >
            <WorkspaceRow>
              <CompactInput ariaLabel="终端命令" value={text} onInput={setText} />
              <RippleButton type="submit" disabled={status !== "running"}>
                发送输入
              </RippleButton>
              {handle.mode === "pty" && (
                <RippleButton disabled={status !== "running"} onClick={() => send("\u0003")}>
                  中断
                </RippleButton>
              )}
            </WorkspaceRow>
          </form>
          {handle.mode === "pty" && (
            <WorkspaceRow>
              <label>
                列数
                <CompactInput ariaLabel="终端列数" type="number" value={columns} onInput={setColumns} />
              </label>
              <label>
                行数
                <CompactInput ariaLabel="终端行数" type="number" value={rows} onInput={setRows} />
              </label>
              <RippleButton disabled={busy} onClick={() => void act("resize")}>
                调整尺寸
              </RippleButton>
            </WorkspaceRow>
          )}
          <WorkspaceRow>
            {handle.backend === "docker" && canPreview && (
              <RippleButton disabled={busy} onClick={() => void act("preview")}>
                停止并预览容器改动
              </RippleButton>
            )}
            <RippleButton disabled={busy} onClick={() => void act("close")}>
              关闭终端
            </RippleButton>
            {error && (
              <>
                <RippleButton onClick={() => setAttempt((n) => n + 1)}>重新连接</RippleButton>
                <RippleButton onClick={forget}>移除本页句柄</RippleButton>
              </>
            )}
          </WorkspaceRow>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </WorkspaceSection>
  );
}
