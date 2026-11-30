import { useEffect, useMemo, useState } from "react";
import { agentUserQuestionOptionId, validateAgentUserQuestionAnswers, type AgentUserQuestionAnswerItem, type AgentUserQuestionItem, type PendingApprovalsPage, type WorkspaceChangePreview } from "@kernelbrand/protocol";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, RippleButton } from "../design-system/primitives/index.js";

export function usePendingToolApprovals(
  instance: string | undefined,
  target: "live" | "sandbox:console",
  open: boolean
) {
  const ctx = useConsole();
  const getAdmin = ctx?.getAdmin;
  const enabled = Boolean(ctx?.ownerToken);
  const scope = useMemo(() => instance && enabled && getAdmin ? {
    path: "runtime/approvals?instanceId=" + encodeURIComponent(instance),
    target,
    getAdmin
  } : undefined, [instance, target, enabled, getAdmin]);
  const [cached, setCached] = useState<{ scope: typeof scope; page?: PendingApprovalsPage; error?: string }>();
  const [refresh, setRefresh] = useState<{ scope: typeof scope; revision: number }>();
  const revision = refresh?.scope === scope ? refresh?.revision : undefined;

  useEffect(() => {
    if (!scope) return;
    let controller: AbortController | undefined;
    const load = (keepPages = false) => {
      if (controller) return;
      const request = new AbortController();
      controller = request;
      scope.getAdmin<PendingApprovalsPage>(scope.path, request.signal, scope.target).then(page => {
        if (request.signal.aborted) return;
        setCached(prior => {
          const previous = prior?.scope === scope ? prior.page : undefined;
          if (keepPages && page.total === previous?.total &&
            page.approvals.every((row, index) => row.checkpointId === previous.approvals[index]?.checkpointId)) {
            return prior;
          }
          return { scope, page };
        });
      }).catch(error => {
        if (!request.signal.aborted) setCached({ scope, error: String(error) });
      }).finally(() => {
        if (controller === request) controller = undefined;
      });
    };
    load();
    const poll = setInterval(() => load(open), 5_000);
    return () => {
      controller?.abort();
      clearInterval(poll);
    };
  }, [scope, open, revision]);

  const current = cached?.scope === scope ? cached : undefined;
  return scope && {
    target: scope.target,
    page: current?.page,
    error: current?.error,
    reload: () => setRefresh(prior => ({ scope, revision: (prior?.revision ?? 0) + 1 })),
    async more(cursor: string) {
      const path = scope.path + "&cursor=" + encodeURIComponent(cursor);
      const page = await scope.getAdmin<PendingApprovalsPage>(path, undefined, scope.target);
      setCached(prior => prior?.scope === scope && prior.page?.nextCursor === cursor
        ? { scope, page: { ...page, approvals: [...prior.page.approvals, ...page.approvals] } }
        : prior);
    }
  };
}

