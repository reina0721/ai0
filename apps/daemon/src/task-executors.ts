import { taskExecutorContract } from "@kernelbrand/sdk";
import {
  TaskExecutorReceiptSchema,
  type AgentRound,
  type AgentToolDefinition,
  type TaskExecutorInput,
  type TaskExecutorReceipt
} from "@kernelbrand/protocol";
import type { SubAgentEntry } from "@kernelbrand/storage";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { KernelBrandDaemonRuntime } from "./index.js";

export interface StudioTaskActionPolicy {
  toolName?: string;
  description: string;
  capabilityRisk: AgentToolDefinition["capabilityRisk"];
  validateReceipt(receipt: TaskExecutorReceipt, input: TaskExecutorInput): void;
}

export function bindStudioTaskAction(
  runtime: KernelBrandDaemonRuntime, ref: NonNullable<SubAgentEntry["executor"]>, input: TaskExecutorInput, policy?: StudioTaskActionPolicy
) {
  const execute = runtime.extensionHost.bindService(taskExecutorContract(ref), ref.provider);
  const emptyInput = z.object({}).strict();
  const signal = runtime.pluginSignal(ref.provider, "live");
  let invoked = false;
  let received: { callId: string; receipt: TaskExecutorReceipt } | undefined;
  const definition: AgentToolDefinition = {
    name: policy?.toolName ?? ref.name,
    description: policy?.description ?? "Execute the approved task",
    capabilityRisk: policy?.capabilityRisk ?? "high_side_effect_privileged",
    inputSchema: { jsonSchema: { type: "object", properties: {}, additionalProperties: false }, parse: emptyInput.parse },
    resultSchema: { jsonSchema: { type: "object", required: ["summary", "evidence"] }, parse: TaskExecutorReceiptSchema.parse },
    async execute(call, callSignal) {
      if (invoked) return { status: "failed", error: "TASK_ACTION_ALREADY_DISPATCHED" };
      invoked = true;
      const result = TaskExecutorReceiptSchema.parse(await execute(input, AbortSignal.any([callSignal, signal])));
      if (policy) {
        policy.validateReceipt(result, input);
      } else if (!Object.keys(result.evidence).length) {
        throw new Error("TASK_RECEIPT_UNVERIFIED");
      }
      // Post-call guards receive the result by reference. Keep the host's original evidence independent.
      received = { callId: call.id, receipt: structuredClone(result) };
      return { status: "verified", value: result };
    },
    project: (value) => ({ summary: TaskExecutorReceiptSchema.parse(value).summary })
  };
  function match(rounds: readonly AgentRound[]) {
    if (!received || signal.aborted) return;
    for (const { receipts } of rounds) {
      for (const { call, result } of receipts) {
        if (call.name === definition.name && call.id === received.callId && result.status === "verified" &&
            isDeepStrictEqual(result.value, received.receipt)) return received;
      }
    }
  }
  return { definition, signal, match };
}
