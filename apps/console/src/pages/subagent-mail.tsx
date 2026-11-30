import { useEffect, useState } from "react";
import type { BackgroundSubagentRecord, SubagentMailboxResponse } from "@kernelbrand/protocol";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, RippleButton } from "../design-system/primitives/index.js";
import { WorkspaceRow, WorkspaceSection } from "./workspace-layout.js";

const mailboxStatus: Record<BackgroundSubagentRecord["status"], string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消"
};

export function SubagentMail() {
  const context = useConsole();
  const [session, setSession] = useState("");
  const [query, setQuery] = useState<{ sessionId: string }>();
  const [agents, setAgents] = useState<readonly BackgroundSubagentRecord[]>();
  const [error, setError] = useState("");
  const getAdmin = context?.getAdmin;
  useEffect(() => {
    setAgents(undefined);
    setError("");
    if (!query || !getAdmin) return;
    const controller = new AbortController();
    const path = `runtime/subagents?sessionId=${encodeURIComponent(query.sessionId)}`;
    getAdmin<SubagentMailboxResponse>(path, controller.signal).then(response => {
      if (!controller.signal.aborted) setAgents(response.subagents);
    }).catch(error => {
      if (!controller.signal.aborted) setError(String(error));
    });
    return () => controller.abort();
  }, [query, getAdmin, context?.snapshot?.instanceId]);

  return (
    <WorkspaceSection>
      <h2>子代理信箱</h2>
      <WorkspaceRow>
        <CompactInput ariaLabel="父会话 ID" value={session} onInput={setSession} placeholder="父会话 ID" />
        <RippleButton disabled={!session.trim()} onClick={() => setQuery({ sessionId: session.trim() })}>
          查询信箱
        </RippleButton>
      </WorkspaceRow>
      {error && <p role="alert">{error}</p>}
      {agents?.length === 0 && <p>此会话没有子代理</p>}
      {agents?.map(agent => (
        <article key={agent.subagentId}>
          <h3>{agent.task} · {mailboxStatus[agent.status]}</h3>
          {agent.inbox.map(message => (
            <p key={message.messageId}>{message.enteredRequestAtMs === undefined ? "已排队" : "已进入模型请求"} · {message.content}</p>
          ))}
          {agent.outbox.map(message => <p key={message.messageId}>回复 · {message.content}</p>)}
        </article>
      ))}
    </WorkspaceSection>
  );
}
