import type { ComposedAgentRuntime } from "@ai0/agent-runtime";
import type { ApprovalResumeDecision } from "@ai0/protocol";
import type { ExtensionCoreHost } from "@ai0/sdk";
import { z } from "zod";
import { invokeWorkspaceTool } from "./workspace-tool-dispatch.js";

type Turn = Awaited<ReturnType<ComposedAgentRuntime["resumeSuspendedTurn"]>>;
type Output = { writeOut(text: string): void; writeErr(text: string): void };
type Ask = (message: string) => Promise<string>;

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
  return 0;
}
