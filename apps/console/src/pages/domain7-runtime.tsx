import {
  WorkspaceGrid, WorkspaceItem, WorkspacePage, WorkspaceRow, WorkspaceSection, WorkspaceStatus,
  WorkspaceTag
} from "./workspace-layout.js";
import { useState, type ReactElement } from "react";
import LinearProgress from "@mui/material/LinearProgress";

import { useConsole } from "../context/ConsoleContext.js";
import {
  CompactInput,
  RippleButton,
  CompactSelect
} from "../design-system/primitives/index.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import { renderConsoleIcon } from "../design-system/tokens/index.js";
import { taskDeliveryDescription, type ConsoleLiveSnapshot, type ConsoleStudioState, type StudioCompletionRequirement } from "../live-snapshot.js";
import { resolveConsoleRoute, type ConsoleRoute } from "../router/routes.js";
import { RuntimeTerminalWorkspace, SandboxLabWorkspace } from "./runtime-observation-workspace.js";
import { ChannelControlWorkspace } from "./channel-control-workspace.js";
import { BackgroundJobsPanel } from "./background-jobs.js";
import { SubagentMail } from "./subagent-mail.js";
import { WorkspaceHeader } from "./workspace.js";

export interface Domain7RuntimePageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

function completionOptions(agent?: ConsoleStudioState["agency"]["subAgents"][number]) {
  const options: Array<{ value: StudioCompletionRequirement; label: string }> = [];
  if (!agent) return options;
  const loop = agent.executionMode === "agent_tool_loop";
  if (loop) options.push({ value: "text", label: "交付文本" });
  const ref = agent.executor;
  const knowledge = ref?.owner === "host.knowledge" && ref.name === "search" && ref.version === 1 && ref.provider === "host.knowledge";
  if (agent.allowedTools.includes("rag.search_docs") && (knowledge || (loop && !ref))) {
    options.push({ value: "knowledge_search", label: "执行知识库检索" });
  }
  return options;
}

