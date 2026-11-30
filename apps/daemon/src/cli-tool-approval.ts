import type { ComposedAgentRuntime } from "@kernelbrand/agent-runtime";
import { agentUserQuestionOptionId, validateAgentUserQuestionAnswers, type AgentUserQuestionItem, type ApprovalResumeDecision } from "@kernelbrand/protocol";
import type { ExtensionCoreHost } from "@kernelbrand/sdk";
import { z } from "zod";
import { invokeWorkspaceTool } from "./workspace-tool-dispatch.js";

type Turn = Awaited<ReturnType<ComposedAgentRuntime["resumeSuspendedTurn"]>>;
type Output = { writeOut(text: string): void; writeErr(text: string): void };
type Ask = (message: string) => Promise<string>;

async function answerQuestions(questions: readonly AgentUserQuestionItem[], ask: Ask): Promise<ApprovalResumeDecision> {
  const answers = [];
  for (const question of questions) {
    const options = question.options ?? [];
    const prompt = [question.header, question.question, question.detail,
      ...options.map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`)
    ].filter(Boolean).join("\n");
    for (;;) {
      const text = (await ask(`${prompt}\n${options.length ? "Choose by number or type an answer> " : "Answer> "}`)).trim();
      if (!text) continue;
      const choices = text.split(",").map(value => value.trim());
      const asNumbers = options.length > 0 && choices.every(choice => /^[1-9][0-9]*$/u.test(choice));
      if (asNumbers && (choices.some(choice => Number(choice) > options.length) || new Set(choices).size !== choices.length ||
        (!question.multiSelect && choices.length !== 1))) continue;
      if (text.length > 4000) continue;
      answers.push({ id: question.id, selected: asNumbers ? choices.map(choice => agentUserQuestionOptionId(options[Number(choice) - 1]!)) : [],
        ...(asNumbers ? {} : { custom: text }) });
      break;
    }
  }
  return { action: "answer_questions", answers: validateAgentUserQuestionAnswers(questions, answers) };
}

async function decision(ask: Ask, allowEdit: boolean): Promise<ApprovalResumeDecision> {
  const answer = (await ask(allowEdit ? "Approve tool? [y / edit / N] " : "Apply this change set? [y / N] "))
    .trim()
    .toLowerCase();
  if (answer === "y") return { action: "approve" };
  if (allowEdit && answer === "edit")
    return { action: "approve", modifiedInput: JSON.parse(await ask("Replacement arguments (JSON)> ")) };
  return { action: "reject", reason: "Declined by CLI operator" };
}
export async function deliverCliTurn(
  runtime: ComposedAgentRuntime,
  host: ExtensionCoreHost,
  turn: Turn | undefined,
  signal: AbortSignal,
  io: Output,
  ask?: Ask
): Promise<number> {
  while (turn?.action.suspendedCheckpoint) {
    const cp = turn.action.suspendedCheckpoint;
    if (cp.suspensionKind === "user_question") {
      if (!ask) { io.writeErr("An interactive terminal is required to answer this question.\n"); return 2; }
      turn = await runtime.resumeSuspendedTurn(cp.checkpointId, await answerQuestions(cp.questions, ask), signal);
      continue;
    }
    const call = cp.blockedCall;
    io.writeErr(
      "Approval required for " + JSON.stringify(call.name) + " " + JSON.stringify(call.input) + "\n"
    );
    if (!ask) {
      io.writeErr("An interactive terminal is required for this approval.\n");
      return 2;
    }
    const changeSet = call.name === "workspace.apply_changes";
    if (changeSet) {
      const scope = runtime.listSuspendedCheckpoints().find((row) => row.checkpointId === cp.checkpointId)
        ?.recoveryContext?.toolScope;
      if (!scope) throw new Error("Workspace approval scope is unavailable");
      const review = await invokeWorkspaceTool(host, "workspace.inspect_changes", call.input, scope, signal);
      const { files } = z.object({ files: z.array(z.object({ diff: z.string() })) }).parse(review);
      for (const file of files) io.writeErr(file.diff.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "�") + "\n");
    }
    const reply = await decision(ask, !changeSet);
    signal.throwIfAborted();
    turn = await runtime.resumeSuspendedTurn(cp.checkpointId, reply, signal);
  }
  io.writeOut((turn?.delivery.text ?? "") + "\n");
  const deliverables=turn?.action.deliverables;
  if (deliverables) {
    for (const file of deliverables.files) io.writeErr(`Deliverable: ${file.title ?? file.path} (${file.path}, sha256 ${file.sha256})\n`);
    for (const file of deliverables.changes) io.writeErr(`${file.kind} ${file.path} +${file.addedLines ?? "?"} -${file.deletedLines ?? "?"}\n`);
    if (deliverables.partial) io.writeErr("Workspace change summary is partial.\n");
  }
  if (turn?.action.usage) {
    const u = turn.action.usage;
    io.writeErr(`Tokens: ${u.inputTokens} input, ${u.outputTokens} output` +
      (u.cachedInputTokens === undefined ? "" : `, ${u.cachedInputTokens} cached input`) + "\n");
  }
  if (turn?.action.stopReason === "budget_exceeded") io.writeErr("Run token budget exhausted.\n");
  return turn?.action.goalVerification === "unverified" ? 1 : 0;
}