export function PendingToolApprovals({ instance, pending }: {
  instance: string;
  pending: NonNullable<ReturnType<typeof usePendingToolApprovals>>;
}) {
  const { getAdmin, postAdmin } = useConsole()!;
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(""),
    [draft, setDraft] = useState("");
  const [review, setReview] = useState<{ id: string; preview: WorkspaceChangePreview }>();
  const { page, target } = pending;
  const loading = !page && !pending.error;
  async function answer(id: string, answers: readonly AgentUserQuestionAnswerItem[]) {
    setBusy(true);
    setError("");
    try {
      await postAdmin("runtime/approvals/" + encodeURIComponent(id) + "?instanceId=" + encodeURIComponent(instance),
        { action: "answer_questions", answers }, target);
      pending.reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function decide(id: string, approve: boolean, modified = false) {
    setBusy(true);
    setError("");
    try {
      await postAdmin(
        "runtime/approvals/" + encodeURIComponent(id) + "?instanceId=" + encodeURIComponent(instance),
        { action: approve ? "approve" : "reject", ...(modified ? { modifiedInput: JSON.parse(draft) } : {}) },
        target
      );
      setReview(undefined);
      setEdit("");
      setDraft("");
      pending.reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function inspect(id: string) {
    setBusy(true);
    setError("");
    setReview(undefined);
    try {
      const result = await getAdmin<{ value: WorkspaceChangePreview }>(
        "runtime/approvals/" + encodeURIComponent(id) + "/changes?instanceId=" + encodeURIComponent(instance),
        undefined,
        target
      );
      setReview({ id, preview: result.value });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function more(cursor: string) {
    setBusy(true);
    try {
      await pending.more(cursor);
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="工具调用审批">
      <h3>工具调用审批</h3>
      {loading ? <p>正在读取检查点…</p> : !page?.approvals.length && !pending.error && !error && <p>没有待审批的工具调用</p>}
      {page?.approvals.map((row) => row.suspensionKind === "user_question" && row.questions ? (
        <UserQuestionCard key={row.checkpointId} questions={row.questions} busy={busy}
          onAnswer={answers => answer(row.checkpointId, answers)} />
      ) : (
        <article key={row.checkpointId} className="kernelbrand-approval-item">
          <strong>{row.toolName}</strong>
          <p>
            {row.sessionId} · {new Date(row.createdAtMs).toLocaleString()}
          </p>
          {row.toolName === "workspace.apply_changes" && (
            <>
              <RippleButton disabled={busy} onClick={() => void inspect(row.checkpointId)}>
                查看待写回差异
              </RippleButton>
              {review?.id === row.checkpointId &&
                review.preview.files.map((file) => (
                  <details open key={file.path}>
                    <summary>{file.path}</summary>
                    <pre>{file.diff}</pre>
                  </details>
                ))}
            </>
          )}
          <RippleButton
            disabled={busy || (row.toolName === "workspace.apply_changes" && review?.id !== row.checkpointId)}
            onClick={() => void decide(row.checkpointId, true)}
          >
            批准调用
          </RippleButton>
          <RippleButton disabled={busy} onClick={() => void decide(row.checkpointId, false)}>
            拒绝调用
          </RippleButton>
          {row.toolName !== "workspace.apply_changes" &&
            (edit !== row.checkpointId ? (
              <RippleButton
                disabled={busy}
                onClick={() => {
                  setEdit(row.checkpointId);
                  setDraft("");
                }}
              >
                修改参数
              </RippleButton>
            ) : (
              <>
                <CompactInput multiline ariaLabel="替换参数 JSON" value={draft} onInput={setDraft} />
                <RippleButton
                  disabled={busy || !draft.trim()}
                  onClick={() => void decide(row.checkpointId, true, true)}
                >
                  以新参数批准
                </RippleButton>
              </>
            ))}
        </article>
      ))}
      {page?.nextCursor && (
        <RippleButton disabled={busy} onClick={() => void more(page.nextCursor!)}>
          更多待办
        </RippleButton>
      )}
      {(error || pending.error) && <p role="alert">{error || pending.error}</p>}
      <RippleButton disabled={loading || busy} variant="ghost" onClick={() => {
        setError("");
        pending.reload();
      }}>
        刷新工具审批
      </RippleButton>
    </section>
  );
}

function UserQuestionCard({ questions, busy, onAnswer }: {
  questions: readonly AgentUserQuestionItem[];
  busy: boolean;
  onAnswer(answers: readonly AgentUserQuestionAnswerItem[]): Promise<void>;
}) {
  const [draft, setDraft] = useState(() => new Map<string, { selected: string[]; custom?: string }>());
  const validated = () => validateAgentUserQuestionAnswers(questions, questions.map(({ id }) => {
    const item = draft.get(id);
    return { id, selected: item?.selected ?? [], ...(item?.custom?.trim() ? { custom: item.custom } : {}) };
  }));
  let canAnswer = true;
  try { validated(); } catch { canAnswer = false; }
  return (
    <form className="kernelbrand-approval-item" onSubmit={event => { event.preventDefault(); if (canAnswer && !busy) void onAnswer(validated()); }}>
      <strong>{questions.some(question => question.intent) ? "方案评审" : "Agent 提问"}</strong>
      {questions.map(question => {
        const item = draft.get(question.id);
        return (
          <fieldset key={question.id} disabled={busy}>
            <legend>{question.header ? `${question.header} · ${question.question}` : question.question}</legend>
            {question.detail && <pre style={{ whiteSpace: "pre-wrap" }}>{question.detail}</pre>}
            {question.options?.map(option => {
              const optionId = agentUserQuestionOptionId(option);
              return <label key={optionId}>
                <input type={question.multiSelect ? "checkbox" : "radio"} name={question.id}
                  checked={item?.selected.includes(optionId) ?? false} onChange={event => {
                    const checked = event.target.checked;
                    const selected = question.multiSelect
                      ? (checked ? [...(item?.selected ?? []), optionId] : item?.selected.filter(id => id !== optionId) ?? [])
                      : [optionId];
                    setDraft(new Map(draft).set(question.id, { selected, ...(question.multiSelect ? { custom: item?.custom } : {}) }));
                  }} />
                {option.label}{option.description && ` · ${option.description}`}
              </label>;
            })}
            <CompactInput ariaLabel={`${question.question} 自由回答`} value={item?.custom ?? ""}
              onInput={custom => setDraft(new Map(draft).set(question.id, { selected: question.multiSelect ? item?.selected ?? [] : [], custom }))} />
          </fieldset>
        );
      })}
      <RippleButton type="submit" disabled={busy || !canAnswer}>提交回答</RippleButton>
    </form>
  );
}