export function Domain7RuntimePage(props: Domain7RuntimePageProps): ReactElement {
  const ctx = useConsole();
  const route = resolveConsoleRoute(props.pathname);
  const snap = props.snapshot ?? ctx?.snapshot;
  const studio = snap?.studioConfig;

  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [subAgent, setNewTaskSubAgent] = useState("");
  const [selection, setSelection] = useState<StudioCompletionRequirement>("text");
  const [legacySelections, setLegacySelections] = useState<Record<string, StudioCompletionRequirement>>({});
  const newTaskSubAgent = subAgent || studio?.agency.subAgents.find((agent) => agent.enabled)?.id || "";
  const [pending, setPending] = useState(false);
  const canWrite = Boolean(ctx?.ownerToken && ctx.mode === "live");

  // SubAgents, Async Tasks & Scheduled Promises
  if (route?.id === "capabilities.agents") {
    const agency = studio?.agency;
    const choices = completionOptions(agency?.subAgents.find((agent) => agent.id === newTaskSubAgent));
    const requirement = choices.find((option) => option.value === selection)?.value ?? choices[0]?.value;

    const handleCreateTask = async () => {
      if (!ctx || !canWrite || pending || !newTaskTitle.trim() || !newTaskSubAgent) return;
      setPending(true);
      try {
        await ctx.postStudio("/api/studio/co-work-task", {
          action: "create",
          title: newTaskTitle.trim(),
          completionRequirement: requirement,
          subAgentId: newTaskSubAgent || agency?.subAgents[0]?.id
        });
        setNewTaskTitle("");
        await ctx.refreshSnapshot();
        ctx.showToast("任务已登记，等待批准");
      } catch (err) {
        ctx.showToast(`派发失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPending(false);
      }
    };

    const handleTaskAction = async (taskId: string, action: "approve" | "pause" | "execute", completionRequirement?: StudioCompletionRequirement) => {
      if (!ctx || !canWrite || pending) return;
      setPending(true);
      try {
        const result = await ctx.postStudio("/api/studio/co-work-task", { action, taskId, completionRequirement });
        if (!result.ok) throw new Error(String(result.error ?? "任务未能推进"));
        ctx.showToast(action === "execute" ? "已记录执行回执" : action === "approve" ? "任务已批准，等待执行器" : "任务已暂停");
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        ctx.showToast(reason === "EXECUTOR_RESULT_UNKNOWN" || reason === "TASK_CLAIMED_WITHOUT_RECEIPT"
          ? "执行结果未知，等待核查" : `操作失败：${reason}`);
      } finally {
        await ctx.refreshSnapshot();
        setPending(false);
      }
    };

    return (
      <MainRoundedCardOutlet domainId="capabilities" activePath={props.pathname} onNavigate={props.onNavigate}>
        <WorkspacePage data-agency-subagents-page="true">
          <WorkspaceHeader title="子代理与任务">

          </WorkspaceHeader>
          <SubagentMail />
          <BackgroundJobsPanel />

          <WorkspaceSection>
            <WorkspaceRow>
              <h2>派发后台异步任务</h2>
              <WorkspaceStatus data-tone="good">正式实例任务</WorkspaceStatus>
            </WorkspaceRow>
            <div className="kernelbrand-workspace-actions">
              <div className="kernelbrand-workspace-flex-field">
                <CompactInput
                  id="agency-new-task-title"
                  type="text"
                  ariaLabel="任务目标"
                  value={newTaskTitle}
                  onInput={setNewTaskTitle}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) void handleCreateTask();
                  }}
                  placeholder={requirement === "knowledge_search" ? "输入精确查询词，例如：发布冻结" : "输入任务目标"}
                />
              </div>
              <CompactSelect
                id="agency-new-task-subagent"
                ariaLabel="专项子代理"
                value={newTaskSubAgent}
                onChange={setNewTaskSubAgent}
                options={(agency?.subAgents ?? []).filter((agent) => agent.enabled).map((sa) => ({ value: sa.id, label: sa.name }))}
              />
              {choices.length > 0 && requirement && <CompactSelect
                id="agency-new-task-requirement" ariaLabel="交付条件" value={requirement}
                onChange={setSelection} options={choices}
              />}
              <RippleButton
                variant="primary"
                data-create-cowork-task="true"
                disabled={!canWrite || pending || !newTaskTitle.trim() || !newTaskSubAgent}
                onClick={() => void handleCreateTask()}
              >
                {renderConsoleIcon("play", 13)}
                <span>派发任务</span>
              </RippleButton>
            </div>
            <div className="kernelbrand-workspace-stack">
              {!agency?.activeTasks.length ? <small>暂无已登记任务。</small> : null}
              {(agency?.activeTasks ?? []).map((task) => {
                const agent = agency?.subAgents.find(agent => agent.id === task.subAgentId && agent.enabled);
                const loop = agent?.executionMode === "agent_tool_loop";
                const canApprove = task.status === "waiting_approval" || (task.status === "paused" && task.stepLabel === "已暂停");
                const taskAction = canApprove ? "approve" :
                  task.status === "queued" && (loop || agent?.executor) ? (task.approvalCurrent ? "execute" : "approve") : undefined;
                const needsSelection = loop && !task.completionRequirement && taskAction === "approve";
                const selected = task.completionRequirement ?? legacySelections[task.id];
                return (
                <WorkspaceItem key={task.id} as="article" data-task-card={task.id}>
                  <WorkspaceRow>
                    <div>
                      <strong>{task.title}</strong>
                      <small>
                        {task.stepLabel} · {task.createdAt}
                      </small>
                      {selected && <small>{taskDeliveryDescription(selected, task.title)}</small>}
                      {needsSelection && <CompactSelect<StudioCompletionRequirement | "">
                        ariaLabel="补选交付条件" value={selected ?? ""}
                        options={[{ value: "", label: "选择交付条件" }, ...completionOptions(agent)]}
                        onChange={(value) => { if (value) setLegacySelections((prev) => ({ ...prev, [task.id]: value })); }}
                      />}
                    </div>
                    <div className="kernelbrand-workspace-actions">
                      <WorkspaceStatus data-tone={task.status === "completed" ? "good" : task.status === "waiting_approval" ? "warn" : "info"}>
                        {task.status === "completed" ? "已完成并归档" : task.status === "waiting_approval" ? "待审批" : task.status === "queued" ? "待执行" : task.status === "paused" ? "已暂停" : `执行中 ${task.currentStep}/${task.totalSteps}`}
                      </WorkspaceStatus>
                      {taskAction ? (
                        <RippleButton
                          variant="primary"
                          size="sm"
                          data-quick-approve={task.id}
                          data-quick-kind="task"
                          disabled={!canWrite || pending || (needsSelection && !selected)}
                          onClick={() => void handleTaskAction(task.id, taskAction, taskAction === "approve" ? selected : undefined)}
                        >
                          {renderConsoleIcon("check", 13)}
                          <span>{taskAction === "execute" ? "执行任务" : "批准执行"}</span>
                        </RippleButton>
                      ) : null}
                    </div>
                  </WorkspaceRow>
                  <LinearProgress className="kernelbrand-workspace-meter kernelbrand-workspace-task-meter" variant="determinate"
                    value={Math.max(0, Math.min(100, (task.currentStep / Math.max(1, task.totalSteps)) * 100))}
                    aria-label={`${task.title} 进度`} />
                  {task.outputSummary ? <small>产出摘要：{task.outputSummary}</small> : null}
                  {task.searchReceipt && <details>
                    <summary>查看检索回执</summary>
                    <p>查询词「{task.searchReceipt.query}」</p>
                    <p>匹配片段 · {task.searchReceipt.chunkIds.join("、") || "0 个片段"}</p>
                    <small>调用 {task.searchReceipt.callId} · 事件 {task.evidenceId}</small>
                  </details>}
                </WorkspaceItem>
              ); })}
            </div>
          </WorkspaceSection>

          <WorkspaceGrid columns={2}>
            <WorkspaceSection>
              <h2>专项子代理 (SubAgents)</h2>
              {(agency?.subAgents ?? []).map((sa) => (
                <WorkspaceItem key={sa.id} as="article" data-subagent-id={sa.id}>
                  <WorkspaceRow>
                    <strong>{sa.name}</strong>
                    <WorkspaceStatus data-tone="info">{sa.modelInstanceId || "继承当前模型"} · ≤ {sa.maxSteps} 步</WorkspaceStatus>
                  </WorkspaceRow>
                  <small>{sa.specialty}</small>
                  <div className="kernelbrand-workspace-actions">
                    {sa.allowedTools.map((t) => <WorkspaceTag key={t}>{t}</WorkspaceTag>)}
                  </div>
                </WorkspaceItem>
              ))}
            </WorkspaceSection>

            <WorkspaceSection>
              <h2>前瞻日程与定时巡检</h2>
              {(agency?.scheduledPromises ?? []).map((prm) => (
                <WorkspaceItem key={prm.id} as="article" data-promise-id={prm.id}>
                  <WorkspaceRow>
                    <strong>{prm.title}</strong>
                    <WorkspaceStatus data-tone={prm.kind === "cron_job" ? "info" : "accent"}>
                      {prm.kind === "cron_job" ? "Cron 定时" : prm.kind === "agent_promise" ? "待履行约定" : "用户日程"}
                    </WorkspaceStatus>
                  </WorkspaceRow>
                  <small>触发表达式：<code>{prm.scheduleExpr}</code> · {prm.note}</small>
                </WorkspaceItem>
              ))}
            </WorkspaceSection>
          </WorkspaceGrid>
        </WorkspacePage>
      </MainRoundedCardOutlet>
    );
  }

  return (
    <MainRoundedCardOutlet domainId="system" activePath={props.pathname} onNavigate={props.onNavigate}>
      {route?.id === "system.observability" ? <RuntimeTerminalWorkspace snapshot={snap} />
        : route?.id === "system.simulator" ? <ChannelControlWorkspace routeId="channels.simulator" snapshot={snap} />
          : <SandboxLabWorkspace key={ctx?.targetInstance} snapshot={snap} />}
    </MainRoundedCardOutlet>
  );
}
